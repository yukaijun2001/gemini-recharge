import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ALLOWED_ROOT_FILES = new Set(['package.json', 'README.md']);
const MAX_FILES = 500;
const MAX_TOTAL_BYTES = 15 * 1024 * 1024;

function normalizeRelPath(raw) {
  const s = String(raw || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || s.includes('\0') || s.includes('..')) return null;
  const segments = s.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  if (ALLOWED_ROOT_FILES.has(s)) return s;
  if (s.startsWith('src/') || s.startsWith('public/')) return s;
  return null;
}

function pruneOldBackups(backupsRoot, keep = 3) {
  try {
    if (!fs.existsSync(backupsRoot)) return;
    const dirs = fs.readdirSync(backupsRoot)
      .map((name) => ({ name, full: path.join(backupsRoot, name), mtime: fs.statSync(path.join(backupsRoot, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of dirs.slice(keep)) {
      fs.rmSync(old.full, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}

function readDepsJson(pkgPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return JSON.stringify(pkg?.dependencies || {});
  } catch {
    return '{}';
  }
}

export function applyUpdateBundle({ appRoot, dataDir, bundle, currentVersion = '1.0.0' }) {
  const resolvedRoot = path.resolve(appRoot);
  if (!bundle || typeof bundle !== 'object' || !Array.isArray(bundle.files) || !bundle.files.length) {
    return { ok: false, status: 502, error: 'INVALID_UPDATE_BUNDLE', message: '上游返回的更新包为空或格式无效' };
  }
  if (bundle.files.length > MAX_FILES) {
    return { ok: false, status: 502, error: 'UPDATE_BUNDLE_TOO_MANY_FILES', message: '更新包文件数量超出安全限制' };
  }

  const targetVersion = String(bundle.version || '').replace(/^v/i, '').trim();
  if (!targetVersion) {
    return { ok: false, status: 502, error: 'INVALID_UPDATE_VERSION', message: '更新包缺少版本号' };
  }

  const decoded = [];
  let totalBytes = 0;
  const seenPaths = new Set();

  for (const item of bundle.files) {
    const rel = normalizeRelPath(item?.path);
    if (!rel) {
      return { ok: false, status: 400, error: 'FORBIDDEN_UPDATE_PATH', message: `更新包包含不允许写入的路径：${String(item?.path || '')}` };
    }
    if (seenPaths.has(rel)) {
      return { ok: false, status: 400, error: 'DUPLICATE_UPDATE_PATH', message: `更新包包含重复路径：${rel}` };
    }
    seenPaths.add(rel);

    const buf = Buffer.from(String(item?.contentBase64 || ''), 'base64');
    totalBytes += buf.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      return { ok: false, status: 413, error: 'UPDATE_BUNDLE_TOO_LARGE', message: '更新包体积超出安全上限' };
    }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    if (item?.sha256 && sha256 !== String(item.sha256).toLowerCase()) {
      return { ok: false, status: 502, error: 'FILE_CHECKSUM_MISMATCH', message: `文件校验失败：${rel}` };
    }
    const targetFull = path.resolve(resolvedRoot, rel);
    if (!targetFull.startsWith(`${resolvedRoot}${path.sep}`)) {
      return { ok: false, status: 400, error: 'PATH_TRAVERSAL_BLOCKED', message: `非法目标路径：${rel}` };
    }
    decoded.push({ rel, targetFull, buf, sha256 });
  }

  // 验证整体 bundleSha256
  if (bundle.bundleSha256) {
    const sorted = [...decoded].sort((a, b) => a.rel.localeCompare(b.rel));
    const h = crypto.createHash('sha256');
    for (const f of sorted) {
      h.update(`${f.rel}:${f.sha256}\n`);
    }
    const computed = h.digest('hex');
    if (computed !== String(bundle.bundleSha256).toLowerCase()) {
      return { ok: false, status: 502, error: 'BUNDLE_CHECKSUM_MISMATCH', message: '更新包整体 SHA-256 校验失败，已中止更新' };
    }
  }

  const prevDeps = readDepsJson(path.join(resolvedRoot, 'package.json'));

  // 备份即将覆盖的现有文件
  const backupsRoot = path.join(path.resolve(dataDir), 'update-backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupsRoot, `v${String(currentVersion).replace(/[^0-9A-Za-z._-]/g, '')}-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  for (const { rel, targetFull } of decoded) {
    if (fs.existsSync(targetFull)) {
      const bakDest = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(bakDest), { recursive: true });
      fs.copyFileSync(targetFull, bakDest);
    }
  }

  // 原子写入所有更新文件（不会触碰 data/、.env、default-config.json、node_modules）
  for (const { targetFull, buf } of decoded) {
    fs.mkdirSync(path.dirname(targetFull), { recursive: true });
    const tmp = `${targetFull}.upd.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, targetFull);
  }

  // 如 package.json 的 dependencies 有变动，自动执行 npm install --omit=dev
  const nextDeps = readDepsJson(path.join(resolvedRoot, 'package.json'));
  let depsInstalled = false;
  if (prevDeps !== nextDeps) {
    try {
      execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: resolvedRoot,
        stdio: 'ignore',
        timeout: 90_000
      });
      depsInstalled = true;
    } catch (err) {
      console.warn('[UPDATER] npm install failed:', err?.message || err);
    }
  }

  pruneOldBackups(backupsRoot, 3);

  const record = {
    fromVersion: currentVersion,
    toVersion: targetVersion,
    fileCount: decoded.length,
    depsInstalled,
    updatedAt: new Date().toISOString()
  };
  try {
    fs.writeFileSync(path.join(path.resolve(dataDir), 'last-update.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
  } catch { /* ignore */ }

  return { ok: true, ...record };
}
