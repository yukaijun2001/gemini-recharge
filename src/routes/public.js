import fs from 'node:fs';
import express from 'express';
import { createRequireAuth } from '../utils/admin-auth.js';
import { adaptExtensionZipBuffer } from '../utils/extension-zip.js';

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

function rateLimitKey(req) {
  if (req.user?.id) return `user:${req.user.id}`;
  return `ip:${clientIp(req)}`;
}

function createRateLimiter({ windowMs, max, error = 'RATE_LIMITED', message = '请求过于频繁，请稍后再试' }) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, rec] of hits.entries()) {
      if (rec.resetAt <= now) hits.delete(k);
    }
  }, Math.max(30_000, windowMs));
  cleanup.unref?.();

  return (req, res, next) => {
    const key = rateLimitKey(req);
    const now = Date.now();
    let rec = hits.get(key);
    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + windowMs };
      hits.set(key, rec);
    }
    rec.count += 1;
    if (rec.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({ ok: false, error, message });
    }
    return next();
  };
}

function createMissGuard({ windowMs = 15 * 60 * 1000, maxMisses = 10, error = 'TOO_MANY_INVALID_ATTEMPTS', message = '无效查询次数过多，请 15 分钟后再试' }) {
  const misses = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, rec] of misses.entries()) {
      if (rec.resetAt <= now) misses.delete(k);
    }
  }, 60_000);
  cleanup.unref?.();

  return {
    isBlocked(req) {
      const rec = misses.get(rateLimitKey(req));
      return Boolean(rec && rec.resetAt > Date.now() && rec.count >= maxMisses);
    },
    recordMiss(req) {
      const key = rateLimitKey(req);
      const now = Date.now();
      let rec = misses.get(key);
      if (!rec || rec.resetAt <= now) {
        rec = { count: 0, resetAt: now + windowMs };
        misses.set(key, rec);
      }
      rec.count += 1;
      return rec.count;
    },
    clear(req) {
      misses.delete(rateLimitKey(req));
    },
    reject(res) {
      return res.status(429).json({ ok: false, error, message });
    }
  };
}

