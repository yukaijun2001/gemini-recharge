import express from 'express';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseBatchCards } from '../utils/card.js';
import { parseCardSpreadsheet } from '../utils/card-sheet.js';
import { toPublicUpstreamTestResult } from '../services/upstream.js';
import { applyUpdateBundle } from '../services/updater.js';
import { allowedUpstreamOrigins, safeUpstreamRequest } from '../utils/safe-url.js';
import { getOrderInspectionKind } from '../utils/novnc-inspect.js';
import {
  COOKIE_NAME,
  parseCookies,
  setAdminCookie,
  clearAdminCookie,
  createRequireAuth,
  createRequireAdmin
} from '../utils/admin-auth.js';

const DEFAULT_APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

let PORTAL_VERSION = '1.1.0';
try {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  if (pkg?.version) PORTAL_VERSION = String(pkg.version).trim();
} catch { /* fallback */ }

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function mountAdminRoutes({
  app,
  db,
  upstream,
  gptUpstream = null,
  telegram,
  redeemService,
  appRoot = DEFAULT_APP_ROOT,
  onSelfRestart = null,
  getSelfRestart = null,
  onSettingsUpdated = null,
  getRuntimeInfo = null
}) {
  // 简单登录限流（单 IP 15 分钟内最多 20 次尝试）
  const loginAttempts = new Map();
  function checkLoginRateLimit(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const record = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
    if (record.resetAt <= now) {
      record.count = 0;
      record.resetAt = now + 15 * 60 * 1000;
    }
    record.count += 1;
    loginAttempts.set(ip, record);
    if (record.count > 30) {
      return res.status(429).json({ error: 'TOO_MANY_ATTEMPTS', message: '登录尝试过于频繁，请 15 分钟后再试' });
    }
    return next();
  }

  const requireAuth = createRequireAuth(db);
  const requireAdmin = createRequireAdmin(db);
  const cdkDisabledHandler = (_req, res) => res.status(410).json({
    ok: false,
    error: 'CDK_DISABLED',
    message: 'CDK 功能已禁用（当前为个人直用模式）'
  });

  // ---------- Realtime Admin Change Stream (SSE) ----------
  const liveClients = new Set();
  let pendingChange = null;
  let changeFlushTimer = null;

  const flushLiveChanges = () => {
    changeFlushTimer = null;
    if (!pendingChange) return;
    const payload = `data: ${JSON.stringify({ type: 'changed', ...pendingChange })}\n\n`;
    pendingChange = null;
    for (const client of [...liveClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        liveClients.delete(client);
        continue;
      }
      try {
        client.res.write(payload);
      } catch {
        liveClients.delete(client);
      }
    }
  };

  const queueLiveChange = (event) => {
    pendingChange = event || { seq: Date.now(), at: new Date().toISOString() };
    if (changeFlushTimer) return;
    changeFlushTimer = setTimeout(flushLiveChanges, 120);
    changeFlushTimer.unref?.();
  };

  const unsubscribeLiveChanges = typeof db.subscribeChanges === 'function'
    ? db.subscribeChanges(queueLiveChange)
    : () => {};
  app.locals.unsubscribeAdminLiveChanges = unsubscribeLiveChanges;

  app.get('/api/admin/events', requireAdmin, (req, res) => {
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();
    res.write(`retry: 3000\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'ready', at: new Date().toISOString() })}\n\n`);

    const client = { res, sessionId: req.sessionId || '' };
    liveClients.add(client);
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(': heartbeat\n\n');
      } catch { /* close handler removes the client */ }
    }, 15_000);
    heartbeat.unref?.();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      liveClients.delete(client);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  // ---------- First-Time Frontend Setup ----------
  app.get('/api/admin/setup/status', (_req, res) => {
    return res.json({ ok: true, initialized: db.isInitialized() });
  });

  app.post('/api/admin/setup/init', checkLoginRateLimit, express.json({ limit: '32kb' }), (req, res) => {
    if (db.isInitialized()) {
      return res.status(409).json({
        ok: false,
        error: 'ALREADY_INITIALIZED',
        message: '系统已完成初始化，请直接登录后台'
      });
    }
    try {
      const { username, password, settings } = req.body ?? {};
      const result = db.initializeSetup({ username, password, settings });
      if (result.error) {
        const msgMap = {
          ALREADY_INITIALIZED: '系统已完成初始化，请直接登录后台',
          INVALID_USERNAME: '管理员用户名需为 3-32 位字母、数字或 ._- 组合',
          PASSWORD_TOO_SHORT: '登录密码长度需为 8-128 位'
        };
        const status = result.error === 'ALREADY_INITIALIZED' ? 409 : 400;
        return res.status(status).json({
          ok: false,
          error: result.error,
          message: msgMap[result.error] || result.error
        });
      }
      onSettingsUpdated?.(result.settings);
      const ip = req.ip || req.socket?.remoteAddress || '';
      const ua = req.get('user-agent') || '';
      const sess = db.createAdminSession({ ip, ua });
      setAdminCookie(res, sess.token, req, sess.ttlSec);
      return res.status(201).json({
        ok: true,
        admin: db.getAdminProfile(),
        settings: result.settings,
        runtime: getRuntimeInfo?.() || null
      });
    } catch (err) {
      if (err?.status === 400) {
        return res.status(400).json({ ok: false, error: err.code || 'SETTINGS_INVALID', message: err.message });
      }
      throw err;
    }
  });

  // ---------- Auth & 2FA ----------
  app.post('/api/admin/auth/login', checkLoginRateLimit, express.json({ limit: '16kb' }), (req, res) => {
    if (!db.isInitialized()) {
      return res.status(403).json({
        ok: false,
        error: 'SETUP_REQUIRED',
        message: '系统尚未初始化，请先完成首次前端配置向导'
      });
    }
    const { password } = req.body ?? {};
    const auth = db.authenticatePassword(password);
    if (!auth.ok) {
      const status = auth.error === 'MEMBER_DISABLED' ? 403 : 401;
      return res.status(status).json({ error: auth.error, message: auth.message || '密码或访问码错误' });
    }
    const ip = req.ip || req.socket?.remoteAddress || '';
    const ua = req.get('user-agent') || '';
    loginAttempts.delete(ip || 'unknown');
    if (auth.require2fa) {
      return res.json({ ok: true, require2fa: true, tempToken: auth.tempToken });
    }
    if (auth.role === 'member') {
      const sess = db.createSession({ userId: auth.userId, role: 'member', ip, ua });
      setAdminCookie(res, sess.token, req, sess.ttlSec);
      return res.json({
        ok: true,
        require2fa: false,
        role: 'member',
        user: auth.user,
        admin: null,
        redirectTo: '/gemini'
      });
    }
    const sess = db.createSession({ userId: 'admin', role: 'admin', ip, ua });
    setAdminCookie(res, sess.token, req, sess.ttlSec);
    const adminProfile = db.getAdminProfile();
    telegram.notifyAdminLogin({ username: adminProfile.username, ip, ua, via2fa: false }).catch(() => {});
    return res.json({ ok: true, require2fa: false, role: 'admin', user: adminProfile, admin: adminProfile });
  });

  app.post('/api/admin/auth/verify-2fa', checkLoginRateLimit, express.json({ limit: '8kb' }), (req, res) => {
    if (!db.isInitialized()) {
      return res.status(403).json({
        ok: false,
        error: 'SETUP_REQUIRED',
        message: '系统尚未初始化，请先完成首次前端配置向导'
      });
    }
    const { tempToken, code } = req.body ?? {};
    const verified = db.verifyAdmin2faLogin(tempToken, code);
    if (!verified.ok) {
      return res.status(401).json({
        error: verified.error,
        message: verified.error === 'TWO_FA_SESSION_EXPIRED' ? '2FA 会话已过期，请重新输入密码' : '动态验证码或恢复码错误'
      });
    }
    const ip = req.ip || req.socket?.remoteAddress || '';
    const ua = req.get('user-agent') || '';
    loginAttempts.delete(ip || 'unknown');
    const sess = db.createAdminSession({ ip, ua });
    setAdminCookie(res, sess.token, req, sess.ttlSec);
    const adminProfile = db.getAdminProfile();
    telegram.notifyAdminLogin({ username: adminProfile.username, ip, ua, via2fa: true }).catch(() => {});
    return res.json({ ok: true, usedBackup: verified.usedBackup, role: 'admin', user: adminProfile, admin: adminProfile });
  });

  app.post('/api/admin/auth/logout', (req, res) => {
    const cookies = parseCookies(req.get('cookie'));
    if (cookies[COOKIE_NAME]) db.revokeAdminSession(cookies[COOKIE_NAME]);
    clearAdminCookie(res);
    return res.json({ ok: true });
  });

  app.post('/api/admin/auth/logout-all', requireAdmin, express.json({ limit: '4kb' }), (req, res) => {
    const includeMembers = Boolean(req.body?.includeMembers);
    const r = db.revokeAllAdminSessions({ includeMembers });
    clearAdminCookie(res);
    return res.json({ ok: true, revokedCount: r.revokedCount, reloginRequired: true });
  });

  app.get('/api/admin/auth/me', requireAuth, (req, res) => {
    return res.json({
      ok: true,
      role: req.user.role,
      user: req.user,
      admin: req.admin
    });
  });

  app.post('/api/admin/auth/password', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const { oldPassword, newPassword, newUsername } = req.body ?? {};
    const r = db.changeAdminPassword(oldPassword, newPassword, newUsername);
    if (r.error) {
      const msg = r.message
        || (r.error === 'OLD_PASSWORD_WRONG' ? '原密码不正确' : '新密码长度不能少于 8 位');
      return res.status(400).json({ error: r.error, message: msg });
    }
    clearAdminCookie(res);
    return res.json(r);
  });

  app.post('/api/admin/auth/2fa/setup', requireAdmin, (_req, res) => {
    return res.json(db.beginTotpSetup());
  });

  app.post('/api/admin/auth/2fa/confirm', requireAdmin, express.json({ limit: '8kb' }), (req, res) => {
    const r = db.confirmTotpSetup(req.body?.code);
    if (r.error) {
      return res.status(400).json({ error: r.error, message: '6 位动态验证码校验失败，请核对手机时间与密钥' });
    }
    db.revokeAllAdminSessions({ exceptToken: req.adminToken });
    return res.json({ ...r, profile: db.getAdminProfile() });
  });

  app.post('/api/admin/auth/2fa/disable', requireAdmin, express.json({ limit: '8kb' }), (req, res) => {
    const r = db.disableTotp(req.body?.password, req.body?.code);
    if (r.error) {
      return res.status(400).json({
        error: r.error,
        message: r.error === 'INVALID_PASSWORD' ? '登录密码错误' : '动态验证码或恢复码错误'
      });
    }
    db.revokeAllAdminSessions({ exceptToken: req.adminToken });
    return res.json({ ...r, profile: db.getAdminProfile() });
  });

  app.post('/api/admin/auth/2fa/backup-codes', requireAdmin, express.json({ limit: '8kb' }), (req, res) => {
    const r = db.regenerateBackupCodes(req.body?.code);
    if (r.error) return res.status(400).json({ error: r.error, message: '动态验证码错误' });
    return res.json(r);
  });

  // ---------- Overview ----------
  app.get('/api/admin/overview', requireAdmin, (_req, res) => {
    const s = db.getSanitizedSettings();
    return res.json({
      stats: db.getDashboardStats(),
      recentOrders: db.listOrders({ limit: 10 }),
      admin: db.getAdminProfile(),
      setupSummary: {
        upstreamConfigured: Boolean(s.configured?.upstream),
        gptConfigured: Boolean(s.configured?.gpt),
        telegramConfigured: Boolean(s.configured?.telegram),
        hasUpstreamUrl: Boolean(s.upstreamUrl),
        hasUpstreamApiKey: Boolean(s.hasUpstreamApiKey)
      }
    });
  });

  // ---------- Plans ----------
  app.get('/api/admin/plans', requireAdmin, (_req, res) => {
    const plans = db.listPlans({ onlyEnabled: false }).map((p) => ({
      ...p,
      unusedCdkCount: db.getUnusedCdkCount(p.id)
    }));
    return res.json({ plans });
  });

  app.post('/api/admin/plans', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.createPlan(req.body ?? {});
    if (r.error) return res.status(400).json({ error: r.error, message: '请填写套餐名称与上游套餐 ID' });
    return res.status(201).json(r);
  });

  app.put('/api/admin/plans/:id', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.updatePlan(req.params.id, req.body ?? {});
    if (r.error) return res.status(404).json({ error: r.error });
    return res.json(r);
  });

  app.delete('/api/admin/plans/:id', requireAdmin, (req, res) => {
    const r = db.deletePlan(req.params.id);
    if (r.error) {
      return res.status(r.error === 'PLAN_NOT_FOUND' ? 404 : 409).json({
        error: r.error,
        message: '套餐不存在'
      });
    }
    return res.json(r);
  });

  app.post('/api/admin/plans/sync-upstream', requireAdmin, async (_req, res) => {
    const fetched = await upstream.fetchPlans();
    if (!fetched.ok) return res.status(502).json({ error: fetched.error, message: fetched.detail });
    const existing = new Set(db.listPlans().map((p) => p.upstreamPlanId));
    const added = [];
    for (const up of fetched.plans) {
      if (!up?.id || existing.has(up.id)) continue;
      const created = db.createPlan({
        name: up.label || up.id,
        upstreamPlanId: up.id,
        storage: up.storage || '',
        displayPrice: up.referencePrice || (up.billingPeriod === 'annual' ? '年付订阅' : '月付订阅'),
        description: `从上游自动同步 (${up.productId || up.id})`,
        defaultCountry: up.referenceMarket || 'JP'
      });
      if (created.plan) added.push(created.plan);
    }
    return res.json({ ok: true, upstreamPlans: fetched.plans, added });
  });

  // ---------- Countries ----------
  app.get('/api/admin/countries', requireAdmin, (_req, res) => {
    const countries = db.listCountries({ onlyEnabled: false });
    const cards = db.listCards({ status: 'active' });
    const enriched = countries.map((c) => {
      const matchingCards = cards.filter((card) => card.country === c.code || card.country === 'ANY');
      const remainingUses = matchingCards.reduce((sum, item) => sum + item.remaining, 0);
      return { ...c, availableCards: matchingCards.length, remainingUses };
    });
    return res.json({ countries: enriched });
  });

  app.post('/api/admin/countries', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.upsertCountry(req.body ?? {});
    if (r.error) return res.status(400).json({ error: r.error, message: '请填写合法的两位国家代码（如 JP）与国家名称' });
    return res.status(201).json(r);
  });

  app.put('/api/admin/countries/:code', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.upsertCountry({ ...req.body, code: req.params.code });
    if (r.error) return res.status(400).json({ error: r.error });
    return res.json(r);
  });

  app.delete('/api/admin/countries/:code', requireAdmin, (req, res) => {
    const r = db.deleteCountry(req.params.code);
    if (r.error) return res.status(404).json({ error: r.error });
    return res.json(r);
  });

  // ---------- Card Pool ----------
  app.get('/api/admin/cards', requireAdmin, (req, res) => {
    const cards = db.listCards({
      status: String(req.query.status || ''),
      country: String(req.query.country || ''),
      groupTag: String(req.query.groupTag || ''),
      q: String(req.query.q || '')
    });
    return res.json({ cards, stats: db.getCardStats() });
  });

  app.post('/api/admin/cards', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.addCard(req.body ?? {});
    if (r.error) return res.status(400).json({ error: r.error, message: (r.details || []).join('；') || r.error });
    return res.status(201).json({ card: r.card, stats: db.getCardStats() });
  });

  app.post('/api/admin/cards/batch', requireAdmin, express.json({ limit: '1mb' }), (req, res) => {
    const { text, defaults } = req.body ?? {};
    const parsed = parseBatchCards(text, defaults || {});
    if (!parsed.items.length && parsed.errors.length) {
      return res.status(400).json({
        error: 'BATCH_PARSE_FAILED',
        message: `未能解析出有效卡密（共 ${parsed.errors.length} 行格式有误）`,
        parseErrors: parsed.errors
      });
    }
    const { added, skipped } = db.batchAddCards(parsed.items);
    return res.status(201).json({
      ok: true,
      addedCount: added.length,
      skippedCount: skipped.length,
      parseErrorCount: parsed.errors.length,
      added,
      skipped,
      parseErrors: parsed.errors,
      stats: db.getCardStats()
    });
  });

  app.post('/api/admin/cards/batch-delete', requireAdmin, express.json({ limit: '256kb' }), (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({
        ok: false,
        error: 'CARD_IDS_REQUIRED',
        message: '请先选择要删除的卡片'
      });
    }
    const r = db.deleteCards(ids);
    if (r.error) {
      return res.status(r.error === 'CARD_IDS_REQUIRED' ? 400 : 500).json({
        ok: false,
        error: r.error,
        message: r.error === 'CARD_IDS_REQUIRED' ? '请先选择要删除的卡片' : '批量删除卡片失败'
      });
    }
    return res.json({
      ok: true,
      deletedCount: r.deletedCount,
      deletedIds: r.deletedIds,
      missingIds: r.missingIds,
      stats: db.getCardStats()
    });
  });

  app.post('/api/admin/cards/parse-sheet', requireAdmin, express.raw({ type: '*/*', limit: '10mb' }), (req, res) => {
    const rawHeader = String(req.get('x-sheet-filename') || '').trim();
    let filename = 'cards.xlsx';
    if (rawHeader) {
      try { filename = decodeURIComponent(rawHeader); } catch { filename = rawHeader; }
    }
    const parsed = parseCardSpreadsheet(req.body, filename);
    if (!parsed.ok) {
      return res.status(parsed.status || 400).json(parsed);
    }
    return res.json({
      ok: true,
      filename: parsed.filename,
      totalRows: parsed.totalRows,
      validCount: parsed.validCount,
      errorCount: parsed.errorCount,
      detectedColumns: parsed.detectedColumns,
      lines: parsed.lines,
      errors: parsed.errors
    });
  });

  app.get('/api/admin/cards/:id/reveal', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    const r = db.getCardField(req.params.id, req.query.field);
    if (r.error === 'CARD_FIELD_INVALID') {
      return res.status(400).json({
        ok: false,
        error: r.error,
        message: '仅支持读取卡号（number）、有效期（exp）或 CVV（cvv）'
      });
    }
    if (r.error === 'CARD_NOT_FOUND') {
      return res.status(404).json({ ok: false, error: r.error, message: '卡片不存在或已被删除' });
    }
    if (r.error) {
      return res.status(500).json({
        ok: false,
        error: r.error,
        message: '卡片敏感信息无法读取，请检查主密钥配置后重试'
      });
    }
    return res.json({ ok: true, field: r.field, value: r.value });
  });

  app.patch('/api/admin/cards/:id', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.updateCard(req.params.id, req.body ?? {});
    if (r.error) {
      const status = r.error === 'CARD_NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ error: r.error, message: r.message || r.error });
    }
    return res.json({ card: r.card, stats: db.getCardStats() });
  });

  app.delete('/api/admin/cards/:id', requireAdmin, (req, res) => {
    const r = db.deleteCard(req.params.id);
    if (r.error) return res.status(404).json({ error: r.error });
    return res.json({ ok: true, stats: db.getCardStats() });
  });

  // ---------- CDKs (Disabled in personal direct-use mode) ----------
  app.get('/api/admin/cdks', requireAdmin, cdkDisabledHandler);
  app.post('/api/admin/cdks/generate', requireAdmin, cdkDisabledHandler);
  app.patch('/api/admin/cdks/:id', requireAdmin, cdkDisabledHandler);
  app.delete('/api/admin/cdks/:id', requireAdmin, cdkDisabledHandler);
  app.post('/api/admin/cdks/batch-action', requireAdmin, cdkDisabledHandler);

  // ---------- Orders ----------
  function sanitizeAdminOrder(order) {
    if (!order || typeof order !== 'object') return order;
    const { upstreamOrderToken: _t, upstreamSessionToken: _st, ...safe } = order;
    return { ...safe, inspectionKind: getOrderInspectionKind(order) };
  }

  app.get('/api/admin/orders', requireAdmin, (req, res) => {
    const orders = db.listOrders({
      status: String(req.query.status || ''),
      country: String(req.query.country || ''),
      ownerId: String(req.query.ownerId || ''),
      q: String(req.query.q || ''),
      limit: Number(req.query.limit || 200)
    }).map(sanitizeAdminOrder);
    return res.json({ orders });
  });

  app.post('/api/admin/orders/batch-delete', requireAdmin, express.json({ limit: '256kb' }), (req, res) => {
    const r = redeemService.deleteOrders(req.body?.ids);
    if (r.error) return res.status(r.status || 500).json(r);
    return res.json(r);
  });

  app.get('/api/admin/orders/:id', requireAdmin, (req, res) => {
    const order = db.getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
    return res.json({ order: sanitizeAdminOrder(order) });
  });

  app.post('/api/admin/orders/:id/sync', requireAdmin, async (req, res) => {
    const r = await redeemService.syncOrderStatus(req.params.id);
    if (r.error) return res.status(r.error === 'ORDER_NOT_FOUND' ? 404 : 502).json(r);
    return res.json({ ok: true, order: sanitizeAdminOrder(r.order) });
  });

  app.get('/api/admin/orders/:id/3ds', requireAdmin, async (req, res) => {
    const r = await redeemService.getOrderThreeDs(req.params.id);
    if (!r.ok) return res.status(r.status || 502).json(r);
    return res.json({
      ok: true,
      order: sanitizeAdminOrder(r.order),
      upstreamStatus: r.upstreamStatus,
      threeDs: r.threeDs
    });
  });

  app.get('/api/admin/orders/:id/3ds/screenshot', requireAdmin, async (req, res) => {
    const r = await redeemService.getOrderThreeDsScreenshot(req.params.id);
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

  app.post('/api/admin/orders/:id/3ds/action', requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
    const r = await redeemService.submitOrderThreeDsAction(req.params.id, req.body ?? {}, {
      actorName: req.admin?.username || 'admin',
      actorRole: 'admin'
    });
    if (!r.ok) return res.status(r.status || 502).json(r);
    return res.json({
      ok: true,
      order: sanitizeAdminOrder(r.order),
      action: r.action,
      threeDs: r.threeDs
    });
  });

  app.get('/api/admin/orders/:id/region-confirm', requireAdmin, async (req, res) => {
    const r = await redeemService.getOrderRegionConfirm(req.params.id);
    if (!r.ok) return res.status(r.status || 502).json(r);
    return res.json({
      ok: true,
      order: sanitizeAdminOrder(r.order),
      upstreamStatus: r.upstreamStatus,
      lockedRegion: r.lockedRegion,
      regionConfirm: r.regionConfirm
    });
  });

  app.post('/api/admin/orders/:id/region-confirm', requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
    const r = await redeemService.submitOrderRegionConfirm(req.params.id, req.body ?? {}, {
      adminUsername: req.admin?.username || 'admin'
    });
    if (!r.ok) return res.status(r.status || 502).json(r);
    return res.json({
      ok: true,
      order: sanitizeAdminOrder(r.order),
      action: r.action,
      lockedRegion: r.lockedRegion,
      regionConfirm: r.regionConfirm
    });
  });

  app.post('/api/admin/orders/:id/cancel', requireAdmin, async (req, res) => {
    const r = await redeemService.cancelOrder(req.params.id);
    if (r.error) return res.status(404).json(r);
    return res.json({ ok: true, order: sanitizeAdminOrder(r.order) });
  });

  app.post('/api/admin/orders/:id/refund-cdk', requireAdmin, cdkDisabledHandler);

  app.patch('/api/admin/orders/:id/bound-card', requireAdmin, express.json({ limit: '8kb' }), (req, res) => {
    const order = db.getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
    const rawLast4 = String(req.body?.boundCardLast4 ?? '').trim();
    if (rawLast4 && !/^\d{4}$/.test(rawLast4)) {
      return res.status(400).json({ ok: false, error: 'INVALID_CARD_LAST4', message: '卡尾号必须为 4 位数字' });
    }
    const note = typeof req.body?.adminCardNote === 'string' ? req.body.adminCardNote.trim().slice(0, 200) : undefined;
    const updated = db.updateOrder(order.id, (o) => {
      if (rawLast4) {
        o.boundCardLast4 = rawLast4;
        if (o.useExistingCard) o.cardMasked = `已有卡 •••• ${rawLast4}`;
      }
      if (note !== undefined) o.adminCardNote = note;
      o.events.push({
        at: new Date().toISOString(),
        stage: 'ADMIN',
        detail: `管理员 ${req.admin.username} 更新绑定卡尾号记录${rawLast4 ? ` (${rawLast4})` : ''}${note ? ` · ${note}` : ''}`
      });
    });
    return res.json({ ok: true, order: sanitizeAdminOrder(updated) });
  });

  app.delete('/api/admin/orders/:id', requireAdmin, (req, res) => {
    const r = redeemService.deleteOrder(req.params.id);
    if (r.error) return res.status(r.status || 500).json(r);
    return res.json(r);
  });

  // ---------- Members (Multi-User Access & Quota Isolation) ----------
  app.get('/api/admin/users', requireAdmin, (_req, res) => {
    const users = db.listMembers();
    const stats = {
      total: users.length,
      enabled: users.filter((u) => u.enabled).length,
      disabled: users.filter((u) => !u.enabled).length,
      activeSessions: users.reduce((sum, u) => sum + Number(u.activeSessions || 0), 0),
      totalSuccess: users.reduce((sum, u) => sum + Number(u.usage?.successTotal || 0), 0)
    };
    return res.json({ ok: true, users, stats, cardStats: db.getCardStats() });
  });

  app.post('/api/admin/users', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.createMember(req.body ?? {});
    if (r.error) {
      const status = r.error === 'PASSWORD_CONFLICT' ? 409 : 400;
      return res.status(status).json({ ok: false, error: r.error, message: r.message || r.error });
    }
    return res.status(201).json(r);
  });

  app.patch('/api/admin/users/:id', requireAdmin, express.json({ limit: '16kb' }), (req, res) => {
    const r = db.updateMember(req.params.id, req.body ?? {});
    if (r.error) {
      const status = r.error === 'MEMBER_NOT_FOUND' ? 404 : 400;
      return res.status(status).json({ ok: false, error: r.error, message: r.message || r.error });
    }
    return res.json(r);
  });

  app.post('/api/admin/users/:id/password', requireAdmin, express.json({ limit: '8kb' }), (req, res) => {
    const r = db.resetMemberPassword(req.params.id, req.body?.password);
    if (r.error) {
      const status = r.error === 'MEMBER_NOT_FOUND' ? 404 : (r.error === 'PASSWORD_CONFLICT' ? 409 : 400);
      return res.status(status).json({ ok: false, error: r.error, message: r.message || r.error });
    }
    return res.json(r);
  });

  app.post('/api/admin/users/:id/logout', requireAdmin, (req, res) => {
    const member = db.getMember(req.params.id);
    if (!member) return res.status(404).json({ ok: false, error: 'MEMBER_NOT_FOUND', message: '成员不存在' });
    const r = db.revokeUserSessions(member.id);
    return res.json({ ok: true, revokedCount: r.revokedCount, user: db.getMemberProfile(member.id) });
  });

  app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
    const r = db.deleteMember(req.params.id);
    if (r.error) return res.status(404).json({ ok: false, error: r.error, message: r.message || r.error });
    return res.json({ ok: true });
  });

  // ---------- Settings, Upstream Test & TG ----------
  app.get('/api/admin/settings', requireAdmin, (_req, res) => {
    return res.json({
      settings: db.getSanitizedSettings(),
      runtime: getRuntimeInfo?.() || null
    });
  });

  app.put('/api/admin/settings', requireAdmin, express.json({ limit: '32kb' }), (req, res) => {
    try {
      const settings = db.updateSettings(req.body ?? {});
      onSettingsUpdated?.(settings);
      return res.json({
        settings,
        runtime: getRuntimeInfo?.() || null
      });
    } catch (err) {
      if (err?.status === 400) {
        return res.status(400).json({ ok: false, error: err.code || 'SETTINGS_INVALID', message: err.message });
      }
      throw err;
    }
  });

  app.post('/api/admin/settings/extension-file', requireAdmin, express.raw({ type: '*/*', limit: '25mb' }), (req, res) => {
    const rawHeader = String(req.get('x-extension-filename') || '').trim();
    let filename = 'kc-gpay-hh-extension.zip';
    if (rawHeader) {
      try { filename = decodeURIComponent(rawHeader); } catch { filename = rawHeader; }
    }
    const result = db.saveLocalExtensionFile(req.body, filename);
    if (!result.ok) {
      return res.status(result.status || 400).json(result);
    }
    return res.json({
      ok: true,
      file: result.file,
      settings: db.getSanitizedSettings()
    });
  });

  app.delete('/api/admin/settings/extension-file', requireAdmin, (_req, res) => {
    db.deleteLocalExtensionFile();
    return res.json({
      ok: true,
      settings: db.getSanitizedSettings()
    });
  });

  app.get('/api/admin/update-check', requireAdmin, async (_req, res) => {
    const raw = db.getRawSettings();
    const baseUrl = String(raw.upstreamUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) {
      return res.json({
        ok: true,
        currentVersion: PORTAL_VERSION,
        latestVersion: PORTAL_VERSION,
        hasUpdate: false,
        note: '尚未配置上游主站地址'
      });
    }
    try {
      const resp = await safeUpstreamRequest(baseUrl, '/api/public/cdk-portal/version', {
        headers: { Accept: 'application/json' },
        timeoutMs: 8000,
        allowLoopback: Boolean(raw.allowLoopbackUpstream),
        allowedOrigins: allowedUpstreamOrigins(raw.upstreamHostAllowlist)
      });
      let data = null;
      if (resp.text) {
        try { data = JSON.parse(resp.text); } catch { data = null; }
      }
      if (!resp.ok || !data?.version) {
        return res.status(502).json({
          ok: false,
          error: resp.error || 'UPDATE_CHECK_FAILED',
          currentVersion: PORTAL_VERSION,
          message: resp.message || `无法从官网获取版本信息（HTTP ${resp.status}）`
        });
      }
      const latestVersion = String(data.version).replace(/^v/i, '');
      const hasUpdate = compareSemver(latestVersion, PORTAL_VERSION) > 0;
      return res.json({
        ok: true,
        currentVersion: PORTAL_VERSION,
        latestVersion,
        hasUpdate,
        title: data.title || `CDK 兑换站 v${latestVersion}`,
        publishedAt: data.publishedAt || null,
        changelog: data.changelog || '',
        downloadNote: data.downloadNote || '',
        portalUrl: data.portalUrl || `${baseUrl}/app`,
        siteName: data.siteName || '',
        canSelfUpdate: Boolean(raw.upstreamApiKey)
      });
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: 'UPDATE_CHECK_FAILED',
        currentVersion: PORTAL_VERSION,
        message: `检测更新超时或网络异常：${String(err?.message || err)}`
      });
    }
  });

  let updateInProgress = false;
  app.post('/api/admin/update-apply', requireAdmin, express.json({ limit: '8kb' }), async (_req, res) => {
    if (updateInProgress) {
      return res.status(409).json({ ok: false, error: 'UPDATE_IN_PROGRESS', message: '正在执行在线更新，请勿重复点击' });
    }
    const raw = db.getRawSettings();
    if (!raw.upstreamUrl || !raw.upstreamApiKey) {
      return res.status(400).json({
        ok: false,
        error: 'UPSTREAM_KEY_REQUIRED',
        message: '请先在「环境与 2FA」中配置上游主站地址与 API Key 后再使用一键更新'
      });
    }
    updateInProgress = true;
    try {
      const fetched = await upstream.fetchUpdateBundle();
      if (!fetched.ok) {
        const status = fetched.status === 403 ? 403 : (fetched.status === 401 ? 401 : 502);
        return res.status(status).json({
          ok: false,
          error: fetched.error || 'UPDATE_DOWNLOAD_FAILED',
          message: fetched.message || fetched.detail || '从主站拉取更新包失败'
        });
      }
      const applied = applyUpdateBundle({
        appRoot,
        dataDir: db.dataDir,
        bundle: fetched.bundle,
        currentVersion: PORTAL_VERSION
      });
      if (!applied.ok) {
        return res.status(applied.status || 500).json(applied);
      }
      const restartFn = typeof getSelfRestart === 'function' ? getSelfRestart() : onSelfRestart;
      const willRestart = typeof restartFn === 'function';
      if (willRestart) {
        setTimeout(() => {
          try { restartFn(); } catch { process.exit(0); }
        }, 800).unref?.();
      }
      return res.json({
        ok: true,
        ...applied,
        restarting: willRestart,
        message: willRestart
          ? `已成功更新至 v${applied.toVersion}（共 ${applied.fileCount} 个文件），服务正在自动重启...`
          : `已成功更新至 v${applied.toVersion}（共 ${applied.fileCount} 个文件）`
      });
    } finally {
      updateInProgress = false;
    }
  });

  app.post('/api/admin/settings/test-upstream', requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
    const override = {};
    if (typeof req.body?.upstreamUrl === 'string' && req.body.upstreamUrl.trim()) {
      override.upstreamUrl = req.body.upstreamUrl.trim();
    } else if (req.body?.upstreamUrl != null && req.body.upstreamUrl !== '') {
      return res.status(400).json({ ok: false, error: 'UPSTREAM_URL_INVALID', message: '上游地址格式无效' });
    }
    const suppliedKey = req.body?.upstreamApiKey;
    if (typeof suppliedKey === 'string' && suppliedKey.trim() && !suppliedKey.includes('••••')) {
      override.upstreamApiKey = suppliedKey.trim();
    }
    if (typeof req.body?.allowLoopbackUpstream === 'boolean') {
      override.allowLoopbackUpstream = req.body.allowLoopbackUpstream;
    }
    if (req.body?.upstreamHostAllowlist !== undefined) {
      override.upstreamHostAllowlist = req.body.upstreamHostAllowlist;
    }
    const result = await upstream.testConnection(override);
    const body = toPublicUpstreamTestResult(result);
    if (!body.ok) {
      const status = ['UPSTREAM_NOT_CONFIGURED', 'UPSTREAM_URL_BLOCKED', 'UPSTREAM_URL_INVALID'].includes(body.error) ? 400 : 502;
      return res.status(status).json(body);
    }
    return res.json(body);
  });

  app.post('/api/admin/settings/test-gpt-upstream', requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
    if (!gptUpstream) {
      return res.status(500).json({ ok: false, error: 'GPT_UPSTREAM_NOT_READY', message: 'GPT 上游客户端未初始化' });
    }
    const override = {};
    if (typeof req.body?.gptUpstreamUrl === 'string' && req.body.gptUpstreamUrl.trim()) {
      override.gptUpstreamUrl = req.body.gptUpstreamUrl.trim();
    }
    const suppliedKey = req.body?.gptCardKey;
    if (typeof suppliedKey === 'string' && suppliedKey.trim() && !suppliedKey.includes('••••')) {
      override.gptCardKey = suppliedKey.trim();
    }
    if (typeof req.body?.allowLoopbackUpstream === 'boolean') {
      override.allowLoopbackUpstream = req.body.allowLoopbackUpstream;
    }
    if (req.body?.gptUpstreamHostAllowlist !== undefined) {
      override.gptUpstreamHostAllowlist = req.body.gptUpstreamHostAllowlist;
    }
    const result = await gptUpstream.inspectCard(override);
    if (!result.ok) {
      const status = [
        'GPT_UPSTREAM_NOT_CONFIGURED',
        'UPSTREAM_URL_BLOCKED',
        'UPSTREAM_URL_INVALID',
        'GPT_CARD_KEY_MISSING'
      ].includes(result.error)
        ? 400
        : 502;
      return res.status(status).json({
        ok: false,
        error: result.error,
        message: result.detail || result.error
      });
    }
    return res.json({ ok: true, card: result.card });
  });

  app.post('/api/admin/settings/test-tg', requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
    const raw = db.getRawSettings();
    const botToken = (req.body?.tgBotToken && !String(req.body.tgBotToken).includes('••••'))
      ? String(req.body.tgBotToken).trim()
      : raw.tgBotToken;
    const chatId = req.body?.tgChatId !== undefined ? String(req.body.tgChatId).trim() : raw.tgChatId;
    const threadId = req.body?.tgThreadId !== undefined ? String(req.body.tgThreadId).trim() : raw.tgThreadId;
    const apiBase = req.body?.tgApiBase ? String(req.body.tgApiBase).trim() : raw.tgApiBase;
    const result = await telegram.sendRaw({
      botToken,
      chatId,
      threadId,
      apiBase,
      allowLoopback: typeof req.body?.allowLoopbackUpstream === 'boolean' ? req.body.allowLoopbackUpstream : undefined,
      allowlist: req.body?.tgApiBaseAllowlist !== undefined ? req.body.tgApiBaseAllowlist : undefined,
      event: 'test',
      text: `<b>[${raw.siteName}]</b>\n🔔 Telegram 机器人通知测试成功！\n时间：<code>${new Date().toLocaleString('zh-CN', { hour12: false })}</code>`
    });
    if (!result.ok && !result.results) {
      return res.status(400).json({
        ok: false,
        error: result.error || 'TG_SEND_FAILED',
        message: result.message || 'Telegram 发送失败'
      });
    }
    if (!result.ok) {
      return res.status(502).json({
        ok: false,
        error: 'TG_SEND_FAILED',
        results: (result.results || []).map((item) => ({
          target: String(item.target || '').slice(0, 64),
          ok: false,
          error: String(item.error || '发送失败').slice(0, 180)
        }))
      });
    }
    return res.json({
      ok: true,
      results: (result.results || []).map((item) => ({
        target: String(item.target || '').slice(0, 64),
        ok: true,
        error: null
      }))
    });
  });

  app.get('/api/admin/tg-logs', requireAdmin, (_req, res) => {
    return res.json({ logs: db.listTgLogs(50) });
  });
}
