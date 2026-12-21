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

export function getAdminSessionFromRequest(req, db) {
  const cookieHeader = typeof req?.get === 'function'
    ? req.get('cookie')
    : (req?.headers?.cookie || '');
  const cookies = parseCookies(cookieHeader);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const admin = db.verifyAdminSession(token);
  if (!admin) return null;
  return { admin, token };
}

export function createRequireAdmin(db) {
  return function requireAdmin(req, res, next) {
    const session = getAdminSessionFromRequest(req, db);
    if (!session) {
      return res.status(401).json({
        ok: false,
        error: 'ADMIN_AUTH_REQUIRED',
        message: '请先登录后再继续使用'
      });
    }
    req.admin = session.admin;
    req.adminToken = session.token;
    return next();
  };
}
