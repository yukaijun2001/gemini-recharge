import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { getSessionFromRequest } from '../utils/admin-auth.js';

function rejectUpgrade(socket, statusCode = 403, message = 'Forbidden') {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\n\r\n`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

/**
 * 零外部依赖的云端免插件 WebSocket 白标中转代理：
 *   客户浏览器 -> ws(s)://<兑换站域名>/ws/public/orders/:orderNo/cloud-login?token=<watchToken>
 *              -> 兑换站服务端校验单笔一次性 watchToken
 *              -> 隧道直连上游 ws(s)://<上游主站>/ws/orders/:upstreamOrderId/cloud-login?token=<upstreamOrderToken>
 * 全程零暴露上游域名、API Key 与上游订单令牌，且兼容在线一键更新（无需新增 npm 依赖）。
 */
export function attachCloudLoginWsProxy(httpServer, { redeemService, upstream, db } = {}) {
  if (!httpServer || httpServer.__cdkCloudLoginWsAttached) return;
  httpServer.__cdkCloudLoginWsAttached = true;

  httpServer.on('upgrade', (req, clientSocket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return;
    }

    const match = /^\/ws\/public\/orders\/([A-Za-z0-9_-]{6,64})\/cloud-login$/.exec(url.pathname);
    if (!match) {
      // Other upgrade handlers (for example noVNC) own their own paths.
      return;
    }
    req.__cdkCloudLoginWsHandled = true;

    const session = db ? getSessionFromRequest(req, db) : null;
    if (db && !session) {
      return rejectUpgrade(clientSocket, 401, 'Unauthorized');
    }

    const orderNo = match[1];
    const token = String(url.searchParams.get('token') || '').trim();
    const relay = redeemService?.getCloudLoginRelayTarget?.(orderNo, token, {
      ownerId: session?.user?.id || null
    });
    if (!relay) {
      return rejectUpgrade(clientSocket, 403, 'Forbidden');
    }

    const resolved = upstream?.resolveCloudLoginWsTarget?.(relay.wsPath);
    if (!resolved?.ok || !resolved.targetUrl) {
      return rejectUpgrade(clientSocket, 502, 'Bad Gateway');
    }

    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    const wsVer = String(req.headers['sec-websocket-version'] || '13').trim();
    if (!wsKey) {
      return rejectUpgrade(clientSocket, 400, 'Bad Request');
    }

    const targetUrl = resolved.targetUrl;
    const transport = targetUrl.protocol === 'https:' ? https : http;
    const headers = {
      Host: targetUrl.host,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': wsKey,
      'Sec-WebSocket-Version': wsVer
    };
    if (req.headers['sec-websocket-protocol']) {
      headers['Sec-WebSocket-Protocol'] = String(req.headers['sec-websocket-protocol']);
    }

    let settled = false;
    const upReq = transport.request({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: 'GET',
      headers,
      timeout: 15_000
    });

    upReq.on('upgrade', (upRes, upSocket, upHead) => {
      if (settled) {
        try { upSocket.destroy(); } catch { /* ignore */ }
        return;
      }
      settled = true;
      const accept = upRes.headers['sec-websocket-accept'];
      if (!accept) {
        try { upSocket.destroy(); } catch { /* ignore */ }
        return rejectUpgrade(clientSocket, 502, 'Bad Gateway');
      }
      const resLines = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`
      ];
      if (upRes.headers['sec-websocket-protocol']) {
        resLines.push(`Sec-WebSocket-Protocol: ${upRes.headers['sec-websocket-protocol']}`);
      }
      resLines.push('', '');
      try {
        clientSocket.write(resLines.join('\r\n'));
        if (upHead && upHead.length) clientSocket.write(upHead);
        if (head && head.length) upSocket.write(head);
      } catch {
        try { clientSocket.destroy(); } catch { /* ignore */ }
        try { upSocket.destroy(); } catch { /* ignore */ }
        return;
      }

      const cleanup = () => {
        try { clientSocket.destroy(); } catch { /* ignore */ }
        try { upSocket.destroy(); } catch { /* ignore */ }
      };
      clientSocket.on('error', cleanup);
      upSocket.on('error', cleanup);
      clientSocket.on('close', () => { try { upSocket.destroy(); } catch { /* ignore */ } });
      upSocket.on('close', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
      clientSocket.pipe(upSocket);
      upSocket.pipe(clientSocket);
    });

    upReq.on('response', (upRes) => {
      if (settled) return;
      settled = true;
      try { upRes.resume(); } catch { /* ignore */ }
      rejectUpgrade(clientSocket, upRes.statusCode || 502, upRes.statusMessage || 'Bad Gateway');
    });

    upReq.on('timeout', () => {
      try { upReq.destroy(new Error('UPSTREAM_WS_TIMEOUT')); } catch { /* ignore */ }
    });

    upReq.on('error', () => {
      if (settled) return;
      settled = true;
      rejectUpgrade(clientSocket, 502, 'Bad Gateway');
    });

    clientSocket.on('close', () => {
      if (!settled) {
        try { upReq.destroy(); } catch { /* ignore */ }
      }
    });

    upReq.end();
  });
}