export function mountPublicRoutes({ app, db, redeemService }) {
  const requireAuth = createRequireAuth(db);
  const slotLimiter = createRateLimiter({ windowMs: 60_000, max: 20, message: '创建授权会话过于频繁，请稍后再试' });
  const cookieLimiter = createRateLimiter({ windowMs: 60_000, max: 20, message: '提交 Cookie 过于频繁，请稍后再试' });
  const redeemLimiter = createRateLimiter({ windowMs: 60_000, max: 15, message: '提交开通请求过于频繁，请稍后再试' });
  const lookupLimiter = createRateLimiter({ windowMs: 60_000, max: 60, message: '订单查询过于频繁，请稍后再试' });
  const threeDsLimiter = createRateLimiter({ windowMs: 60_000, max: 180, message: '3DS 验证画面刷新过于频繁，请稍后再试' });
  const threeDsActionLimiter = createRateLimiter({ windowMs: 60_000, max: 30, message: '3DS 验证操作过于频繁，请稍后再试' });
  const fakeOrderGuard = createMissGuard({
    windowMs: 15 * 60 * 1000,
    maxMisses: 12,
    error: 'FAKE_ORDER_BLOCKED',
    message: '检测到连续异常/无效账号提交，当前账号已临时限制 15 分钟'
  });

  app.get('/api/public/config', requireAuth, async (req, res) => {
    const settings = db.getPublicSettings();
    const plans = db.listPlans({ onlyEnabled: true }).map((p) => ({
      id: p.id,
      serviceType: p.serviceType || 'gemini',
      orderMode: p.orderMode || 'new',
      cardBindMode: p.cardBindMode || 'pool_card',
      name: p.name,
      upstreamPlanId: p.upstreamPlanId,
      badge: p.badge,
      storage: p.storage,
      displayPrice: p.displayPrice,
      description: p.description,
      defaultCountry: p.defaultCountry,
      defaultCurrency: p.defaultCurrency || '',
      allowUserCountry: p.allowUserCountry
    }));
    const countries = db.listCountries({ onlyEnabled: true }).map((c) => ({
      code: c.code,
      name: c.name,
      enName: c.enName,
      flag: c.flag,
      currency: c.currency
    }));
    const cloudLogin = await redeemService.getCloudLoginPublicStatus();
    res.json({
      settings,
      plans,
      countries,
      cloudLogin,
      user: req.user,
      admin: req.admin
    });
  });

  app.get('/api/public/cloud-login/status', requireAuth, lookupLimiter, async (_req, res) => {
    const cloudLogin = await redeemService.getCloudLoginPublicStatus({ forceRefresh: true });
    return res.json({ ok: true, cloudLogin });
  });

  app.get('/api/public/extension/download', requireAuth, (req, res) => {
    const info = db.getLocalExtensionInfo();
    const filePath = db.getLocalExtensionFilePath();
    if (!info || !fs.existsSync(filePath)) {
      return res.status(404).json({
        ok: false,
        error: 'EXTENSION_FILE_NOT_FOUND',
        message: '尚未在本站上传托管插件包，请先在后台上传或前往上游工作台下载'
      });
    }
    let rawBuf;
    try {
      rawBuf = fs.readFileSync(filePath);
    } catch {
      return res.status(500).json({ ok: false, error: 'EXTENSION_READ_FAILED', message: '读取本地插件包失败' });
    }
    const rawSettings = db.getRawSettings();
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    const reqOrigin = host && (proto === 'http' || proto === 'https') ? `${proto}://${host}` : '';
    const isLoopbackReq = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(reqOrigin);
    let sameHostHttpsSiteUrl = false;
    if (rawSettings.siteUrl && reqOrigin) {
      try {
        const a = new URL(reqOrigin);
        const b = new URL(rawSettings.siteUrl);
        sameHostHttpsSiteUrl = a.hostname === b.hostname && b.protocol === 'https:' && a.protocol === 'http:';
      } catch { /* ignore */ }
    }
    const portalOrigin = ((isLoopbackReq || sameHostHttpsSiteUrl) && rawSettings.siteUrl)
      ? rawSettings.siteUrl
      : (reqOrigin || rawSettings.siteUrl || rawSettings.detectedOrigin || '');
    const extraOrigins = [reqOrigin, rawSettings.siteUrl, rawSettings.detectedOrigin].filter(Boolean);
    const { buffer: outBuf, adapted } = adaptExtensionZipBuffer(rawBuf, {
      portalOrigin,
      extraOrigins,
      upstreamUrl: rawSettings.upstreamUrl
    });
    const dlFilename = adapted && !/-adapted\.zip$/i.test(info.filename)
      ? info.filename.replace(/\.zip$/i, '-adapted.zip')
      : info.filename;
    const asciiBase = dlFilename.replace(/[^A-Za-z0-9._-]/g, '_');
    const asciiName = /[A-Za-z0-9]/.test(asciiBase.replace(/\.zip$/i, ''))
      ? asciiBase
      : 'kc-gpay-hh-extension.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(outBuf.length));
    res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(dlFilename)}`);
    res.setHeader('Cache-Control', 'no-store');
    if (adapted) res.setHeader('X-Extension-Adapted', '1');
    return res.end(outBuf);
  });

  app.post('/api/public/cdk/verify', requireAuth, (_req, res) => {
    return res.status(410).json({
      ok: false,
      error: 'CDK_DISABLED',
      message: 'CDK 功能已禁用，请直接选择套餐开通'
    });
  });

  app.post('/api/public/session/slot', requireAuth, slotLimiter, express.json({ limit: '8kb' }), async (req, res) => {
    const planId = String(req.body?.planId || '').trim();
    const forceNew = req.body?.forceNew === true;
    const result = await redeemService.createRedeemSlot({
      planId,
      ownerId: req.user.id,
      sessionId: req.sessionId,
      forceNew
    });
    if (!result.ok) {
      return res.status(result.error === 'UPSTREAM_UNREACHABLE' ? 502 : 400).json(result);
    }
    return res.status(201).json(result);
  });

  app.post('/api/public/session/:slotId/cookies', requireAuth, cookieLimiter, express.json({ limit: '8mb' }), async (req, res) => {
    if (fakeOrderGuard.isBlocked(req)) return fakeOrderGuard.reject(res);
    if (db.getRawSettings().extensionOnlyAuth !== false) {
      return res.status(403).json({
        ok: false,
        error: 'EXTENSION_AUTH_REQUIRED',
        message: '当前站点仅支持使用浏览器插件一键授权，请先安装配套浏览器插件并推送 Google 账号登录态'
      });
    }
    const { email, rawCookies } = req.body ?? {};
    const result = await redeemService.uploadManualCookies({
      slotId: req.params.slotId,
      ownerId: req.user.id,
      email,
      rawCookies
    });
    if (!result.ok) {
      if (['INVALID_EMAIL', 'INVALID_COOKIE_FORMAT', 'COOKIE_MISSING_AUTH', 'COOKIE_EMPTY'].includes(result.error)) {
        fakeOrderGuard.recordMiss(req);
      }
      const status = result.error === 'SLOT_EXPIRED' ? 410
        : result.error === 'SLOT_FORBIDDEN' ? 403
        : result.error === 'EMAIL_FAIL_LIMIT_REACHED' ? 429
        : 400;
      return res.status(status).json(result);
    }
    fakeOrderGuard.clear(req);
    return res.json(result);
  });

  app.get('/api/public/session/:slotId', requireAuth, lookupLimiter, async (req, res) => {
    const result = await redeemService.getSlotStatus(req.params.slotId, { ownerId: req.user.id });
    if (!result.ok) {
      const status = result.error === 'SLOT_EXPIRED' ? 410
        : result.error === 'SLOT_FORBIDDEN' ? 403
        : 400;
      return res.status(status).json(result);
    }
    return res.json(result);
  });

  app.post('/api/public/redeem', requireAuth, redeemLimiter, express.json({ limit: '128kb' }), async (req, res) => {
    if (fakeOrderGuard.isBlocked(req)) return fakeOrderGuard.reject(res);
    const { planId, slotId, authMode, countryCode, useExistingCard, cardLast4, gptSession } = req.body ?? {};
    const isCloudLogin = String(authMode || '').trim().toLowerCase() === 'cloud_login';
    if (!planId || (!slotId && !gptSession && !isCloudLogin)) {
      return res.status(400).json({ ok: false, error: 'MISSING_FIELDS', message: '缺少订阅套餐或账号授权信息' });
    }
    const result = await redeemService.submitRedemption({
      planId,
      slotId,
      authMode: isCloudLogin ? 'cloud_login' : 'extension',
      countryCode,
      useExistingCard,
      cardLast4,
      gptSession,
      owner: req.user
    });
    if (!result.ok) {
      if ([
        'INVALID_EMAIL',
        'GPT_SESSION_REQUIRED',
        'GPT_SESSION_INVALID_JSON',
        'GPT_SESSION_INVALID',
        'GPT_SESSION_TOKEN_MISSING',
        'GPT_SESSION_INVALID_TOKEN',
        'GPT_SESSION_EXPIRED'
      ].includes(result.error)) {
        fakeOrderGuard.recordMiss(req);
      }
      const status = result.error === 'MAINTENANCE_MODE' ? 503
        : result.error === 'CARD_POOL_EMPTY' || result.error === 'CLOUD_LOGIN_DISABLED' || result.error === 'CLOUD_NODE_OFFLINE' || result.error === 'CLOUD_NODE_SLOTS_FULL' ? 503
        : result.error === 'CLOUD_LOGIN_NOT_AUTHORIZED' || result.error === 'SLOT_FORBIDDEN' || result.error === 'MEMBER_DISABLED' || result.error === 'QUOTA_TOTAL_EXCEEDED' || result.error === 'QUOTA_DAILY_EXCEEDED' ? 403
        : result.error === 'SLOT_EXPIRED' ? 410
        : result.error === 'SLOT_BUSY' || result.error === 'EMAIL_ORDER_IN_PROGRESS' || result.error === 'CLOUD_LOGIN_ALREADY_ACTIVE' ? 409
        : result.error === 'EMAIL_FAIL_LIMIT_REACHED' || result.error === 'ACCOUNT_COOLDOWN' || result.error === 'CLOUD_LOGIN_BUSY' || result.error === 'CLOUD_LOGIN_COOLDOWN' ? 429
        : 400;
      return res.status(status).json(result);
    }
    fakeOrderGuard.clear(req);
    return res.status(201).json(result);
  });

  app.get('/api/public/orders/recent', requireAuth, lookupLimiter, (req, res) => {
    const orders = db.listOrders({ ownerId: req.user.id, limit: 20 }).map((order) => (
      redeemService.publicOrderView(order, { maskEmailField: false })
    ));
    return res.json({ ok: true, orders });
  });

  app.get('/api/public/orders/lookup', requireAuth, lookupLimiter, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ ok: false, error: 'QUERY_REQUIRED', message: '请输入订单号' });
    let order = db.getOrder(q) || db.getOrder(q.toUpperCase());
    if (!order) {
      return res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND', message: '未找到对应的订单记录' });
    }
    if (req.user.role !== 'admin' && (order.ownerId || 'admin') !== req.user.id) {
      return res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND', message: '未找到对应的订单记录' });
    }
    if (order.status === 'RUNNING' && order.upstreamOrderId) {
      const synced = await redeemService.syncOrderStatus(order.id, { fromPublicLookup: true }).catch(() => null);
      if (synced?.order) order = synced.order;
    }
    return res.json({ ok: true, order: redeemService.publicOrderView(order, { maskEmailField: false }) });
  });

  function findOwnedOrder(req, orderNo) {
    const q = String(orderNo || '').trim();
    if (!q) return null;
    const order = db.getOrder(q) || db.getOrder(q.toUpperCase());
    if (!order) return null;
    if (req.user.role !== 'admin' && (order.ownerId || 'admin') !== req.user.id) return null;
    return order;
  }

  app.get('/api/public/orders/:orderNo/3ds', requireAuth, threeDsLimiter, async (req, res) => {
    const order = findOwnedOrder(req, req.params.orderNo);
    if (!order) return res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND', message: '未找到对应的订单记录' });
    const r = await redeemService.getOrderThreeDs(order.id);
    if (!r.ok) return res.status(r.status || 502).json(r);
    return res.json({
      ok: true,
      order: redeemService.publicOrderView(r.order, { maskEmailField: false }),
      upstreamStatus: r.upstreamStatus,
      threeDs: r.threeDs,
      canOperate: req.user.role === 'admin'
    });
  });

  app.get('/api/public/orders/:orderNo/3ds/screenshot', requireAuth, threeDsLimiter, async (req, res) => {
    const order = findOwnedOrder(req, req.params.orderNo);
    if (!order) return res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND', message: '未找到对应的订单记录' });
    const r = await redeemService.getOrderThreeDsScreenshot(order.id);
    if (!r.ok) return res.status(r.status || 502).json(r);
    if (String(req.query.format || '').toLowerCase() === 'base64') {
      return res.json({
        ok: true,
        mimeType: r.mimeType,
        screenshotVersion: r.screenshotVersion,
        dataUrl: r.dataUrl
      });
    }
    const raw = String(r.dataUrl || '');
    const m = raw.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) {
      return res.status(502).json({ ok: false, error: 'INVALID_SCREENSHOT_DATA', message: '上游返回的截图格式无效' });
    }
    res.setHeader('Content-Type', m[1] || 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(Buffer.from(m[2], 'base64'));
  });

  app.post('/api/public/orders/:orderNo/3ds/action', requireAuth, threeDsActionLimiter, express.json({ limit: '16kb' }), async (req, res) => {
    const order = findOwnedOrder(req, req.params.orderNo);
    if (!order) return res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND', message: '未找到对应的订单记录' });
    if (req.user.role !== 'admin') {
      return res.status(403).json({ ok: false, error: 'ADMIN_REQUIRED', message: '3DS 验证需由管理员人工完成，请将订单号发给管理员' });
    }
    const r = await redeemService.submitOrderThreeDsAction(order.id, req.body ?? {}, {
      adminUsername: req.user.name || 'admin'
    });
    if (!r.ok) return res.status(r.status || 502).json(r);
    return res.json({
      ok: true,
      order: redeemService.publicOrderView(r.order, { maskEmailField: false }),
      action: r.action,
      threeDs: r.threeDs
    });
  });
}
