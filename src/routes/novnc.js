import path from 'node:path';
import express from 'express';
import { getSessionFromRequest, createRequireAuth } from '../utils/admin-auth.js';
import { NovncServiceError } from '../services/novnc.js';
import { resolveNovncInspectionStartUrl } from '../utils/novnc-inspect.js';

function createRateLimiter({ windowMs, max, message = '请求过于频繁，请稍后再试' }) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, record] of hits.entries()) {
      if (record.resetAt <= now) hits.delete(key);
    }
  }, Math.max(30_000, windowMs));
  cleanup.unref?.();
  return (req, res, next) => {
    const key = `novnc:${req.user?.id || req.ip || 'unknown'}`;
    const now = Date.now();
    let record = hits.get(key);
    if (!record || record.resetAt <= now) {
      record = { count: 0, resetAt: now + windowMs };
      hits.set(key, record);
    }
    record.count += 1;
    if (record.count > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((record.resetAt - now) / 1000))));
      return res.status(429).json({ ok: false, error: 'RATE_LIMITED', message });
    }
    return next();
  };
}

function normalizeScope(raw) {
  const scope = String(raw || 'workspace').trim();
  if (scope === 'workspace') return scope;
  const match = /^order:([A-Za-z0-9_-]{6,64})$/.exec(scope);
  if (match) return `order:${match[1]}`;
  return null;
}

function sessionView(session) {
  const query = new URLSearchParams({
    autoconnect: '1',
    resize: 'scale',
    reconnect: '1',
    reconnect_delay: '800',
    path: `novnc/ws/${session.id}`,
    password: session.vncPassword
  });
  return {
    id: session.id,
    scope: session.scope,
    label: session.label,
    viewport: session.viewport,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    expiresAt: session.expiresAt,
    viewerPath: `/novnc/vnc.html?${query.toString()}`
  };
}

function sendNovncError(res, error) {
  if (error instanceof NovncServiceError) {
    return res.status(error.status || 503).json({
      ok: false,
      error: error.code,
      message: error.message
    });
  }
  console.error('[NOVNC ERROR]', error?.message || error);
  return res.status(500).json({ ok: false, error: 'NOVNC_INTERNAL_ERROR', message: '远程浏览器服务内部错误' });
}

export function mountNovncRoutes({ app, db, novncService, publicDir }) {
  const requireAuth = createRequireAuth(db);
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 40,
    message: '远程浏览器操作过于频繁，请稍后再试'
  });

  async function resolveScopeAndLabel(req, rawScope) {
    const scope = normalizeScope(rawScope);
    if (!scope) throw new NovncServiceError(400, 'INVALID_SCOPE', '远程浏览器隔离范围参数无效');
    if (scope === 'workspace') {
      return { scope, label: '个人隔离浏览器', order: null };
    }
    const orderNo = scope.slice('order:'.length);
    const order = db.getOrder(orderNo) || db.getOrder(orderNo.toUpperCase());
    if (!order) throw new NovncServiceError(404, 'ORDER_NOT_FOUND', '关联订单不存在');
    if (req.user.role !== 'admin' && (order.ownerId || 'admin') !== req.user.id) {
      throw new NovncServiceError(404, 'ORDER_NOT_FOUND', '关联订单不存在');
    }
    return { scope, label: `订单 ${order.orderNo}`, order };
  }

  async function ownedSession(req, id) {
    const remote = await novncService.getSession(id);
    if (!remote || remote.ownerId !== req.user.id) {
      throw new NovncServiceError(404, 'NOVNC_SESSION_NOT_FOUND', '远程浏览器会话不存在或已关闭');
    }
    return remote;
  }

  app.get('/novnc', (req, res) => {
    const session = getSessionFromRequest(req, db);
    if (!session) {
      return res.redirect(302, `/admin?next=${encodeURIComponent(req.originalUrl || '/novnc')}`);
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(path.join(publicDir, 'novnc.html'));
  });

  app.use('/novnc', (req, res, next) => {
    const session = getSessionFromRequest(req, db);
    if (!session) return res.status(401).type('text/plain').send('请先登录后使用远程浏览器');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(405).type('text/plain').send('Method Not Allowed');
    }
    return novncService.proxyHttp(req, res, req.originalUrl).catch(next);
  });

  app.post('/api/public/novnc/session', requireAuth, limiter, express.json({ limit: '4kb' }), async (req, res) => {
    try {
      if (!novncService?.configured) {
        throw new NovncServiceError(503, 'NOVNC_NOT_CONFIGURED', '远程浏览器服务尚未部署');
      }
      const { scope, label, order } = await resolveScopeAndLabel(req, req.body?.scope);
      const startUrl = resolveNovncInspectionStartUrl({ inspect: req.body?.inspect, order });
      const session = await novncService.getOrCreateSession({
        ownerId: req.user.id,
        scope,
        label,
        startUrl
      });
      return res.status(201).json({ ok: true, session: sessionView(session) });
    } catch (error) {
      return sendNovncError(res, error);
    }
  });

  app.get('/api/public/novnc/session/:id', requireAuth, limiter, async (req, res) => {
    try {
      if (!novncService?.configured) {
        throw new NovncServiceError(503, 'NOVNC_NOT_CONFIGURED', '远程浏览器服务尚未部署');
      }
      const session = await ownedSession(req, req.params.id);
      return res.json({ ok: true, session: sessionView(session) });
    } catch (error) {
      return sendNovncError(res, error);
    }
  });

  app.delete('/api/public/novnc/session/:id', requireAuth, limiter, async (req, res) => {
    try {
      if (!novncService?.configured) {
        throw new NovncServiceError(503, 'NOVNC_NOT_CONFIGURED', '远程浏览器服务尚未部署');
      }
      await ownedSession(req, req.params.id);
      await novncService.destroySession(req.params.id);
      return res.json({ ok: true });
    } catch (error) {
      return sendNovncError(res, error);
    }
  });

  app.post('/api/public/novnc/session/:id/input', requireAuth, limiter, express.json({ limit: '8kb' }), async (req, res) => {
    try {
      if (!novncService?.configured) {
        throw new NovncServiceError(503, 'NOVNC_NOT_CONFIGURED', '远程浏览器服务尚未部署');
      }
      await ownedSession(req, req.params.id);
      const key = typeof req.body?.key === 'string' ? req.body.key : undefined;
      const text = typeof req.body?.text === 'string' ? req.body.text : undefined;
      if (!key && !text) {
        throw new NovncServiceError(400, 'INPUT_REQUIRED', '请输入要发送的按键或文本');
      }
      await novncService.sendInput(req.params.id, key ? { key } : { text });
      return res.json({ ok: true });
    } catch (error) {
      return sendNovncError(res, error);
    }
  });

  app.post('/api/public/novnc/session/:id/navigate', requireAuth, limiter, express.json({ limit: '4kb' }), async (req, res) => {
    try {
      if (!novncService?.configured) {
        throw new NovncServiceError(503, 'NOVNC_NOT_CONFIGURED', '远程浏览器服务尚未部署');
      }
      await ownedSession(req, req.params.id);
      const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!url) {
        throw new NovncServiceError(400, 'URL_REQUIRED', '请输入要打开的网址');
      }
      const opened = await novncService.navigateSession(req.params.id, url);
      return res.json({ ok: true, url: opened });
    } catch (error) {
      return sendNovncError(res, error);
    }
  });
}
