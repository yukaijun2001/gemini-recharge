import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length'
]);

export class NovncServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function rejectUpgrade(socket, status = 403, message = 'Forbidden') {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

export class NovncService {
  constructor({
    controllerUrl = String(process.env.NOVNC_CONTROLLER_URL || '').trim(),
    requestTimeoutMs = 12_000
  } = {}) {
    this.controllerUrl = controllerUrl.replace(/\/+$/, '');
    this.requestTimeoutMs = requestTimeoutMs;
    this.token = '';
    this.bootstrapPromise = null;
  }

  get configured() {
    return Boolean(this.controllerUrl);
  }

  async bootstrapToken(force = false) {
    if (!this.configured) {
      throw new NovncServiceError(503, 'NOVNC_NOT_CONFIGURED', '远程浏览器服务尚未部署');
    }
    if (this.token && !force) return this.token;
    if (this.bootstrapPromise) return this.bootstrapPromise;
    this.bootstrapPromise = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      timer.unref?.();
      try {
        const response = await fetch(`${this.controllerUrl}/bootstrap`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: controller.signal
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.token) {
          throw new NovncServiceError(
            response.status === 403 ? 503 : response.status || 503,
            data.error || 'NOVNC_BOOTSTRAP_FAILED',
            data.message || '无法连接远程浏览器控制器'
          );
        }
        this.token = String(data.token);
        return this.token;
      } catch (error) {
        if (error instanceof NovncServiceError) throw error;
        throw new NovncServiceError(503, 'NOVNC_UNAVAILABLE', '远程浏览器服务暂不可用，请确认容器已正常启动');
      } finally {
        clearTimeout(timer);
        this.bootstrapPromise = null;
      }
    })();
    return this.bootstrapPromise;
  }

  async requestJson(pathname, { method = 'GET', body = null } = {}) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.bootstrapToken(attempt > 0);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      timer.unref?.();
      let response;
      try {
        response = await fetch(`${this.controllerUrl}${pathname}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'x-novnc-token': token
          },
          body: body == null ? undefined : JSON.stringify(body),
          signal: controller.signal
        });
      } catch {
        clearTimeout(timer);
        throw new NovncServiceError(503, 'NOVNC_UNAVAILABLE', '远程浏览器服务暂不可用，请稍后重试');
      }
      clearTimeout(timer);
      const data = await response.json().catch(() => ({}));
      if (response.status === 401 && attempt === 0) {
        this.token = '';
        continue;
      }
      if (!response.ok) {
        throw new NovncServiceError(
          response.status || 502,
          data.error || 'NOVNC_REQUEST_FAILED',
          data.message || '远程浏览器请求失败'
        );
      }
      return data;
    }
    throw new NovncServiceError(503, 'NOVNC_UNAVAILABLE', '远程浏览器服务鉴权失败，请稍后重试');
  }

  async getOrCreateSession({ ownerId, scope, label, startUrl }) {
    const data = await this.requestJson('/sessions', {
      method: 'POST',
      body: { ownerId, scope, label, ...(startUrl ? { startUrl } : {}) }
    });
    if (!data?.session?.id) {
      throw new NovncServiceError(502, 'NOVNC_BAD_RESPONSE', '远程浏览器控制器返回了无效会话');
    }
    return data.session;
  }

  async getSession(id) {
    const data = await this.requestJson(`/sessions/${encodeURIComponent(id)}`);
    return data?.session || null;
  }

  async touchSession(id) {
    await this.requestJson(`/sessions/${encodeURIComponent(id)}`);
  }

  async sendInput(id, payload) {
    await this.requestJson(`/sessions/${encodeURIComponent(id)}/input`, {
      method: 'POST',
      body: payload
    });
  }

  async navigateSession(id, url) {
    const data = await this.requestJson(`/sessions/${encodeURIComponent(id)}/navigate`, {
      method: 'POST',
      body: { url }
    });
    return data?.url || null;
  }

  async destroySession(id) {
    await this.requestJson(`/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async checkHealth() {
    if (!this.configured) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref?.();
    try {
      const response = await fetch(`${this.controllerUrl}/health`, { signal: controller.signal });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async proxyHttp(req, res, targetPath) {
    if (!this.configured) {
      res.status(503).type('text/plain').send('noVNC 服务未部署');
      return;
    }
    let target;
    try {
      target = new URL(targetPath, `${this.controllerUrl}/`);
    } catch {
      res.status(400).type('text/plain').send('Invalid noVNC path');
      return;
    }
    if (target.origin !== new URL(this.controllerUrl).origin || !target.pathname.startsWith('/novnc/')) {
      res.status(400).type('text/plain').send('Invalid noVNC path');
      return;
    }
    const transport = target.protocol === 'https:' ? https : http;
    const headers = {
      Host: target.host,
      Accept: String(req.headers.accept || '*/*'),
      'Accept-Encoding': String(req.headers['accept-encoding'] || 'identity'),
      'User-Agent': String(req.headers['user-agent'] || 'gemini-portal-novnc-proxy')
    };
    if (req.headers.range) headers.Range = String(req.headers.range);

    const upstreamReq = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
      timeout: 15_000
    });

    upstreamReq.once('response', (upstreamRes) => {
      res.statusCode = upstreamRes.statusCode || 502;
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value == null) continue;
        const lower = name.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'x-frame-options') continue;
        try { res.setHeader(name, value); } catch { /* ignore invalid upstream headers */ }
      }
      // The authenticated portal page embeds vnc.html in a same-origin iframe.
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      upstreamRes.pipe(res);
    });
    upstreamReq.once('timeout', () => upstreamReq.destroy(new Error('NOVNC_HTTP_TIMEOUT')));
    upstreamReq.once('error', () => {
      if (!res.headersSent) res.status(502).type('text/plain').send('noVNC upstream unavailable');
      else res.destroy();
    });
    req.once('aborted', () => upstreamReq.destroy());
    upstreamReq.end();
  }

  async proxyWebSocket(req, clientSocket, head, sessionId) {
    if (!this.configured) {
      rejectUpgrade(clientSocket, 503, 'Service Unavailable');
      return;
    }
    let token;
    try {
      token = await this.bootstrapToken();
    } catch {
      rejectUpgrade(clientSocket, 503, 'Service Unavailable');
      return;
    }
    if (clientSocket.destroyed) return;

    const base = new URL(this.controllerUrl);
    const transport = base.protocol === 'https:' ? https : http;
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    const wsVersion = String(req.headers['sec-websocket-version'] || '13').trim();
    if (!wsKey) {
      rejectUpgrade(clientSocket, 400, 'Bad Request');
      return;
    }
    const headers = {
      Host: base.host,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': wsKey,
      'Sec-WebSocket-Version': wsVersion,
      'x-novnc-token': token
    };
    if (req.headers['sec-websocket-protocol']) {
      headers['Sec-WebSocket-Protocol'] = String(req.headers['sec-websocket-protocol']);
    }
    if (req.headers['sec-websocket-extensions']) {
      headers['Sec-WebSocket-Extensions'] = String(req.headers['sec-websocket-extensions']);
    }

    let settled = false;
    const upstreamReq = transport.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      path: `/ws/${encodeURIComponent(sessionId)}`,
      method: 'GET',
      headers,
      timeout: 15_000
    });

    upstreamReq.once('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      if (settled) {
        try { upstreamSocket.destroy(); } catch { /* ignore */ }
        return;
      }
      settled = true;
      const accept = upstreamRes.headers['sec-websocket-accept'];
      if (!accept) {
        try { upstreamSocket.destroy(); } catch { /* ignore */ }
        rejectUpgrade(clientSocket, 502, 'Bad Gateway');
        return;
      }
      const lines = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`
      ];
      if (upstreamRes.headers['sec-websocket-protocol']) {
        lines.push(`Sec-WebSocket-Protocol: ${upstreamRes.headers['sec-websocket-protocol']}`);
      }
      if (upstreamRes.headers['sec-websocket-extensions']) {
        lines.push(`Sec-WebSocket-Extensions: ${upstreamRes.headers['sec-websocket-extensions']}`);
      }
      lines.push('', '');
      try {
        clientSocket.write(lines.join('\r\n'));
        if (upstreamHead?.length) clientSocket.write(upstreamHead);
        if (head?.length) upstreamSocket.write(head);
      } catch {
        clientSocket.destroy();
        upstreamSocket.destroy();
        return;
      }
      const closeBoth = () => {
        stopKeepAlive();
        try { clientSocket.destroy(); } catch { /* ignore */ }
        try { upstreamSocket.destroy(); } catch { /* ignore */ }
      };
      let keepAliveTimer = null;
      let lastTouchAt = Date.now();
      const stopKeepAlive = () => {
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
      };
      const keepAlive = () => {
        if (!keepAliveTimer || clientSocket.destroyed || upstreamSocket.destroyed) return;
        const now = Date.now();
        if (now - lastTouchAt < 25_000) return;
        lastTouchAt = now;
        this.touchSession(sessionId).catch(() => {});
      };
      keepAliveTimer = setInterval(keepAlive, 30_000);
      keepAliveTimer.unref?.();
      clientSocket.on('error', closeBoth);
      upstreamSocket.on('error', closeBoth);
      clientSocket.on('close', () => {
        stopKeepAlive();
        try { upstreamSocket.destroy(); } catch { /* ignore */ }
      });
      upstreamSocket.on('close', () => {
        stopKeepAlive();
        try { clientSocket.destroy(); } catch { /* ignore */ }
      });
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    upstreamReq.once('response', (upstreamRes) => {
      if (settled) return;
      settled = true;
      upstreamRes.resume();
      rejectUpgrade(clientSocket, upstreamRes.statusCode || 502, upstreamRes.statusMessage || 'Bad Gateway');
    });
    upstreamReq.once('timeout', () => upstreamReq.destroy(new Error('NOVNC_WS_TIMEOUT')));
    upstreamReq.once('error', () => {
      if (settled) return;
      settled = true;
      rejectUpgrade(clientSocket, 502, 'Bad Gateway');
    });
    clientSocket.once('close', () => {
      if (!settled) upstreamReq.destroy();
    });
    upstreamReq.end();
  }
}
