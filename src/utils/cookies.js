const LOGIN_COOKIES = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID']);
const COMPANION_AUTH_COOKIES = new Set([
  'HSID', 'SSID', 'APISID', 'SAPISID',
  '__Secure-1PAPISID', '__Secure-3PAPISID',
  '__Secure-1PSIDTS', '__Secure-3PSIDTS',
  '__Secure-1PSIDCC', '__Secure-3PSIDCC',
  'SIDCC'
]);
const ALLOWED_SAMESITE = new Set(['Strict', 'Lax', 'None']);
const MIN_LOGIN_COOKIE_LEN = 24;
const MAX_COOKIE_COUNT = 250;
const COOKIE_NAME_RE = /^[A-Za-z0-9_.-]{1,80}$/;

function isPlausibleLoginCookieValue(val) {
  const s = String(val || '').trim();
  if (s.length < MIN_LOGIN_COOKIE_LEN || s.length > 4096) return false;
  if (/[\r\n\s]/.test(s)) return false;
  // 拒绝明显重复/占位符假值（如 aaaaaaaa... / 1234567890... / test...）
  if (/^(.)\1{10,}$/.test(s)) return false;
  if (/^(test|fake|dummy|invalid|example|placeholder|123456)/i.test(s)) return false;
  // 真实 Google SID / __Secure-*PSID 至少包含多种字符集
  const classes = [/[a-z]/.test(s), /[A-Z]/.test(s), /[0-9]/.test(s), /[._-]/.test(s)].filter(Boolean).length;
  return classes >= 2;
}

function normalizeOneCookie(c) {
  const name = String(c?.name || '').trim();
  const value = typeof c?.value === 'string' ? c.value.trim() : String(c?.value ?? '').trim();
  if (!name || !COOKIE_NAME_RE.test(name) || !value || /[\r\n]/.test(value)) return null;
  let domain = String(c?.domain || '.google.com').trim();
  const host = domain.replace(/^\./, '').toLowerCase();
  if (!(host === 'google.com' || host.endsWith('.google.com'))) return null;
  if (!domain.startsWith('.') && host === 'google.com') domain = '.google.com';
  const cookiePath = String(c?.path || '/').startsWith('/') ? String(c?.path || '/') : '/';
  const rawExp = Number(c?.expires ?? c?.expirationDate);
  const isSession = !Number.isFinite(rawExp) || rawExp <= 0;
  const rawSame = String(c?.sameSite || 'Lax');
  const mappedSame = rawSame.toLowerCase() === 'no_restriction' ? 'None'
    : rawSame.toLowerCase() === 'strict' ? 'Strict'
    : rawSame.toLowerCase() === 'none' ? 'None'
    : 'Lax';
  return {
    name,
    value,
    domain,
    path: cookiePath,
    expires: isSession ? -1 : Math.floor(rawExp),
    httpOnly: Boolean(c?.httpOnly),
    secure: c?.secure !== false,
    sameSite: ALLOWED_SAMESITE.has(mappedSame) ? mappedSame : 'Lax'
  };
}

/**
 * 解析手动粘贴的 Cookie（支持 JSON 数组 / google-cookie-export/v1 对象 / 原始 Cookie 字符串）
 */
export function parseManualCookies(rawInput) {
  let cookies = [];
  let detectedEmail = null;
  let userAgent = null;

  if (Array.isArray(rawInput)) {
    cookies = rawInput.map(normalizeOneCookie).filter(Boolean);
  } else if (rawInput && typeof rawInput === 'object') {
    if (Array.isArray(rawInput.cookies)) {
      cookies = rawInput.cookies.map(normalizeOneCookie).filter(Boolean);
    }
    if (rawInput.email) detectedEmail = String(rawInput.email).trim().toLowerCase();
    if (rawInput.userAgent) userAgent = String(rawInput.userAgent);
  } else {
    const text = String(rawInput || '').trim();
    if (!text) return { ok: false, error: 'COOKIES_EMPTY', message: '请粘贴 Google Cookie 内容' };
    if (text.startsWith('[') || text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        return parseManualCookies(parsed);
      } catch {
        return { ok: false, error: 'COOKIES_JSON_INVALID', message: 'Cookie JSON 格式解析失败，请检查完整性' };
      }
    }
    // 原始 Header 格式: SID=...; HSID=...; SSID=...
    const stripped = text.replace(/^cookie\s*:\s*/i, '');
    for (const part of stripped.split(/;\s*/)) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (!name || !COOKIE_NAME_RE.test(name) || !value || /[\r\n]/.test(value)) continue;
      cookies.push({
        name,
        value,
        domain: '.google.com',
        path: '/',
        expires: -1,
        httpOnly: name.includes('SID'),
        secure: true,
        sameSite: 'Lax'
      });
    }
  }

  // 按 name|domain|path 去重
  const dedup = new Map();
  for (const c of cookies) {
    dedup.set(`${c.name}|${c.domain}|${c.path}`, c);
  }
  const finalList = [...dedup.values()].slice(0, MAX_COOKIE_COUNT);
  if (!finalList.length) {
    return { ok: false, error: 'NO_VALID_GOOGLE_COOKIE', message: '未识别到有效的 google.com Cookie' };
  }
  const validLoginCookies = finalList.filter((c) => LOGIN_COOKIES.has(c.name) && isPlausibleLoginCookieValue(c.value));
  if (!validLoginCookies.length) {
    return {
      ok: false,
      error: 'INVALID_LOGIN_COOKIE',
      message: '缺少有效的 Google 登录态 Cookie（需包含真实 SID / __Secure-1PSID / __Secure-3PSID，拒绝过短或伪造值）'
    };
  }
  const hasCompanion = finalList.some((c) => COMPANION_AUTH_COOKIES.has(c.name) && String(c.value || '').length >= 12);
  if (!hasCompanion) {
    return {
      ok: false,
      error: 'INCOMPLETE_LOGIN_COOKIE',
      message: 'Google 登录态 Cookie 不完整（缺少 HSID / SSID / SAPISID / PSIDTS 等配套字段），请重新从浏览器完整导出或使用插件推送'
    };
  }
  return { ok: true, cookies: finalList, email: detectedEmail, userAgent };
}
