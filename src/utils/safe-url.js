/**
 * 出站上游地址校验。
 * 只允许受控 HTTPS 源；拒绝内网、回环、链路本地、元数据地址和重定向。
 * 是否放行本地回环（http://127.0.0.1 / http://[::1]）与域名白名单均由后台前端环境配置传入。
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FALLBACK_UPSTREAM_URL = '';
const FALLBACK_GPT_UPSTREAM_URL = '';
const MAX_URL_LENGTH = 300;
const MAX_RESPONSE_BYTES = 256 * 1024;

const BLOCKED_MESSAGE = '上游地址未通过安全校验（仅允许受控 HTTPS 上游，禁止内网、回环和未授权域名）';
const INVALID_MESSAGE = '上游地址格式无效';
const DEFAULT_CODES = {
  blocked: 'UPSTREAM_URL_BLOCKED',
  invalid: 'UPSTREAM_URL_INVALID',
  redirect: 'UPSTREAM_REDIRECT_BLOCKED',
  unreachable: 'UPSTREAM_UNREACHABLE',
  tooLarge: 'UPSTREAM_RESPONSE_TOO_LARGE',
  blockedMessage: BLOCKED_MESSAGE,
  invalidMessage: INVALID_MESSAGE,
  redirectMessage: '上游返回了重定向，已拒绝跟随',
  unreachableMessage: '无法连接上游',
  timeoutMessage: '无法连接上游（超时）',
  tooLargeMessage: '上游响应超出大小限制'
};

const HOSTNAME_DENY = new Set([
  'localhost',
  'localhost.localdomain',
  'host.docker.internal',
  'gateway.docker.internal',
  'kubernetes',
  'kubernetes.default',
  'kubernetes.default.svc',
  'metadata',
  'metadata.google.internal',
  'metadata.internal'
]);

const V4_CIDRS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
];

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value * 256) + n;
  }
  return value >>> 0;
}

function inCidr(ipInt, base, bits) {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function expandIPv6(ip) {
  const lower = String(ip || '').toLowerCase();
  if (!lower || lower.includes('.')) return null;
  const halves = lower.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1) {
    if (left.length !== 8) return null;
    return left.map((h) => h.padStart(4, '0')).join(':');
  }
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  if (full.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) return null;
  return full.map((h) => h.padStart(4, '0')).join(':');
}

function mappedIpv4(ip) {
  const lower = String(ip || '').toLowerCase();
  const dotted = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];
  const expanded = expandIPv6(lower.startsWith('::ffff:') ? lower : '');
  if (!expanded) return null;
  if (!expanded.startsWith('0000:0000:0000:0000:0000:ffff:')) return null;
  const tail = expanded.split(':').slice(6);
  const hi = parseInt(tail[0], 16);
  const lo = parseInt(tail[1], 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function loopbackAllowed(settings = null) {
  if (settings && typeof settings === 'object') return Boolean(settings.allowLoopbackUpstream);
  return false;
}

export function isBlockedAddress(address, { allowLoopback = false } = {}) {
  const ip = String(address || '').replace(/^\[|\]$/g, '').split('%')[0];
  const v4 = net.isIP(ip) === 4 ? ip : mappedIpv4(ip);
  if (v4) {
    if (allowLoopback && v4 === '127.0.0.1') return false;
    const value = ipv4ToInt(v4);
    if (value === null) return true;
    return V4_CIDRS.some(([base, bits]) => inCidr(value, base, bits));
  }
  if (net.isIP(ip) !== 6) return true;
  const expanded = expandIPv6(ip);
  if (!expanded) return true;
  if (allowLoopback && expanded === '0000:0000:0000:0000:0000:0000:0000:0001') return false;
  if (expanded === '0000:0000:0000:0000:0000:0000:0000:0000') return true;
  if (expanded === '0000:0000:0000:0000:0000:0000:0000:0001') return true;
  const first = parseInt(expanded.slice(0, 4), 16);
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (expanded.startsWith('2001:0db8:')) return true;
  return false;
}

function hostnameDenied(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host || HOSTNAME_DENY.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localdomain')) return true;
  if (host.endsWith('.docker.internal') || host.endsWith('.cluster.local') || host.endsWith('.svc')) return true;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  return false;
}

export function parseOriginAllowlist(raw, { strict = false, label = '域名白名单' } = {}) {
  const items = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[\r\n,，;；]+/);
  const out = [];
  for (const part of items) {
    const item = String(part || '').trim();
    if (!item) continue;
    const candidate = item.includes('://') ? item : `https://${item}`;
    let url;
    try {
      url = new URL(candidate);
    } catch {
      if (strict) {
        const err = new Error(`${label}中包含无效地址：${item}`);
        err.code = 'ALLOWLIST_INVALID';
        err.status = 400;
        throw err;
      }
      continue;
    }
    const hostname = url.hostname.replace(/\.$/, '').toLowerCase();
    const valid = url.protocol === 'https:'
      && !url.username
      && !url.password
      && url.pathname === '/'
      && !url.search
      && !url.hash
      && Boolean(hostname)
      && !hostnameDenied(hostname)
      && !(net.isIP(hostname) && isBlockedAddress(hostname, { allowLoopback: false }));
    if (!valid) {
      if (strict) {
        const err = new Error(`${label}仅支持公网 HTTPS 域名或源（无效项：${item}）`);
        err.code = 'ALLOWLIST_INVALID';
        err.status = 400;
        throw err;
      }
      continue;
    }
    if (!out.includes(url.origin)) out.push(url.origin);
    if (out.length >= 30) break;
  }
  return out;
}

function loadPackagedUpstream() {
  try {
    const file = path.join(APP_ROOT, 'default-config.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed.upstreamUrl === 'string') return parsed.upstreamUrl.trim();
  } catch { /* ignore */ }
  return '';
}

