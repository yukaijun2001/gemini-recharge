import express from 'express';

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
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
    const ip = clientIp(req);
    const now = Date.now();
    let rec = hits.get(ip);
    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + windowMs };
      hits.set(ip, rec);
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
      const rec = misses.get(clientIp(req));
      return Boolean(rec && rec.resetAt > Date.now() && rec.count >= maxMisses);
    },
    recordMiss(req) {
      const ip = clientIp(req);
      const now = Date.now();
      let rec = misses.get(ip);
      if (!rec || rec.resetAt <= now) {
        rec = { count: 0, resetAt: now + windowMs };
        misses.set(ip, rec);
      }
      rec.count += 1;
      return rec.count;
    },
    clear(req) {
      misses.delete(clientIp(req));
    },
    reject(res) {
      return res.status(429).json({ ok: false, error, message });
    }
  };
}

export function mountPublicRoutes({ app, db, redeemService }) {
  const verifyLimiter = createRateLimiter({ windowMs: 60_000, max: 10, message: 'CDK 验证过于频繁，请 1 分钟后再试' });
  const slotLimiter = createRateLimiter({ windowMs: 60_000, max: 8, message: '创建授权会话过于频繁，请稍后再试' });
  const cookieLimiter = createRateLimiter({ windowMs: 60_000, max: 10, message: '提交 Cookie 过于频繁，请稍后再试' });
  const redeemLimiter = createRateLimiter({ windowMs: 60_000, max: 5, message: '提交兑换过于频繁，请稍后再试' });
  const lookupLimiter = createRateLimiter({ windowMs: 60_000, max: 20, message: '订单查询过于频繁，请稍后再试' });

  // 全局（跨 IP）突发熔断，防止代理池分布式爆破 CDK / 订单号
  const globalVerifyHits = { count: 0, resetAt: Date.now() + 60_000 };
  const globalLookupHits = { count: 0, resetAt: Date.now() + 60_000 };
  const globalGuard = (bucket, maxPerMin) => (_req, res, next) => {
    const now = Date.now();
    if (bucket.resetAt <= now) {
      bucket.count = 0;
      bucket.resetAt = now + 60_000;
    }
    bucket.count += 1;
    if (bucket.count > maxPerMin) {
      return res.status(429).json({ ok: false, error: 'GLOBAL_RATE_LIMITED', message: '当前访问量过大，请 1 分钟后再试' });
    }
    return next();
  };

  const cdkBruteGuard = createMissGuard({
    windowMs: 15 * 60 * 1000,
    maxMisses: 6,
    error: 'CDK_BRUTEFORCE_BLOCKED',
    message: '连续输入无效 CDK 次数过多，当前 IP 已临时限制 15 分钟'
  });
  const lookupBruteGuard = createMissGuard({
    windowMs: 15 * 60 * 1000,
    maxMisses: 8,
    error: 'LOOKUP_BRUTEFORCE_BLOCKED',
    message: '连续查询无效订单次数过多，当前 IP 已临时限制 15 分钟'
  });
  const fakeOrderGuard = createMissGuard({
    windowMs: 15 * 60 * 1000,
    maxMisses: 4,
    error: 'FAKE_ORDER_BLOCKED',
    message: '检测到连续异常/无效账号提交，当前 IP 已临时限制 15 分钟'
  });

  app.get('/api/public/config', async (_req, res) => {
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
    res.json({ settings, plans, countries, cloudLogin });
  });

  app.get('/api/public/cloud-login/status', lookupLimiter, async (_req, res) => {
    const cloudLogin = await redeemService.getCloudLoginPublicStatus({ forceRefresh: true });
    return res.json({ ok: true, cloudLogin });
  });

  app.post('/api/public/cdk/verify', globalGuard(globalVerifyHits, 120), verifyLimiter, express.json({ limit: '8kb' }), (req, res) => {
    if (cdkBruteGuard.isBlocked(req)) return cdkBruteGuard.reject(res);
    const code = String(req.body?.code || '').trim();
    if (!code) return res.status(400).json({ ok: false, error: 'CDK_REQUIRED', message: '请输入 CDK 兑换码' });
    const result = redeemService.verifyCdk(code);
    if (!result.ok) {
      if (result.error === 'CDK_NOT_FOUND') cdkBruteGuard.recordMiss(req);
      return res.status(400).json(result);
    }
    cdkBruteGuard.clear(req);
    return res.json(result);
  });

  app.post('/api/public/session/slot', slotLimiter, express.json({ limit: '8kb' }), async (req, res) => {
    if (cdkBruteGuard.isBlocked(req)) return cdkBruteGuard.reject(res);
    const cdkCode = String(req.body?.cdkCode || '').trim();
    if (!cdkCode) return res.status(400).json({ ok: false, error: 'CDK_REQUIRED', message: '缺少 CDK 兑换码' });
    const result = await redeemService.createRedeemSlot({ cdkCode });
    if (!result.ok) {
      if (result.error === 'CDK_NOT_FOUND') cdkBruteGuard.recordMiss(req);
      return res.status(result.error === 'UPSTREAM_UNREACHABLE' ? 502 : 400).json(result);
    }
    return res.status(201).json(result);
  });

  app.post('/api/public/session/:slotId/cookies', cookieLimiter, express.json({ limit: '8mb' }), async (req, res) => {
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
      email,
      rawCookies
    });
    if (!result.ok) {
      if (['INVALID_EMAIL', 'INVALID_COOKIE_FORMAT', 'COOKIE_MISSING_AUTH', 'COOKIE_EMPTY'].includes(result.error)) {
        fakeOrderGuard.recordMiss(req);
      }
      const status = result.error === 'SLOT_EXPIRED' ? 410
        : result.error === 'EMAIL_FAIL_LIMIT_REACHED' ? 429
        : 400;
      return res.status(status).json(result);
    }
    fakeOrderGuard.clear(req);
    return res.json(result);
  });

  app.get('/api/public/session/:slotId', lookupLimiter, async (req, res) => {
    const result = await redeemService.getSlotStatus(req.params.slotId);
    if (!result.ok) return res.status(result.error === 'SLOT_EXPIRED' ? 410 : 400).json(result);
    return res.json(result);
  });

  app.post('/api/public/redeem', redeemLimiter, express.json({ limit: '128kb' }), async (req, res) => {
    if (cdkBruteGuard.isBlocked(req)) return cdkBruteGuard.reject(res);
    if (fakeOrderGuard.isBlocked(req)) return fakeOrderGuard.reject(res);
    const { cdkCode, slotId, authMode, countryCode, useExistingCard, cardLast4, gptSession } = req.body ?? {};
    const isCloudLogin = String(authMode || '').trim().toLowerCase() === 'cloud_login';
    if (!cdkCode || (!slotId && !gptSession && !isCloudLogin)) {
      return res.status(400).json({ ok: false, error: 'MISSING_FIELDS', message: '缺少兑换码或账号授权信息' });
    }
    const result = await redeemService.submitRedemption({
      cdkCode,
      slotId,
      authMode: isCloudLogin ? 'cloud_login' : 'extension',
      countryCode,
      useExistingCard,
      cardLast4,
      gptSession
    });
    if (!result.ok) {
      if (result.error === 'CDK_NOT_FOUND') {
        cdkBruteGuard.recordMiss(req);
      }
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
        : result.error === 'CLOUD_LOGIN_NOT_AUTHORIZED' ? 403
        : result.error === 'SLOT_EXPIRED' ? 410
        : result.error === 'SLOT_BUSY' || result.error === 'EMAIL_ORDER_IN_PROGRESS' || result.error === 'CLOUD_LOGIN_ALREADY_ACTIVE' ? 409
        : result.error === 'EMAIL_FAIL_LIMIT_REACHED' || result.error === 'CDK_RETRY_COOLDOWN' || result.error === 'CLOUD_LOGIN_BUSY' || result.error === 'CLOUD_LOGIN_COOLDOWN' ? 429
        : 400;
      return res.status(status).json(result);
    }
    cdkBruteGuard.clear(req);
    fakeOrderGuard.clear(req);
    return res.status(201).json(result);
  });

  app.get('/api/public/orders/lookup', globalGuard(globalLookupHits, 180), lookupLimiter, async (req, res) => {
    if (lookupBruteGuard.isBlocked(req)) return lookupBruteGuard.reject(res);
    const q = String(req.query.q || '').trim().toUpperCase();
    if (!q) return res.status(400).json({ ok: false, error: 'QUERY_REQUIRED', message: '请输入订单号或 CDK 兑换码' });
    let order = db.getOrder(q) || db.getOrderByCdkCode(q);
    if (!order) {
      lookupBruteGuard.recordMiss(req);
      return res.status(404).json({ ok: false, error: 'ORDER_NOT_FOUND', message: '未找到对应的兑换订单' });
    }
    lookupBruteGuard.clear(req);
    if (order.status === 'RUNNING' && order.upstreamOrderId) {
      const synced = await redeemService.syncOrderStatus(order.id, { fromPublicLookup: true }).catch(() => null);
      if (synced?.order) order = synced.order;
    }
    return res.json({ ok: true, order: redeemService.publicOrderView(order, { maskEmailField: true }) });
  });
}
