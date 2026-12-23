import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PortalDb, resolveExpressTrustProxy } from './store/db.js';
import { TelegramNotifier } from './services/telegram.js';
import { UpstreamClient } from './services/upstream.js';
import { GptUpstreamClient } from './services/gpt-upstream.js';
import { RedeemService } from './services/redeem-service.js';
import { attachCloudLoginWsProxy } from './services/cloud-login-proxy.js';
import { NovncService } from './services/novnc.js';
import { attachNovncWsProxy, attachUnknownWsFallback } from './services/novnc-proxy.js';
import { mountPublicRoutes } from './routes/public.js';
import { mountAdminRoutes } from './routes/admin.js';
import { mountNovncRoutes } from './routes/novnc.js';
import { getSessionFromRequest } from './utils/admin-auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');

export function createPortalApp({ dataDir, appRoot = rootDir, onSelfRestart = null } = {}) {
  const resolvedDataDir = dataDir
    ? path.resolve(dataDir)
    : path.resolve(rootDir, process.env.DATA_DIR || './data');

  const db = new PortalDb({ dataDir: resolvedDataDir });
  const telegram = new TelegramNotifier({ db });
  const upstream = new UpstreamClient({ db });
  const gptUpstream = new GptUpstreamClient({ db });
  const redeemService = new RedeemService({ db, upstream, gptUpstream, telegram });
  const novncService = new NovncService();
  redeemService.resumePendingOrders();

  let restartHandler = typeof onSelfRestart === 'function' ? onSelfRestart : null;

  const app = express();
  const applyRuntimeSettings = () => {
    const raw = db.getRawSettings();
    app.set('trust proxy', resolveExpressTrustProxy(raw.trustProxy));
  };
  applyRuntimeSettings();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
    if (host && (proto === 'http' || proto === 'https')) {
      db.recordDetectedOrigin(`${proto}://${host}`);
    }
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY'
    });
    next();
  });

  // 定期向主站上报在线心跳（仅上报实例ID/站点地址/版本号/汇总统计，不含任何密钥或用户隐私）
  let portalVersion = '1.3.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    if (pkg?.version) portalVersion = String(pkg.version).replace(/^v/i, '');
  } catch { /* ignore */ }
  const sendPortalHeartbeat = () => {
    const raw = db.getRawSettings();
    if (raw.portalHeartbeatEnabled === false) return;
    if (!raw.upstreamApiKey || !raw.upstreamUrl) return;
    const stats = db.getDashboardStats();
    upstream.sendHeartbeat({
      instanceId: db.getInstanceId(),
      version: portalVersion,
      siteName: raw.siteName || '',
      siteUrl: raw.siteUrl || '',
      detectedOrigin: raw.detectedOrigin || '',
      stats: {
        ordersTotal: stats.ordersTotal,
        ordersToday: stats.ordersToday,
        ordersSuccess: stats.ordersSuccess,
        cdksUnused: stats.cdksUnused,
        activePlans: stats.activePlans
      }
    }).catch(() => {});
  };
  const firstHb = setTimeout(sendPortalHeartbeat, 5000);
  firstHb.unref?.();
  const hbInterval = setInterval(sendPortalHeartbeat, 5 * 60 * 1000);
  hbInterval.unref?.();

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'gemini-cdk-portal',
      uptimeSec: Math.round(process.uptime())
    });
  });

  app.use('/assets', express.static(path.join(publicDir, 'assets'), {
    etag: false,
    maxAge: 0,
    dotfiles: 'deny',
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
  }));

  const getRuntimeInfo = () => ({
    host: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 10007),
    tz: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    dataDir: resolvedDataDir,
    configStorage: path.join(resolvedDataDir, 'portal-db.json'),
    masterKeySource: String(process.env.MASTER_KEY || '').trim()
      ? 'MASTER_KEY 启动环境变量'
      : `自动持久化 (${path.join(resolvedDataDir, '.master.key')})`,
    nodeVersion: process.version
  });

  mountPublicRoutes({ app, db, redeemService });
  mountAdminRoutes({
    app,
    db,
    upstream,
    gptUpstream,
    telegram,
    redeemService,
    appRoot,
    getSelfRestart: () => restartHandler,
    onSettingsUpdated: applyRuntimeSettings,
    getRuntimeInfo
  });
  mountNovncRoutes({ app, db, novncService, publicDir });

  // 个人直用工作台（需先登录后直接进入；未登录自动跳转 /admin）
  app.get(['/', '/gemini', '/redeem'], (req, res) => {
    if (!getSessionFromRequest(req, db)) {
      const nextTarget = req.path === '/' ? '/gemini' : req.path;
      return res.redirect(302, `/admin?next=${encodeURIComponent(nextTarget)}`);
    }
    return res.sendFile(path.join(publicDir, 'index.html'));
  });

  // 管理后台
  app.get(['/admin', '/admin/*'], (req, res) => {
    const session = getSessionFromRequest(req, db);
    if (session && session.user?.role !== 'admin') {
      return res.redirect(302, '/gemini');
    }
    return res.sendFile(path.join(publicDir, 'admin.html'));
  });

  app.use((_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));
  app.use((err, _req, res, _next) => {
    console.error('[HTTP ERROR]', err?.message || err);
    if (err?.status === 413) {
      return res.status(413).json({ ok: false, error: 'PAYLOAD_TOO_LARGE', message: '上传内容超出体积上限（最大 25MB）' });
    }
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR', message: '服务器内部错误' });
  });

  app.portal = {
    db,
    telegram,
    upstream,
    gptUpstream,
    redeemService,
    novncService,
    setSelfRestartHandler(fn) {
      restartHandler = typeof fn === 'function' ? fn : null;
    }
  };
  app.attachCloudLoginWsProxy = (httpServer) => attachCloudLoginWsProxy(httpServer, { redeemService, upstream, db });
  app.attachNovncWsProxy = (httpServer) => attachNovncWsProxy(httpServer, { db, novncService });
  app.attachUnknownWsFallback = (httpServer) => attachUnknownWsFallback(httpServer);
  return app;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 10007);
  const app = createPortalApp();
  const boot = app.portal.db.getBootstrapAdmin();
  if (boot) {
    console.log('============================================================');
    console.log('[INIT] 首次启动已创建默认管理员账号：');
    console.log(`       用户名: ${boot.username}`);
    console.log('       请尽快登录 /admin 修改密码并开启 2FA 双因素认证！');
    console.log('============================================================');
  } else if (!app.portal.db.isInitialized()) {
    console.log('============================================================');
    console.log('[INIT] 系统尚未初始化管理员与业务环境：');
    console.log(`       请直接用浏览器访问 http://${host}:${port}/admin 完成前端初始化向导。`);
    console.log('============================================================');
  }
  const server = app.listen(port, host, () => {
    console.log(`个人订阅开通工作台（需登录）: http://${host}:${port}/gemini`);
    console.log(`登录与管理后台地址:          http://${host}:${port}/admin`);
  });
  app.attachCloudLoginWsProxy(server);
  app.attachNovncWsProxy(server);
  app.attachUnknownWsFallback(server);
  app.portal.setSelfRestartHandler(() => {
    console.log('[UPDATER] 在线更新已写入，正在退出以便 Docker / 进程守护自动重启加载新版本...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref?.();
  });
}