export function allowedUpstreamOrigins(allowlist = []) {
  const origins = new Set();
  for (const origin of parseOriginAllowlist([loadPackagedUpstream() || FALLBACK_UPSTREAM_URL])) {
    origins.add(origin);
  }
  for (const origin of parseOriginAllowlist(allowlist)) {
    origins.add(origin);
  }
  return origins;
}

function loadPackagedGptUpstream() {
  try {
    const file = path.join(APP_ROOT, 'default-config.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed.gptUpstreamUrl === 'string') return parsed.gptUpstreamUrl.trim();
  } catch { /* ignore */ }
  return '';
}

export function allowedGptUpstreamOrigins(allowlist = []) {
  const origins = new Set();
  for (const origin of parseOriginAllowlist([loadPackagedGptUpstream() || FALLBACK_GPT_UPSTREAM_URL])) {
    origins.add(origin);
  }
  for (const origin of parseOriginAllowlist(allowlist)) {
    origins.add(origin);
  }
  return origins;
}

export function inspectGptUpstreamUrl(raw, { allowLoopback = false, allowedOrigins = null, allowlist = null } = {}) {
  return inspectUpstreamUrl(raw, {
    allowLoopback,
    allowedOrigins: allowedOrigins || allowedGptUpstreamOrigins(allowlist || [])
  });
}

function isLoopbackLiteral(hostname, allowLoopback) {
  if (!allowLoopback) return false;
  const host = String(hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === '::1';
}

export function inspectUpstreamUrl(raw, { allowLoopback = false, allowedOrigins = null, allowlist = null, codes = null } = {}) {
  const rule = { ...DEFAULT_CODES, ...(codes || {}) };
  const input = String(raw ?? '').trim();
  if (!input || input.length > MAX_URL_LENGTH || /[\u0000-\u0020\\@]/.test(input)) {
    return { ok: false, error: rule.invalid, message: rule.invalidMessage };
  }
  let url;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, error: rule.invalid, message: rule.invalidMessage };
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    return { ok: false, error: rule.blocked, message: rule.blockedMessage };
  }
  const hostname = url.hostname.replace(/\.$/, '').toLowerCase();
  if (!hostname || hostnameDenied(hostname)) {
    return { ok: false, error: rule.blocked, message: rule.blockedMessage };
  }
  const loopback = isLoopbackLiteral(hostname, allowLoopback);
  if (url.protocol === 'http:') {
    if (!loopback) return { ok: false, error: rule.blocked, message: rule.blockedMessage };
  } else if (url.protocol !== 'https:') {
    return { ok: false, error: rule.blocked, message: rule.blockedMessage };
  }
  if (net.isIP(hostname) && isBlockedAddress(hostname, { allowLoopback })) {
    return { ok: false, error: rule.blocked, message: rule.blockedMessage };
  }
  const origin = url.origin;
  const origins = allowedOrigins || allowedUpstreamOrigins(allowlist || []);
  // With no packaged/explicit allowlist, the admin UI may configure any
  // externally reachable HTTPS origin. DNS resolution below still rejects
  // private, loopback, link-local and metadata addresses.
  if (!loopback && origins.size > 0 && !origins.has(origin)) {
    return { ok: false, error: rule.blocked, message: rule.blockedMessage };
  }
  return { ok: true, origin, hostname };
}

