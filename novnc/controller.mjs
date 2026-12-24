import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const HOST = process.env.NOVNC_HOST || '0.0.0.0';
const PORT = Number(process.env.NOVNC_PORT || 6080);
const NOVNC_ROOT = path.resolve(process.env.NOVNC_ROOT || '/usr/share/novnc');
const STATE_ROOT = path.resolve(process.env.NOVNC_STATE_ROOT || '/run/novnc');
const PROFILE_ROOT = path.resolve(process.env.NOVNC_PROFILE_ROOT || '/tmp/novnc-profiles');
const BOOTSTRAP_HOST = String(process.env.NOVNC_BOOTSTRAP_HOST || 'cdk-portal').trim();
const MAX_SESSIONS = Math.max(1, Number(process.env.NOVNC_MAX_SESSIONS || 4));
const MAX_SESSIONS_PER_OWNER = Math.max(1, Number(process.env.NOVNC_MAX_SESSIONS_PER_OWNER || 2));
const IDLE_MS = Math.max(60_000, Number(process.env.NOVNC_IDLE_SECONDS || 1800) * 1000);
const MAX_LIFETIME_MS = Math.max(300_000, Number(process.env.NOVNC_MAX_LIFETIME_SECONDS || 14400) * 1000);
const DISPLAY_START = 100;
const VIEWPORT = { width: 1440, height: 900 };
const DEBUG = /^(1|true|yes)$/i.test(String(process.env.NOVNC_DEBUG || ''));
const START_PAGE_URL = `http://127.0.0.1:${PORT}/start`;
const REMOTE_KEYS = new Set([
  'Escape', 'Tab', 'Return', 'BackSpace', 'Delete', 'Home', 'End',
  'Left', 'Right', 'Up', 'Down', 'Page_Up', 'Page_Down',
  'ctrl+a', 'ctrl+c', 'ctrl+l', 'ctrl+r', 'ctrl+v', 'ctrl+x'
]);

const sessionsById = new Map();
const sessionsByKey = new Map();
let proxyTokenHash = '';
let serialTail = Promise.resolve();

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function serialize(task) {
  const run = serialTail.then(task, task);
  serialTail = run.catch(() => {});
  return run;
}

function normalizeAddress(address) {
  const raw = String(address || '').trim().toLowerCase();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function cleanText(value, field, maxLength = 128) {
  const text = String(value ?? '').trim();
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new HttpError(400, 'INVALID_REQUEST', `${field} 参数无效`);
  }
  if (!/^[A-Za-z0-9_.:@/-]+$/.test(text)) {
    throw new HttpError(400, 'INVALID_REQUEST', `${field} 参数包含不支持的字符`);
  }
  return text;
}

function cleanLabel(value, field, maxLength = 80) {
  const text = String(value ?? '').trim();
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new HttpError(400, 'INVALID_REQUEST', `${field} 参数无效`);
  }
  return text;
}

function cleanHttpUrl(value, field = 'url') {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.length > 2048) throw new HttpError(400, 'INVALID_URL', `${field} 过长`);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, 'INVALID_URL', `${field} 不是有效的网址，请以 http:// 或 https:// 开头`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_URL', `${field} 仅支持 http:// 或 https:// 地址`);
  }
  return parsed.toString();
}

function sleepSync(ms) {
  const lock = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(lock, 0, 0, ms);
}

function remoteInputEnv(session) {
  return {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    DISPLAY: `:${session.display}`,
    XAUTHORITY: path.join(session.sessionDir, 'Xauthority'),
    HOME: session.profileDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8'
  };
}

function sendRemoteInput(session, body) {
  const env = remoteInputEnv(session);
  const text = typeof body?.text === 'string' ? body.text : '';
  if (text) {
    if (text.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
      throw new HttpError(400, 'INVALID_TEXT', '发送文本内容无效或过长');
    }
    const result = spawnSync('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', text], {
      env,
      encoding: 'utf8',
      timeout: 10_000
    });
    if (result.error || result.status !== 0) {
      throw new HttpError(503, 'NOVNC_INPUT_FAILED', '发送文本到远程浏览器失败');
    }
    return;
  }
  const key = String(body?.key || '');
  if (!REMOTE_KEYS.has(key)) {
    throw new HttpError(400, 'INVALID_KEY', '不支持的快捷按键');
  }
  const result = spawnSync('xdotool', ['key', '--clearmodifiers', key], {
    env,
    encoding: 'utf8',
    timeout: 5_000
  });
  if (result.error || result.status !== 0) {
    throw new HttpError(503, 'NOVNC_INPUT_FAILED', '发送快捷按键到远程浏览器失败');
  }
}

