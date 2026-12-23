import { URL } from 'node:url';
import { getSessionFromRequest } from '../utils/admin-auth.js';

function rejectUpgrade(socket, status = 403, message = 'Forbidden') {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

export function attachNovncWsProxy(httpServer, { db, novncService } = {}) {
  if (!httpServer || httpServer.__cdkNovncWsAttached) return;
  httpServer.__cdkNovncWsAttached = true;

  httpServer.on('upgrade', async (req, clientSocket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return;
    }
    const match = /^\/novnc\/ws\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
    if (!match) return;

    req.__cdkNovncWsHandled = true;
    const session = db ? getSessionFromRequest(req, db) : null;
    if (!session) return rejectUpgrade(clientSocket, 401, 'Unauthorized');
    if (!novncService?.configured) return rejectUpgrade(clientSocket, 503, 'Service Unavailable');

    const sessionId = match[1];
    try {
      const remote = await novncService.getSession(sessionId);
      if (!remote || remote.ownerId !== session.user.id) {
        return rejectUpgrade(clientSocket, 404, 'Not Found');
      }
      await novncService.proxyWebSocket(req, clientSocket, head, sessionId);
    } catch (error) {
      const status = error?.status === 404 ? 404 : 502;
      if (!clientSocket.destroyed) {
        rejectUpgrade(clientSocket, status, status === 404 ? 'Not Found' : 'Bad Gateway');
      }
    }
  });
}

export function attachUnknownWsFallback(httpServer) {
  if (!httpServer || httpServer.__cdkUnknownWsFallbackAttached) return;
  httpServer.__cdkUnknownWsFallbackAttached = true;
  httpServer.on('upgrade', (req, clientSocket) => {
    if (req.__cdkCloudLoginWsHandled || req.__cdkNovncWsHandled) return;
    rejectUpgrade(clientSocket, 404, 'Not Found');
  });
}