function createSafeLookup({ allowLoopback }) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    dns.lookup(hostname, { all: true, verbatim: true }, (err, records) => {
      if (err) {
        callback(err);
        return;
      }
      if (!records?.length) {
        const blocked = new Error('UPSTREAM_ADDRESS_BLOCKED');
        blocked.code = 'UPSTREAM_ADDRESS_BLOCKED';
        callback(blocked);
        return;
      }
      for (const rec of records) {
        if (isBlockedAddress(rec.address, { allowLoopback })) {
          const blocked = new Error('UPSTREAM_ADDRESS_BLOCKED');
          blocked.code = 'UPSTREAM_ADDRESS_BLOCKED';
          callback(blocked);
          return;
        }
      }
      let chosen = records;
      if (options.family === 4 || options.family === 6) {
        chosen = records.filter((rec) => rec.family === options.family);
        if (!chosen.length) {
          const blocked = new Error('UPSTREAM_ADDRESS_BLOCKED');
          blocked.code = 'UPSTREAM_ADDRESS_BLOCKED';
          callback(blocked);
          return;
        }
      }
      if (options.all) {
        callback(null, chosen.map((rec) => ({ address: rec.address, family: rec.family })));
        return;
      }
      callback(null, chosen[0].address, chosen[0].family);
    });
  };
}

function failResult(error, message) {
  return { ok: false, status: 0, error, message, detail: message };
}

export function safeUpstreamRequest(origin, requestPath, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 10000,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  allowLoopback = false,
  allowedOrigins = null,
  allowlist = null,
  codes = null
} = {}) {
  const rule = { ...DEFAULT_CODES, ...(codes || {}) };
  const checked = inspectUpstreamUrl(origin, { allowLoopback, allowedOrigins, allowlist, codes: rule });
  if (!checked.ok) return Promise.resolve(failResult(checked.error, checked.message));
  let url;
  try {
    if (
      !requestPath.startsWith('/')
      || requestPath.startsWith('//')
      || requestPath.includes('\\')
      || requestPath.includes('://')
      || requestPath.includes('..')
    ) {
      return Promise.resolve(failResult(rule.blocked, rule.blockedMessage));
    }
    url = new URL(requestPath, checked.origin);
  } catch {
    return Promise.resolve(failResult(rule.invalid, rule.invalidMessage));
  }
  if (url.origin !== checked.origin || url.pathname.includes('..')) {
    return Promise.resolve(failResult(rule.blocked, rule.blockedMessage));
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      lookup: createSafeLookup({ allowLoopback }),
      servername: net.isIP(url.hostname) ? undefined : url.hostname,
      timeout: timeoutMs
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.resume();
        finish({
          ok: false,
          status,
          error: rule.redirect,
          message: rule.redirectMessage,
          detail: rule.redirectMessage
        });
        return;
      }
      const chunks = [];
      let received = 0;
      let tooLarge = false;
      const limitBytes = Math.max(MAX_RESPONSE_BYTES, Number(maxResponseBytes) || MAX_RESPONSE_BYTES);
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > limitBytes) {
          tooLarge = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (tooLarge) {
          finish(failResult(rule.tooLarge, rule.tooLargeMessage));
          return;
        }
        finish({
          ok: status >= 200 && status < 300,
          status,
          text: Buffer.concat(chunks).toString('utf8')
        });
      });
      res.on('error', () => {
        if (tooLarge) {
          finish(failResult(rule.tooLarge, rule.tooLargeMessage));
          return;
        }
        finish(failResult(rule.unreachable, rule.unreachableMessage));
      });
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => {
      if (err?.code === 'UPSTREAM_ADDRESS_BLOCKED') {
        finish(failResult(rule.blocked, rule.blockedMessage));
        return;
      }
      const timedOut = err?.code === 'ETIMEDOUT' || err?.name === 'TimeoutError';
      finish(failResult(rule.unreachable, timedOut ? rule.timeoutMessage : rule.unreachableMessage));
    });
    if (body != null) req.write(body);
    req.end();
  });
}
