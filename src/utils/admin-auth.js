import crypto from 'node:crypto';

export const COOKIE_NAME = 'cdk_admin_sid';

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

export function setAdminCookie(res, token, req, maxAgeSec = 12 * 60 * 60) {
  const isHttps = String(req.get('x-forwarded-proto') || req.protocol || '') === 'https';
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(3600, Number(maxAgeSec) || 12 * 60 * 60)}`
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearAdminCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function getSessionFromRequest(req, db) {
  const cookieHeader = typeof req?.get === 'function'
    ? req.get('cookie')
    : (req?.headers?.cookie || '');
  const cookies = parseCookies(cookieHeader);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const user = typeof db.verifySession === 'function'
    ? db.verifySession(token)
    : db.verifyAdminSession(token);
  if (!user) return null;
  const sessionId = crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
  return {
    user,
    admin: user.role === 'admin' ? user : null,
    token,
    sessionId
  };
}

export function getAdminSessionFromRequest(req, db) {
  const session = getSessionFromRequest(req, db);
  if (!session || session.user?.role !== 'admin') return null;
  return session;
}

export function createRequireAuth(db) {
  return function requireAuth(req, res, next) {
    const session = getSessionFromRequest(req, db);
    if (!session) {
      return res.status(401).json({
        ok: false,
        error: 'ADMIN_AUTH_REQUIRED',
        message: '请先登录后再继续使用'
      });
    }
    req.user = session.user;
    req.authToken = session.token;
    req.sessionId = session.sessionId;
    req.admin = session.admin;
    req.adminToken = session.admin ? session.token : null;
    return next();
  };
}

export function createRequireAdmin(db) {
  return function requireAdmin(req, res, next) {
    const session = getSessionFromRequest(req, db);
    if (!session) {
      return res.status(401).json({
        ok: false,
        error: 'ADMIN_AUTH_REQUIRED',
        message: '请先登录后再继续使用'
      });
    }
    if (session.user?.role !== 'admin') {
      return res.status(403).json({
        ok: false,
        error: 'ADMIN_ROLE_REQUIRED',
        message: '仅超级管理员可访问后台管理功能'
      });
    }
    req.user = session.user;
    req.authToken = session.token;
    req.sessionId = session.sessionId;
    req.admin = session.admin;
    req.adminToken = session.token;
    return next();
  };
}