function navigateRemote(session, rawUrl) {
  const target = cleanHttpUrl(rawUrl);
  if (!target) throw new HttpError(400, 'INVALID_URL', '请输入要打开的网址（http:// 或 https://）');
  const env = remoteInputEnv(session);
  const run = (args, timeout) => {
    const result = spawnSync('xdotool', args, { env, encoding: 'utf8', timeout });
    if (result.error || result.status !== 0) {
      throw new HttpError(503, 'NOVNC_INPUT_FAILED', '远程浏览器打开网址失败，请稍后重试');
    }
  };
  run(['key', '--clearmodifiers', 'ctrl+l'], 5_000);
  sleepSync(160);
  run(['type', '--clearmodifiers', '--delay', '12', '--', target], 12_000);
  sleepSync(160);
  run(['key', '--clearmodifiers', 'Return'], 5_000);
  return target;
}

const START_PAGE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>人工验证工作台 · 独立浏览器起始页</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; font-family: -apple-system, "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; background: #f6f7f9; color: #0f172a; display: flex; align-items: center; justify-content: center; padding: 32px; }
    .card { width: min(720px, 100%); background: #fff; border: 1px solid #e2e8f0; border-radius: 18px; padding: 36px 36px 30px; box-shadow: 0 18px 50px rgba(15, 23, 42, .08); }
    h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: -.01em; }
    p { margin: 0 0 22px; color: #475569; line-height: 1.65; font-size: 14px; }
    .bar { display: flex; gap: 10px; margin-bottom: 22px; }
    input { flex: 1; min-width: 0; height: 44px; border: 1px solid #cbd5e1; border-radius: 12px; padding: 0 14px; font-size: 15px; outline: none; }
    input:focus { border-color: #0052ff; box-shadow: 0 0 0 3px rgba(0, 82, 255, .14); }
    button { height: 44px; padding: 0 20px; border: 0; border-radius: 12px; background: #0052ff; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:hover { background: #0043d6; }
    .links { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    a.link { display: block; padding: 13px 16px; border: 1px solid #e2e8f0; border-radius: 12px; color: #0f172a; text-decoration: none; font-size: 14px; font-weight: 600; background: #f8fafc; }
    a.link:hover { border-color: #0052ff; color: #0052ff; background: #fff; }
    a.link small { display: block; margin-top: 3px; color: #64748b; font-weight: 400; font-size: 12px; }
    .tip { margin: 22px 0 0; padding: 12px 14px; border-radius: 12px; background: #fffbeb; border: 1px solid #fde68a; color: #92400e; font-size: 13px; line-height: 1.6; }
  </style>
</head>
<body>
  <main class="card">
    <h1>人工验证工作台 · 独立浏览器</h1>
    <p>这里是一个独立的隔离 Chromium 会话。可在下方输入网址打开任意页面；如需处理订单的 3DS 验证，请回到验证工作台查看实时验证画面。</p>
    <div class="bar">
      <input id="url" type="text" placeholder="输入网址，例如 accounts.google.com" autocomplete="off" spellcheck="false" autofocus>
      <button id="go" type="button">打开</button>
    </div>
    <div class="links">
      <a class="link" href="https://accounts.google.com/">Google 账号登录<small>accounts.google.com</small></a>
      <a class="link" href="https://one.google.com/">Google One<small>one.google.com</small></a>
      <a class="link" href="https://pay.google.com/">Google Pay<small>pay.google.com</small></a>
      <a class="link" href="https://www.google.com/">Google 搜索<small>www.google.com</small></a>
    </div>
    <p class="tip">提示：本浏览器与门户账号、订单任务相互独立，在这里的登录或操作不会自动同步到订单流程。</p>
  </main>
  <script>
    var input = document.getElementById('url');
    function go() {
      var value = input.value.trim();
      if (!value) return;
      if (!/^https?:\\/\\//i.test(value)) value = 'https://' + value;
      location.href = value;
    }
    document.getElementById('go').addEventListener('click', go);
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); go(); }
    });
  </script>
</body>
</html>`;

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function rejectUpgrade(socket, status = 403, message = 'Forbidden') {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  try { socket.destroy(); } catch { /* ignore */ }
}

async function readJson(req, limit = 16 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', '请求体不是有效 JSON');
  }
}

function timingSafeTokenEqual(provided) {
  if (!proxyTokenHash || !provided) return false;
  const left = Buffer.from(sha256(provided), 'hex');
  const right = Buffer.from(proxyTokenHash, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isAuthorized(req) {
  return timingSafeTokenEqual(req.headers['x-novnc-token']);
}

async function isBootstrapPeer(req) {
  if (!BOOTSTRAP_HOST) return false;
  const remote = normalizeAddress(req.socket.remoteAddress);
  if (!remote || remote === '127.0.0.1' || remote === '::1') return false;
  try {
    const rows = await dns.lookup(BOOTSTRAP_HOST, { all: true });
    return rows.some((row) => normalizeAddress(row.address) === remote);
  } catch {
    return false;
  }
}

function publicSession(session) {
  return {
    id: session.id,
    ownerId: session.ownerId,
    scope: session.scope,
    label: session.label,
    startUrl: session.startUrl || START_PAGE_URL,
    vncPassword: session.vncPassword,
    viewport: session.viewport,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    expiresAt: Math.min(session.createdAtMs + MAX_LIFETIME_MS, session.lastActivityAt + IDLE_MS)
  };
}

function aliveProcess(session, name) {
  const proc = session.procs?.[name];
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null && !proc.__spawnError);
}

function allSessionProcsAlive(session) {
  return ['xvfb', 'openbox', 'chromium', 'x11vnc', 'websockify'].every((name) => aliveProcess(session, name));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForDisplay(display, session, timeoutMs = 8000) {
  const socketPath = `/tmp/.X11-unix/X${display}`;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (session.launchError) {
        clearInterval(timer);
        reject(session.launchError);
        return;
      }
      if (!aliveProcess(session, 'xvfb') && session.procs.xvfb) {
        clearInterval(timer);
        reject(new Error('Xvfb 启动失败'));
        return;
      }
      if (fs.existsSync(socketPath)) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        reject(new Error('Xvfb 启动超时'));
      }
    }, 80);
    timer.unref?.();
  });
}

function waitForPort(port, proc, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(retryTimer);
      if (error) reject(error);
      else resolve();
    };
    const probe = () => {
      if (finished) return;
      if (proc?.__spawnError) return finish(proc.__spawnError);
      if (proc && proc.exitCode !== null) return finish(new Error(`进程提前退出 (${proc.exitCode})`));
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.setTimeout(500);
      socket.once('connect', () => {
        socket.destroy();
        finish();
      });
      socket.once('timeout', () => {
        socket.destroy();
        retry();
      });
      socket.once('error', () => retry());
    };
    const retry = () => {
      if (finished) return;
      if (Date.now() - started >= timeoutMs) return finish(new Error(`端口 ${port} 启动超时`));
      retryTimer = setTimeout(probe, 100);
      retryTimer.unref?.();
    };
    let retryTimer = null;
    probe();
  });
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function allocateDisplay() {
  const used = new Set();
  for (const session of sessionsById.values()) {
    if (!session.closing) used.add(session.display);
  }
  for (let display = DISPLAY_START; display < 1000; display += 1) {
    if (used.has(display)) continue;
    if (fs.existsSync(`/tmp/.X11-unix/X${display}`)) continue;
    return display;
  }
  throw new HttpError(503, 'NOVNC_DISPLAYS_FULL', '远程浏览器显示资源已满，请关闭空闲会话后重试');
}

function attachProcessLogs(proc, session, name) {
  const capture = (chunk) => {
    if (!DEBUG) return;
    const text = String(chunk || '').trim();
    if (text) console.log(`[novnc:${session.id.slice(0, 6)}:${name}] ${text.slice(0, 1000)}`);
  };
  proc.stdout?.on('data', capture);
  proc.stderr?.on('data', capture);
}

function spawnTracked(session, name, command, args, options = {}) {
  const proc = spawn(command, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  });
  proc.__name = name;
  session.procs[name] = proc;
  attachProcessLogs(proc, session, name);
  proc.once('error', (error) => {
    proc.__spawnError = error;
    if (!session.launchError) session.launchError = new Error(`${name} 启动失败: ${error.message}`);
  });
  proc.once('exit', (code, signal) => {
    if (session.closing || session.launching) return;
    if (['xvfb', 'chromium', 'x11vnc', 'websockify'].includes(name) && session.alive) {
      session.alive = false;
      console.warn(`[novnc] 会话 ${session.id.slice(0, 8)} 的 ${name} 已退出 (${code ?? signal ?? 'unknown'})`);
      serialize(() => closeSession(session)).catch(() => {});
    }
  });
  return proc;
}

async function writeXauthority(session, xauthorityPath) {
  const cookie = crypto.randomBytes(16).toString('hex');
  const result = spawnSync(
    'xauth',
    ['-f', xauthorityPath, 'add', `:${session.display}`, '.', cookie],
    { encoding: 'utf8', timeout: 5000 }
  );
  if (result.status !== 0) {
    throw new Error(`生成 X11 授权失败: ${String(result.stderr || result.error?.message || '').trim()}`);
  }
  await fsp.chmod(xauthorityPath, 0o600);
  await fsp.chown(xauthorityPath, session.browserUid, session.browserGid);
}

async function launchSession(session) {
  session.launching = true;
  const sessionDir = session.sessionDir;
  const profileDir = session.profileDir;
  const runtimeDir = path.join(profileDir, 'runtime');
  const homeDir = path.join(profileDir, 'home');
  const xauthority = path.join(sessionDir, 'Xauthority');
  const passwordFile = path.join(sessionDir, 'vnc.password');

  await fsp.mkdir(sessionDir, { recursive: true, mode: 0o711 });
  await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(homeDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await fsp.chown(profileDir, session.browserUid, session.browserGid);
  await fsp.chown(homeDir, session.browserUid, session.browserGid);
  await fsp.chown(runtimeDir, session.browserUid, session.browserGid);
  await fsp.writeFile(passwordFile, `${session.vncPassword}\n`, { mode: 0o600 });
  await fsp.chown(passwordFile, 0, 0);
  await writeXauthority(session, xauthority);

  const baseEnv = {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: process.env.TZ || 'Asia/Shanghai'
  };
  const display = `:${session.display}`;
  const browserEnv = {
    ...baseEnv,
    DISPLAY: display,
    HOME: homeDir,
    XAUTHORITY: xauthority,
    XDG_RUNTIME_DIR: runtimeDir,
    XDG_CONFIG_HOME: path.join(profileDir, '.config'),
    XDG_CACHE_HOME: path.join(profileDir, '.cache')
  };
  const browserIdentity = { uid: session.browserUid, gid: session.browserGid };

  spawnTracked(session, 'xvfb', 'Xvfb', [
    display,
    '-screen', '0', `${VIEWPORT.width}x${VIEWPORT.height}x24`,
    '-nolisten', 'tcp',
    '-auth', xauthority,
    '-noreset',
    '-dpi', '96'
  ], { env: baseEnv });
  await waitForDisplay(session.display, session);
  await wait(250);

  spawnTracked(session, 'openbox', 'openbox', ['--sm-disable'], {
    env: browserEnv,
    ...browserIdentity
  });
  spawnTracked(session, 'chromium', 'chromium', [
    '--no-sandbox',
    // Docker 内无用户命名空间沙箱可用；test-type 同时隐藏 Chromium 的“不受支持参数”提示条
    '--test-type',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=TranslateUI,MediaRouter',
    '--password-store=basic',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    '--window-position=0,0',
    '--new-window',
    session.startUrl || START_PAGE_URL
  ], {
    env: browserEnv,
    ...browserIdentity
  });

  await wait(650);
  if (session.launchError) throw session.launchError;
  if (!aliveProcess(session, 'xvfb') || !aliveProcess(session, 'chromium')) {
    throw new Error('图形浏览器未能保持运行');
  }

  const vncEnv = { ...baseEnv, DISPLAY: display, XAUTHORITY: xauthority };
  spawnTracked(session, 'x11vnc', 'x11vnc', [
    '-display', display,
    '-auth', xauthority,
    '-passwdfile', passwordFile,
    '-rfbport', String(session.vncPort),
    '-localhost',
    '-forever',
    '-shared',
    '-noxdamage',
    '-quiet'
  ], { env: vncEnv });
  await waitForPort(session.vncPort, session.procs.x11vnc);

  spawnTracked(session, 'websockify', 'websockify', [
    `127.0.0.1:${session.wsPort}`,
    `127.0.0.1:${session.vncPort}`
  ], { env: baseEnv });
  await waitForPort(session.wsPort, session.procs.websockify);

  if (!allSessionProcsAlive(session)) throw new Error('远程浏览器子进程异常退出');
  session.alive = true;
  session.launching = false;
  session.lastActivityAt = Date.now();
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  try { process.kill(-proc.pid, 'SIGTERM'); } catch {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  }
  const graceful = await Promise.race([
    exited.then(() => true),
    wait(1800).then(() => false)
  ]);
  if (graceful || proc.exitCode !== null || proc.signalCode !== null) return;
  try { process.kill(-proc.pid, 'SIGKILL'); } catch {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
  await Promise.race([exited, wait(1200)]);
}

async function closeSession(session) {
  if (!session) return;
  if (session.closingPromise) return session.closingPromise;
  session.closingPromise = (async () => {
    session.closing = true;
    session.alive = false;
    if (sessionsById.get(session.id) === session) sessionsById.delete(session.id);
    if (sessionsByKey.get(session.key) === session) sessionsByKey.delete(session.key);
    const names = ['websockify', 'x11vnc', 'chromium', 'openbox', 'xvfb'];
    await Promise.all(names.map((name) => stopProcess(session.procs?.[name])));
    await Promise.all([
      fsp.rm(session.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
      fsp.rm(session.sessionDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    ]).catch(() => {});
  })();
  return session.closingPromise;
}

async function createOrGetSession(body) {
  return serialize(async () => {
    const ownerId = cleanText(body.ownerId, 'ownerId', 128);
    const scope = cleanText(body.scope || 'workspace', 'scope', 160);
    const label = cleanLabel(body.label || '远程浏览器', 'label', 80);
    const startUrl = cleanHttpUrl(body.startUrl) || START_PAGE_URL;
    const key = sha256(`${ownerId}\u0000${scope}`);
    const existing = sessionsByKey.get(key);
    if (existing && existing.alive && !existing.closing) {
      existing.lastActivityAt = Date.now();
      return { session: existing, created: false };
    }

    const active = [...sessionsById.values()].filter((item) => item.alive && !item.closing && !item.launching);
    if (active.length >= MAX_SESSIONS) {
      throw new HttpError(429, 'NOVNC_CAPACITY_FULL', '远程浏览器并发已满，请关闭不用的浏览器会话后重试');
    }
    if (active.filter((item) => item.ownerId === ownerId).length >= MAX_SESSIONS_PER_OWNER) {
      throw new HttpError(429, 'NOVNC_OWNER_LIMIT', `每位成员最多同时打开 ${MAX_SESSIONS_PER_OWNER} 个远程浏览器`);
    }

    const display = allocateDisplay();
    const [vncPort, wsPort] = await Promise.all([getFreePort(), getFreePort()]);
    const id = crypto.randomBytes(18).toString('base64url');
    const now = Date.now();
    const session = {
      id,
      key,
      ownerId,
      scope,
      label,
      startUrl,
      display,
      browserUid: 20000 + display,
      browserGid: 20000 + display,
      vncPort,
      wsPort,
      vncPassword: crypto.randomBytes(6).toString('base64url').slice(0, 8),
      viewport: { ...VIEWPORT },
      createdAt: new Date(now).toISOString(),
      createdAtMs: now,
      lastActivityAt: now,
      sessionDir: path.join(STATE_ROOT, 'sessions', id),
      profileDir: path.join(PROFILE_ROOT, id),
      procs: {},
      alive: false,
      launching: true,
      closing: false,
      closingPromise: null,
      launchError: null
    };
    sessionsById.set(id, session);
    sessionsByKey.set(key, session);
    try {
      await launchSession(session);
      return { session, created: true };
    } catch (error) {
      await closeSession(session);
      throw new HttpError(503, 'NOVNC_START_FAILED', `远程浏览器启动失败：${error.message}`);
    }
  });
}

function getSession(id) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(id || ''))) return null;
  const session = sessionsById.get(id);
  if (!session || !session.alive || session.closing) return null;
  session.lastActivityAt = Date.now();
  return session;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8'
};

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }
  let relative;
  try {
    relative = decodeURIComponent(pathname.slice('/novnc/'.length));
  } catch {
    return sendJson(res, 400, { ok: false, error: 'BAD_PATH' });
  }
  if (!relative || relative === '/') {
    res.writeHead(302, { Location: '/novnc/vnc.html', 'Cache-Control': 'no-store' });
    return res.end();
  }
  const cleanRelative = relative.replace(/^\/+/, '');
  const root = NOVNC_ROOT.endsWith(path.sep) ? NOVNC_ROOT : `${NOVNC_ROOT}${path.sep}`;
  const filePath = path.resolve(NOVNC_ROOT, cleanRelative);
  if (filePath !== NOVNC_ROOT && !filePath.startsWith(root)) {
    return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
  }
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
  }
  if (!stat.isFile()) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
  const headers = {
    'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

async function handleHttp(req, res) {
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return sendJson(res, 400, { ok: false, error: 'BAD_REQUEST' });
  }

  if (url.pathname === '/health' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      service: 'novnc-browser',
      sessions: [...sessionsById.values()].filter((item) => item.alive).length,
      capacity: MAX_SESSIONS
    });
  }

  if ((url.pathname === '/start' || url.pathname === '/start/') && req.method === 'GET') {
    const body = Buffer.from(START_PAGE_HTML, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    return res.end(body);
  }

  if (url.pathname === '/bootstrap' && req.method === 'POST') {
    if (!(await isBootstrapPeer(req))) {
      return sendJson(res, 403, { ok: false, error: 'BOOTSTRAP_FORBIDDEN' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    proxyTokenHash = sha256(token);
    return sendJson(res, 200, { ok: true, token });
  }

  if (url.pathname === '/novnc' || url.pathname.startsWith('/novnc/')) {
    return serveStatic(req, res, url.pathname);
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, error: 'NOVNC_AUTH_REQUIRED' });
  }

  if (url.pathname === '/sessions' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const { session, created } = await createOrGetSession(body);
      return sendJson(res, created ? 201 : 200, { ok: true, session: publicSession(session) });
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { ok: false, error: error.code, message: error.message });
      }
      return sendJson(res, 500, { ok: false, error: 'NOVNC_INTERNAL_ERROR', message: '远程浏览器服务内部错误' });
    }
  }

  const match = /^\/sessions\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
  const inputMatch = /^\/sessions\/([A-Za-z0-9_-]{16,64})\/input$/.exec(url.pathname);
  const navigateMatch = /^\/sessions\/([A-Za-z0-9_-]{16,64})\/navigate$/.exec(url.pathname);
  if (navigateMatch && req.method === 'POST') {
    const session = getSession(navigateMatch[1]);
    if (!session) {
      return sendJson(res, 404, { ok: false, error: 'NOVNC_SESSION_NOT_FOUND', message: '远程浏览器会话不存在或已关闭' });
    }
    try {
      const body = await readJson(req, 6 * 1024);
      const target = navigateRemote(session, body?.url);
      session.lastActivityAt = Date.now();
      return sendJson(res, 200, { ok: true, url: target });
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { ok: false, error: error.code, message: error.message });
      }
      return sendJson(res, 500, { ok: false, error: 'NOVNC_INTERNAL_ERROR', message: '远程浏览器打开网址失败' });
    }
  }
  if (inputMatch && req.method === 'POST') {
    const session = getSession(inputMatch[1]);
    if (!session) {
      return sendJson(res, 404, { ok: false, error: 'NOVNC_SESSION_NOT_FOUND', message: '远程浏览器会话不存在或已关闭' });
    }
    try {
      const body = await readJson(req, 8 * 1024);
      sendRemoteInput(session, body);
      session.lastActivityAt = Date.now();
      return sendJson(res, 200, { ok: true });
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.status, { ok: false, error: error.code, message: error.message });
      }
      return sendJson(res, 500, { ok: false, error: 'NOVNC_INTERNAL_ERROR', message: '远程浏览器输入失败' });
    }
  }
  if (match && req.method === 'GET') {
    const session = getSession(match[1]);
    if (!session) return sendJson(res, 404, { ok: false, error: 'NOVNC_SESSION_NOT_FOUND', message: '远程浏览器会话不存在或已关闭' });
    return sendJson(res, 200, { ok: true, session: publicSession(session) });
  }
  if (match && req.method === 'DELETE') {
    const session = sessionsById.get(match[1]);
    if (session) await serialize(() => closeSession(session));
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
}

function proxyWebSocket(req, clientSocket, head, session) {
  const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
  const wsVersion = String(req.headers['sec-websocket-version'] || '13').trim();
  if (!wsKey) return rejectUpgrade(clientSocket, 400, 'Bad Request');

  const headers = {
    Host: `127.0.0.1:${PORT}`,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': wsKey,
    'Sec-WebSocket-Version': wsVersion
  };
  if (req.headers['sec-websocket-protocol']) headers['Sec-WebSocket-Protocol'] = String(req.headers['sec-websocket-protocol']);
  if (req.headers['sec-websocket-extensions']) headers['Sec-WebSocket-Extensions'] = String(req.headers['sec-websocket-extensions']);

  let settled = false;
  const upstreamReq = http.request({
    hostname: '127.0.0.1',
    port: session.wsPort,
    path: '/',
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
    if (upstreamRes.headers['sec-websocket-protocol']) lines.push(`Sec-WebSocket-Protocol: ${upstreamRes.headers['sec-websocket-protocol']}`);
    if (upstreamRes.headers['sec-websocket-extensions']) lines.push(`Sec-WebSocket-Extensions: ${upstreamRes.headers['sec-websocket-extensions']}`);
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
    const destroyBoth = () => {
      try { clientSocket.destroy(); } catch { /* ignore */ }
      try { upstreamSocket.destroy(); } catch { /* ignore */ }
    };
    clientSocket.on('error', destroyBoth);
    upstreamSocket.on('error', destroyBoth);
    clientSocket.on('close', () => { try { upstreamSocket.destroy(); } catch { /* ignore */ } });
    upstreamSocket.on('close', () => { try { clientSocket.destroy(); } catch { /* ignore */ } });
    clientSocket.pipe(upstreamSocket);
    upstreamSocket.pipe(clientSocket);
  });
  upstreamReq.once('response', (upstreamRes) => {
    if (settled) return;
    settled = true;
    upstreamRes.resume();
    rejectUpgrade(clientSocket, 502, 'Bad Gateway');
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

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((error) => {
    console.error('[novnc] HTTP error:', error?.message || error);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'NOVNC_INTERNAL_ERROR' });
    else res.destroy();
  });
});

server.on('upgrade', (req, clientSocket, head) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return rejectUpgrade(clientSocket, 400, 'Bad Request');
  }
  if (!url.pathname.startsWith('/ws/')) return;
  if (!isAuthorized(req)) return rejectUpgrade(clientSocket, 401, 'Unauthorized');
  const match = /^\/ws\/([A-Za-z0-9_-]{16,64})$/.exec(url.pathname);
  if (!match) return rejectUpgrade(clientSocket, 404, 'Not Found');
  const session = getSession(match[1]);
  if (!session) return rejectUpgrade(clientSocket, 404, 'Not Found');
  proxyWebSocket(req, clientSocket, head, session);
});

async function cleanupExpired() {
  await serialize(async () => {
    const now = Date.now();
    const expired = [...sessionsById.values()].filter((session) => {
      if (session.closing) return false;
      return now - session.lastActivityAt > IDLE_MS || now - session.createdAtMs > MAX_LIFETIME_MS;
    });
    for (const session of expired) {
      console.log(`[novnc] 清理过期会话 ${session.id.slice(0, 8)}`);
      await closeSession(session);
    }
  }).catch((error) => console.error('[novnc] cleanup error:', error?.message || error));
}

await fsp.mkdir(path.join(STATE_ROOT, 'sessions'), { recursive: true, mode: 0o711 });
await fsp.mkdir(PROFILE_ROOT, { recursive: true, mode: 0o711 });

server.listen(PORT, HOST, () => {
  console.log(`[novnc] 隔离浏览器控制器已启动: http://${HOST}:${PORT}`);
  console.log(`[novnc] 单会话 ${VIEWPORT.width}x${VIEWPORT.height}，总并发上限 ${MAX_SESSIONS}`);
});

const cleanupTimer = setInterval(cleanupExpired, 30_000);
cleanupTimer.unref?.();

async function shutdown(signal) {
  console.log(`[novnc] 收到 ${signal}，正在关闭全部浏览器会话`);
  clearInterval(cleanupTimer);
  server.close();
  await serialize(async () => {
    await Promise.all([...sessionsById.values()].map((session) => closeSession(session)));
  }).catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });
