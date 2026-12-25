import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FALLBACK_UPSTREAM_URL = 'https://gemini.vpss.eu.cc';
const FALLBACK_GPT_UPSTREAM_URL = 'https://kcgpt.vpss.eu.cc';
const BLOCKED_UPSTREAM_EXT_API_RE = /\/api\/user\/extension\/(?:store-)?download\/?$/i;
export const LOCAL_EXTENSION_DOWNLOAD_PATH = '/api/public/extension/download';
const LOCAL_EXTENSION_FILENAME = 'extension.zip';
const MAX_LOCAL_EXTENSION_BYTES = 25 * 1024 * 1024;

function loadPackagedDefaults() {
  const file = path.join(APP_ROOT, 'default-config.json');
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch { /* ignore */ }
  return {};
}

export function resolveDefaultUpstreamUrl() {
  const packaged = loadPackagedDefaults();
  const raw = String(packaged.upstreamUrl || FALLBACK_UPSTREAM_URL).trim();
  return raw.replace(/\/+$/, '') || FALLBACK_UPSTREAM_URL;
}

export function resolveDefaultGptUpstreamUrl() {
  const packaged = loadPackagedDefaults();
  const raw = String(packaged.gptUpstreamUrl || FALLBACK_GPT_UPSTREAM_URL).trim();
  return raw.replace(/\/+$/, '') || FALLBACK_GPT_UPSTREAM_URL;
}

export function resolveDefaultExtensionDownloadUrl(upstreamUrl = '') {
  const base = String(upstreamUrl || resolveDefaultUpstreamUrl()).trim().replace(/\/+$/, '');
  return base ? `${base}/app` : '';
}

export function normalizeExtensionDownloadUrl(rawUrl, upstreamUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return resolveDefaultExtensionDownloadUrl(upstreamUrl);
  if (BLOCKED_UPSTREAM_EXT_API_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.origin}/app`;
    } catch {
      return resolveDefaultExtensionDownloadUrl(upstreamUrl);
    }
  }
  return trimmed;
}

function sanitizeExtensionFilename(rawName) {
  const base = path.basename(String(rawName || '').trim()).replace(/[\r\n\0"\\\/]+/g, '');
  const safe = base.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, '_').replace(/^\.+/, '');
  if (!safe) return 'kc-gpay-hh-extension.zip';
  const ensured = safe.toLowerCase().endsWith('.zip') ? safe : `${safe}.zip`;
  return ensured.slice(0, 80);
}

function isValidZipBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return false;
  // PK\x03\x04 (local header) / PK\x05\x06 (empty archive) / PK\x07\x08 (spanned)
  return buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
}
import {
  resolveMasterKey,
  encryptSecret,
  decryptSecret,
  hashPassword,
  verifyPassword,
  sha256Hex,
  randomToken,
  randomId
} from '../utils/crypto.js';
import {
  DEFAULT_COUNTRIES,
  generateCardholderName,
  normalizeTaxFreeBillingAddress
} from '../utils/address.js';
import { validateCardInput, maskCardSummary } from '../utils/card.js';
import {
  generateTotpSecret,
  verifyTotpToken,
  buildOtpAuthUri,
  generateBackupCodes
} from '../utils/totp.js';
import { generateQrSvg } from '../utils/qrcode.js';
import {
  inspectUpstreamUrl,
  inspectGptUpstreamUrl,
  parseOriginAllowlist
} from '../utils/safe-url.js';
import { inspectTelegramApiBase, normalizeBotToken } from '../services/telegram.js';

const DEFAULT_PLANS = [
  {
    id: 'plan_gemini_plus',
    name: 'Google AI Plus',
    upstreamPlanId: 'GEMINI_PLUS',
    badge: '入门',
    storage: '400 GB 云存储',
    displayPrice: '月付订阅',
    description: 'Google AI Plus 会员权益 + 400 GB Google One 云存储空间',
    defaultCountry: 'HK',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 5
  },
  {
    id: 'plan_gemini_plus_annual',
    name: 'Google AI Plus 年付',
    upstreamPlanId: 'GEMINI_PLUS_ANNUAL',
    badge: '年付',
    storage: '400 GB 云存储',
    displayPrice: '年付订阅',
    description: 'Google AI Plus 年付会员（12 个月）+ 400 GB Google One 空间',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 8
  },
  {
    id: 'plan_gemini_pro',
    name: 'Google AI Pro',
    upstreamPlanId: 'GEMINI_PRO',
    badge: '热门',
    storage: '5 TB 云存储',
    displayPrice: '月付订阅',
    description: 'Gemini 2.5 Pro 满血模型 + Deep Research + Veo 视频生成 + 5 TB Google One 空间',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 10
  },
  {
    id: 'plan_gemini_pro_annual',
    name: 'Google AI Pro 年付',
    upstreamPlanId: 'GEMINI_PRO_ANNUAL',
    badge: '年付',
    storage: '5 TB 云存储',
    displayPrice: '年付订阅',
    description: 'Google AI Pro 年付会员（12 个月）+ Deep Research + 5 TB Google One 空间',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 15
  },
  {
    id: 'plan_gemini_ultra_5x',
    name: 'Google AI Ultra 5X',
    upstreamPlanId: 'GEMINI_ULTRA_5X',
    badge: '旗舰',
    storage: '20 TB 云存储',
    displayPrice: '月付订阅',
    description: '更高额度 Gemini Ultra 旗舰权益 + 20 TB 超大云端空间 + 优先算力通道（仅月付）',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 20
  },
  {
    id: 'plan_gemini_ultra_20x',
    serviceType: 'gemini',
    orderMode: 'new',
    cardBindMode: 'pool_card',
    name: 'Google AI Ultra 20X',
    upstreamPlanId: 'GEMINI_ULTRA_20X',
    badge: '尊享',
    storage: '30 TB 云存储',
    displayPrice: '月付订阅',
    description: '顶配 20X 算力配额 + 30 TB 空间 + 全系 Google AI 实验室前沿功能（仅月付）',
    defaultCountry: 'US',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 30
  },
  {
    id: 'plan_gemini_plus_upgrade_annual',
    serviceType: 'gemini',
    orderMode: 'upgrade_annual',
    cardBindMode: 'auto',
    name: 'Google AI Plus 升级年付',
    upstreamPlanId: 'GEMINI_PLUS_ANNUAL',
    badge: '升级年付',
    storage: '400 GB 云存储',
    displayPrice: '同套餐升年付',
    description: '适用于已有 Google AI Plus 月付账号升级年付；支持账号已有卡复用或未绑卡自动绑卡，并自动记录账号绑定卡尾号',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 35
  },
  {
    id: 'plan_gemini_pro_upgrade_annual',
    serviceType: 'gemini',
    orderMode: 'upgrade_annual',
    cardBindMode: 'auto',
    name: 'Google AI Pro 升级年付',
    upstreamPlanId: 'GEMINI_PRO_ANNUAL',
    badge: '升级年付',
    storage: '5 TB 云存储',
    displayPrice: '同套餐升年付',
    description: '适用于已有 Google AI Pro 月付账号升级年付；支持账号已有卡复用或未绑卡自动绑卡，并自动记录账号绑定卡尾号',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 40
  },
  {
    id: 'plan_gemini_ultra_5x_upgrade',
    serviceType: 'gemini',
    orderMode: 'upgrade_ultra',
    cardBindMode: 'auto',
    name: 'Google AI Ultra 5X 升级',
    upstreamPlanId: 'GEMINI_ULTRA_5X',
    badge: '升级旗舰',
    storage: '20 TB 云存储',
    displayPrice: '升级月付',
    description: '适用于已有账号升级至 Google AI Ultra 5X；支持账号已有卡复用或未绑卡自动绑卡，并自动记录账号绑定卡尾号',
    defaultCountry: 'JP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 45
  },
  {
    id: 'plan_gemini_ultra_20x_upgrade',
    serviceType: 'gemini',
    orderMode: 'upgrade_ultra',
    cardBindMode: 'auto',
    name: 'Google AI Ultra 20X 升级',
    upstreamPlanId: 'GEMINI_ULTRA_20X',
    badge: '升级尊享',
    storage: '30 TB 云存储',
    displayPrice: '升级月付',
    description: '适用于已有账号升级至 Google AI Ultra 20X；支持账号已有卡复用或未绑卡自动绑卡，并自动记录账号绑定卡尾号',
    defaultCountry: 'US',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 50
  },
  {
    id: 'plan_gpt_plus',
    serviceType: 'gpt',
    orderMode: 'new',
    cardBindMode: 'pool_card',
    name: 'ChatGPT Plus',
    upstreamPlanId: 'plus',
    badge: 'GPT 热门',
    storage: 'ChatGPT Plus',
    displayPrice: '月付订阅',
    description: 'ChatGPT Plus 月付会员自动开通（粘贴 ChatGPT Session JSON，系统自动调度卡池完成订阅）',
    defaultCountry: 'PH',
    defaultCurrency: 'PHP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 60
  },
  {
    id: 'plan_gpt_pro5',
    serviceType: 'gpt',
    orderMode: 'new',
    cardBindMode: 'pool_card',
    name: 'ChatGPT Pro 5X',
    upstreamPlanId: 'pro5',
    badge: 'GPT 进阶',
    storage: 'ChatGPT Pro 5X',
    displayPrice: '月付订阅',
    description: 'ChatGPT Pro 5X 高配额会员自动开通（粘贴 ChatGPT Session JSON，系统自动调度卡池完成订阅）',
    defaultCountry: 'PH',
    defaultCurrency: 'PHP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 65
  },
  {
    id: 'plan_gpt_pro20',
    serviceType: 'gpt',
    orderMode: 'new',
    cardBindMode: 'pool_card',
    name: 'ChatGPT Pro 20X',
    upstreamPlanId: 'pro20',
    badge: 'GPT 旗舰',
    storage: 'ChatGPT Pro 20X',
    displayPrice: '月付订阅',
    description: 'ChatGPT Pro 20X 顶配会员自动开通（粘贴 ChatGPT Session JSON，系统自动调度卡池完成订阅）',
    defaultCountry: 'PH',
    defaultCurrency: 'PHP',
    allowUserCountry: true,
    cardGroupTag: '',
    enabled: true,
    sortOrder: 70
  }
];

function nowIso() {
  return new Date().toISOString();
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const DEFAULT_TRUST_PROXY = 'loopback, linklocal, uniquelocal';
const TRUST_PROXY_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

export function normalizeTrustProxySetting(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null) return DEFAULT_TRUST_PROXY;
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  const text = String(raw).trim();
  if (!text) return DEFAULT_TRUST_PROXY;
  if (text.length > 200 || /[\u0000-\u001f\u007f]/.test(text)) {
    if (strict) {
      const err = new Error('反向代理信任配置格式无效');
      err.code = 'TRUST_PROXY_INVALID';
      err.status = 400;
      throw err;
    }
    return DEFAULT_TRUST_PROXY;
  }
  const lower = text.toLowerCase();
  if (lower === 'true' || lower === 'false') return lower;
  if (/^\d+$/.test(text)) {
    const hops = Number(text);
    if (hops >= 0 && hops <= 10) return String(hops);
    if (strict) {
      const err = new Error('反向代理信任层数需在 0 到 10 之间');
      err.code = 'TRUST_PROXY_INVALID';
      err.status = 400;
      throw err;
    }
    return DEFAULT_TRUST_PROXY;
  }
  const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return DEFAULT_TRUST_PROXY;
  const normalized = [];
  for (const part of parts) {
    const pLower = part.toLowerCase();
    if (TRUST_PROXY_KEYWORDS.has(pLower)) {
      normalized.push(pLower);
      continue;
    }
    const [ipPart, maskPart] = part.split('/');
    const ipVer = net.isIP(ipPart);
    const maskValid = maskPart === undefined
      || (/^\d+$/.test(maskPart) && Number(maskPart) >= 0 && Number(maskPart) <= (ipVer === 6 ? 128 : 32));
    if (ipVer && maskValid) {
      normalized.push(maskPart === undefined ? ipPart : `${ipPart}/${maskPart}`);
      continue;
    }
    if (strict) {
      const err = new Error(`反向代理信任配置包含无效项：${part}（支持 false、true、0-10、loopback/linklocal/uniquelocal 或 IP/CIDR）`);
      err.code = 'TRUST_PROXY_INVALID';
      err.status = 400;
      throw err;
    }
    return DEFAULT_TRUST_PROXY;
  }
  return normalized.join(', ');
}

export function resolveExpressTrustProxy(raw) {
  const normalized = normalizeTrustProxySetting(raw, { strict: false });
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  if (/^\d+$/.test(normalized)) return Number(normalized);
  return normalized;
}

// 修复旧版本误伤：订阅页未找到套餐且未发生扣款时，不应把单次卡标记为已消费。
export function recoverUnchargedPlanFailureCards(state, ts = nowIso()) {
  let recovered = 0;
  const cardsById = new Map((Array.isArray(state?.cards) ? state.cards : []).map((c) => [c.id, c]));
  for (const order of Array.isArray(state?.orders) ? state.orders : []) {
    if (order?.status !== 'FAILED' || order?.cardDeclined || !order?.cardId) continue;
    const paidAmount = Number(order.paymentAmount ?? order.payment_amount);
    if (Number.isFinite(paidAmount) && paidAmount > 0) continue;
    const message = String(order.errorMessage || '');
    if (!message.startsWith('卡片已绑定但订阅未完成') || !message.includes('未找到目标订阅套餐')) continue;
    const card = cardsById.get(order.cardId);
    if (!card || card.status !== 'disabled' || Number(card.usedCount || 0) !== 1) continue;
    if (!String(card.lastError || '').startsWith('卡片已绑定但订阅未完成')) continue;
    const cardAt = new Date(card.updatedAt || '').getTime();
    const orderAt = new Date(order.finishedAt || order.updatedAt || '').getTime();
    if (!Number.isFinite(cardAt) || !Number.isFinite(orderAt) || Math.abs(cardAt - orderAt) > 10_000) continue;
    card.usedCount = 0;
    card.inUseCount = 0;
    card.status = 'active';
    card.lastError = '';
    card.updatedAt = ts;
    recovered += 1;
  }
  return recovered;
}

const TAX_FREE_BILLING_FIELDS = ['billingCountry', 'address1', 'address2', 'city', 'region', 'postal', 'phone'];

function applyTaxFreeBillingBinding(card, ts = nowIso()) {
  const bound = normalizeTaxFreeBillingAddress(card);
  let changed = false;
  for (const field of TAX_FREE_BILLING_FIELDS) {
    if (card[field] !== bound[field]) {
      card[field] = bound[field];
      changed = true;
    }
  }
  if (changed) card.updatedAt = ts;
  return changed;
}

function resolveAdminSessionTtlMs(rawHours) {
  const raw = Number(rawHours);
  const hours = Number.isFinite(raw) && raw > 0 ? Math.min(168, Math.max(1, raw)) : 12;
  return Math.round(hours * 60 * 60 * 1000);
}

function defaultState() {
  const ts = nowIso();
  const packaged = loadPackagedDefaults();
  const resolvedUpstream = resolveDefaultUpstreamUrl();
  const defaultExtDownload = normalizeExtensionDownloadUrl(packaged.extensionDownloadUrl, resolvedUpstream);
  return {
    version: 1,
    admin: null,
    users: [],
    adminSessions: [],
    pending2fa: [],
    settings: {
      siteName: String(packaged.siteName || 'Google AI 个人订阅开通台').trim(),
      siteSubtitle: '个人专属 Google AI / ChatGPT 一键自动开通工作台',
      siteUrl: String(packaged.siteUrl || '').trim(),
      announcement: '个人直用模式已启用：登录后直接选择套餐与地区即可自动开通，全程一单一会话。',
      supportContact: String(packaged.supportContact || '').trim(),
      extensionDownloadUrl: defaultExtDownload,
      localExtensionFile: null,
      maintenanceMode: false,
      maintenanceMessage: '系统维护升级中，请稍后再试。',
      upstreamMode: packaged.upstreamMode === 'panel_local' ? 'panel_local' : 'platform_v1',
      upstreamUrl: resolvedUpstream,
      upstreamApiKeyEnc: '',
      gptUpstreamUrl: resolveDefaultGptUpstreamUrl(),
      gptCardKeyEnc: '',
      defaultProxy: '',
      allowedRegions: [],
      pauseOnRegionLock: true,
      extensionOnlyAuth: true,
      cloudLoginEnabled: false,
      pollIntervalMs: 3000,
      orderTimeoutSec: 360,
      orderMaxConcurrent: 1,
      orderQueueGapMinSec: 8,
      orderQueueGapMaxSec: 20,
      adminSessionTtlHours: 12,
      maxEmailFailures: 5,
      maxCdkAutoRefunds: 3,
      cdkRetryCooldownMs: 15000,
      portalHeartbeatEnabled: true,
      trustProxy: DEFAULT_TRUST_PROXY,
      allowLoopbackUpstream: false,
      upstreamHostAllowlist: [],
      gptUpstreamHostAllowlist: [],
      tgApiBaseAllowlist: [],
      cardStrategy: 'least_used', // least_used | round_robin | fill_first
      cardRoundRobinIdx: 0,
      autoRefundCdkOnFail: true,
      autoDeclineCardOnPaymentDeclined: true,
      lowCardThreshold: 3,
      lowCdkThreshold: 5,
      tgEnabled: false,
      tgBotTokenEnc: '',
      tgChatId: '',
      tgThreadId: '',
      tgApiBase: 'https://api.telegram.org',
      tgEvents: {
        orderCreated: true,
        orderSuccess: true,
        orderFailed: true,
        orderThreeDs: true,
        orderRegionLock: true,
        lowCard: true,
        lowCdk: true,
        adminLogin: true
      }
    },
    plans: DEFAULT_PLANS.map((p) => ({ ...p, createdAt: ts, updatedAt: ts })),
    countries: DEFAULT_COUNTRIES.map((c) => ({ ...c, createdAt: ts, updatedAt: ts })),
    cards: [],
    cdks: [],
    orders: [],
    sessionSlots: [],
    tgLogs: []
  };
}

export class PortalDb {
  constructor({ dataDir }) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.dbFile = path.join(this.dataDir, 'portal-db.json');
    this.masterKey = resolveMasterKey(this.dataDir);
    this.bootstrapAdminInfo = null;
    this._saveSeq = 0;
    this._changeSeq = 0;
    this._changeListeners = new Set();
    this.state = this._load();
    this._ensureBootstrap();
  }

  _load() {
    if (!fs.existsSync(this.dbFile)) {
      return defaultState();
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dbFile, 'utf8'));
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        users: Array.isArray(parsed.users) ? parsed.users : [],
        settings: {
          ...base.settings,
          ...(parsed.settings || {}),
          tgEvents: { ...base.settings.tgEvents, ...(parsed.settings?.tgEvents || {}) }
        }
      };
    } catch {
      return defaultState();
    }
  }

  save() {
    this._saveSeq = (this._saveSeq || 0) + 1;
    const tmp = `${this.dbFile}.${process.pid}.${Date.now()}.${this._saveSeq}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.dbFile);
    this._emitChange();
  }

  subscribeChanges(listener) {
    if (typeof listener !== 'function') return () => {};
    this._changeListeners.add(listener);
    return () => this._changeListeners.delete(listener);
  }

  _emitChange() {
    this._changeSeq = (this._changeSeq || 0) + 1;
    const event = {
      seq: this._changeSeq,
      at: new Date().toISOString()
    };
    for (const listener of this._changeListeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must never prevent database persistence.
      }
    }
  }

  _ensureBootstrap() {
    let changed = false;
    if (!this.state.admin) {
      const envPass = String(process.env.ADMIN_PASS || '').trim();
      if (envPass) {
        const username = String(process.env.ADMIN_USER || 'admin').trim() || 'admin';
        this.state.admin = {
          username,
          passwordHash: hashPassword(envPass),
          totpEnabled: false,
          totpSecretEnc: '',
          pendingTotpSecretEnc: '',
          backupCodeHashes: [],
          createdAt: nowIso(),
          updatedAt: nowIso()
        };
        this.bootstrapAdminInfo = { username, password: envPass, fromEnv: true };
        changed = true;
      }
    }
    if (!this.state.settings.upstreamUrl) {
      this.state.settings.upstreamUrl = resolveDefaultUpstreamUrl();
      changed = true;
    }
    if (!this.state.settings.gptUpstreamUrl) {
      this.state.settings.gptUpstreamUrl = resolveDefaultGptUpstreamUrl();
      changed = true;
    }
    const normalizedExtUrl = normalizeExtensionDownloadUrl(
      this.state.settings.extensionDownloadUrl,
      this.state.settings.upstreamUrl
    );
    if (normalizedExtUrl !== this.state.settings.extensionDownloadUrl) {
      this.state.settings.extensionDownloadUrl = normalizedExtUrl;
      changed = true;
    }
    if (!this.state.settings.instanceId) {
      this.state.settings.instanceId = randomId('portal');
      changed = true;
    }
    // 兼容旧库：补齐默认字段及新增的 Gemini 升级套餐 / ChatGPT 套餐
    const existingPlanIds = new Set((this.state.plans || []).map((p) => p.id));
    for (const p of this.state.plans || []) {
      if (!p.serviceType) {
        p.serviceType = 'gemini';
        changed = true;
      }
      if (!p.orderMode) {
        p.orderMode = 'new';
        changed = true;
      }
      if (!p.cardBindMode) {
        p.cardBindMode = 'pool_card';
        changed = true;
      }
    }
    const ts = nowIso();
    for (const def of DEFAULT_PLANS) {
      if (!existingPlanIds.has(def.id) && (def.serviceType === 'gpt' || def.orderMode !== 'new')) {
        this.state.plans.push({ ...def, createdAt: ts, updatedAt: ts });
        existingPlanIds.add(def.id);
        changed = true;
      }
    }
    // 兼容旧库：统一卡池一卡一用（maxUses=1），已使用 >= 1 次或旧 exhausted 状态自动改为 disabled（已禁用）
    for (const c of this.state.cards || []) {
      if (Number(c.maxUses) !== 1) {
        c.maxUses = 1;
        changed = true;
      }
      if (c.status === 'exhausted' || (c.status === 'active' && Number(c.usedCount || 0) >= 1)) {
        c.status = 'disabled';
        c.updatedAt = ts;
        changed = true;
      }
      if (applyTaxFreeBillingBinding(c, ts)) changed = true;
    }
    if (recoverUnchargedPlanFailureCards(this.state, ts) > 0) {
      changed = true;
    }
    if (!Array.isArray(this.state.users)) {
      this.state.users = [];
      changed = true;
    }
    // 兼容旧库：补齐历史会话与历史订单的归属字段（默认归属超级管理员）
    const adminName = this.state.admin?.username || 'admin';
    for (const s of this.state.adminSessions || []) {
      if (!s.role) {
        s.role = 'admin';
        changed = true;
      }
      if (!s.userId) {
        s.userId = 'admin';
        changed = true;
      }
    }
    for (const o of this.state.orders || []) {
      if (!o.ownerId) {
        o.ownerId = 'admin';
        o.ownerName = o.ownerName || adminName;
        o.ownerRole = 'admin';
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /**
   * 启动巡检：按实际进行中订单校正卡片 inUseCount，防止异常重启导致健康卡片长期被占用锁死
   */
  reconcileCardInUseCounts() {
    const activeCounts = new Map();
    for (const o of this.state.orders || []) {
      if ((o.status === 'SUBMITTING' || o.status === 'RUNNING') && o.cardId) {
        activeCounts.set(o.cardId, (activeCounts.get(o.cardId) || 0) + 1);
      }
    }
    let changed = false;
    for (const c of this.state.cards || []) {
      const expected = activeCounts.get(c.id) || 0;
      if (Number(c.inUseCount || 0) !== expected) {
        c.inUseCount = expected;
        c.updatedAt = nowIso();
        changed = true;
      }
    }
    if (changed) this.save();
  }

  getBootstrapAdmin() {
    return this.bootstrapAdminInfo;
  }

  isInitialized() {
    return Boolean(this.state.admin && this.state.admin.passwordHash);
  }

  initializeSetup({ username, password, settings = {} } = {}) {
    if (this.isInitialized()) {
      return { error: 'ALREADY_INITIALIZED' };
    }
    const cleanUser = String(username || 'admin').trim();
    if (cleanUser.length < 3 || cleanUser.length > 32 || !/^[A-Za-z0-9._-]+$/.test(cleanUser)) {
      return { error: 'INVALID_USERNAME' };
    }
    const cleanPass = String(password || '');
    if (cleanPass.length < 8 || cleanPass.length > 128) {
      return { error: 'PASSWORD_TOO_SHORT' };
    }
    const allowedInitialKeys = [
      'siteName', 'siteSubtitle', 'siteUrl', 'supportContact', 'extensionDownloadUrl',
      'upstreamMode', 'upstreamUrl', 'upstreamApiKey', 'gptUpstreamUrl', 'gptCardKey',
      'allowLoopbackUpstream', 'trustProxy'
    ];
    const initialPatch = {};
    if (settings && typeof settings === 'object') {
      for (const k of allowedInitialKeys) {
        if (settings[k] !== undefined) initialPatch[k] = settings[k];
      }
    }
    // 先校验全部可选业务配置，避免管理员创建成功但配置失败导致半初始化状态
    const validated = this._prepareSettingsUpdate(initialPatch);
    const ts = nowIso();
    this.state.admin = {
      username: cleanUser,
      passwordHash: hashPassword(cleanPass),
      totpEnabled: false,
      totpSecretEnc: '',
      pendingTotpSecretEnc: '',
      backupCodeHashes: [],
      createdAt: ts,
      updatedAt: ts
    };
    this._commitPreparedSettings(validated);
    this.save();
    return {
      ok: true,
      admin: this.getAdminProfile(),
      settings: this.getSanitizedSettings()
    };
  }

  getInstanceId() {
    if (!this.state.settings.instanceId) {
      this.state.settings.instanceId = randomId('portal');
      this.save();
    }
    return this.state.settings.instanceId;
  }

  recordDetectedOrigin(origin) {
    const clean = String(origin || '').trim().replace(/\/+$/, '');
    if (!clean || !/^https?:\/\/[^/\s]+$/i.test(clean)) return;
    const host = clean.replace(/^https?:\/\//i, '').split(':')[0].toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return;
    if (this.state.settings.detectedOrigin !== clean) {
      this.state.settings.detectedOrigin = clean;
      this.save();
    }
  }

  // ---------------- Settings ----------------
  getRawSettings() {
    const s = this.state.settings;
    return {
      ...s,
      upstreamApiKey: decryptSecret(s.upstreamApiKeyEnc, this.masterKey),
      gptCardKey: decryptSecret(s.gptCardKeyEnc, this.masterKey),
      tgBotToken: decryptSecret(s.tgBotTokenEnc, this.masterKey)
    };
  }

  // ---------------- Authorization session slots ----------------
  // Slots are ephemeral (30 minutes), but must survive a process restart so a redeploy
  // does not turn an already-authorized Google session into SLOT_EXPIRED.
  // Only the upstream slot token is encrypted before writing; cookies are never stored here.
  listSessionSlots() {
    const rows = Array.isArray(this.state.sessionSlots) ? this.state.sessionSlots : [];
    const slots = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !row.id || !row.upstreamSessionId || !row.upstreamSessionTokenEnc) {
        continue;
      }
      const upstreamSessionToken = decryptSecret(row.upstreamSessionTokenEnc, this.masterKey);
      if (!upstreamSessionToken) continue;
      const { upstreamSessionTokenEnc: _ignored, ...rest } = row;
      slots.push({ ...rest, upstreamSessionToken });
    }
    return slots;
  }

  upsertSessionSlot(slot) {
    if (!slot || !slot.id || !slot.upstreamSessionId || !slot.upstreamSessionToken) return;
    const rows = Array.isArray(this.state.sessionSlots) ? this.state.sessionSlots : [];
    const row = {
      id: String(slot.id),
      ownerId: String(slot.ownerId || 'admin'),
      sessionId: String(slot.sessionId || ''),
      planId: String(slot.planId || ''),
      upstreamSessionId: String(slot.upstreamSessionId),
      upstreamSessionTokenEnc: encryptSecret(String(slot.upstreamSessionToken), this.masterKey),
      pushUrl: String(slot.pushUrl || ''),
      email: slot.email || null,
      hasSession: Boolean(slot.hasSession),
      expiresAt: Number(slot.expiresAt) || 0,
      updatedAt: nowIso()
    };
    const index = rows.findIndex((item) => item?.id === row.id);
    if (index >= 0) rows[index] = row;
    else rows.push(row);
    this.state.sessionSlots = rows.slice(-500);
    this.save();
  }

  deleteSessionSlot(id) {
    const cleanId = String(id || '');
    if (!cleanId || !Array.isArray(this.state.sessionSlots)) return;
    const next = this.state.sessionSlots.filter((item) => item?.id !== cleanId);
    if (next.length === this.state.sessionSlots.length) return;
    this.state.sessionSlots = next;
    this.save();
  }

  pruneSessionSlots(now = Date.now()) {
    if (!Array.isArray(this.state.sessionSlots)) {
      this.state.sessionSlots = [];
      return;
    }
    const next = this.state.sessionSlots.filter((item) => Number(item?.expiresAt) > now);
    if (next.length !== this.state.sessionSlots.length) {
      this.state.sessionSlots = next;
      this.save();
    }
  }

  getSanitizedSettings() {
    const s = this.state.settings;
    const rawKey = decryptSecret(s.upstreamApiKeyEnc, this.masterKey);
    const rawGptKey = decryptSecret(s.gptCardKeyEnc, this.masterKey);
    const rawTg = decryptSecret(s.tgBotTokenEnc, this.masterKey);
    const upstreamUrl = s.upstreamUrl || resolveDefaultUpstreamUrl();
    const extUrl = normalizeExtensionDownloadUrl(s.extensionDownloadUrl, upstreamUrl);
    const localExt = this.getLocalExtensionInfo();
    const orderQueueGapMinSec = clampInt(s.orderQueueGapMinSec, 0, 120, 8);
    const orderQueueGapMaxSec = Math.max(orderQueueGapMinSec, clampInt(s.orderQueueGapMaxSec, 0, 180, 20));
    return {
      siteName: s.siteName,
      siteSubtitle: s.siteSubtitle,
      siteUrl: s.siteUrl,
      announcement: s.announcement,
      supportContact: s.supportContact,
      extensionDownloadUrl: extUrl,
      defaultExtensionDownloadUrl: resolveDefaultExtensionDownloadUrl(upstreamUrl),
      localExtensionFile: localExt,
      effectiveExtensionDownloadUrl: localExt ? LOCAL_EXTENSION_DOWNLOAD_PATH : extUrl,
      maintenanceMode: Boolean(s.maintenanceMode),
      maintenanceMessage: s.maintenanceMessage,
      upstreamMode: s.upstreamMode,
      upstreamUrl: s.upstreamUrl || resolveDefaultUpstreamUrl(),
      defaultUpstreamUrl: resolveDefaultUpstreamUrl(),
      hasUpstreamApiKey: Boolean(rawKey),
      upstreamApiKeyMasked: rawKey ? `${rawKey.slice(0, 8)}••••${rawKey.slice(-4)}` : '',
      gptUpstreamUrl: s.gptUpstreamUrl || resolveDefaultGptUpstreamUrl(),
      defaultGptUpstreamUrl: resolveDefaultGptUpstreamUrl(),
      hasGptCardKey: Boolean(rawGptKey),
      gptCardKeyMasked: rawGptKey ? `${rawGptKey.slice(0, 6)}••••${rawGptKey.slice(-4)}` : '',
      defaultProxy: s.defaultProxy,
      allowedRegions: Array.isArray(s.allowedRegions) ? s.allowedRegions : [],
      pauseOnRegionLock: s.pauseOnRegionLock !== false,
      extensionOnlyAuth: s.extensionOnlyAuth !== false,
      cloudLoginEnabled: Boolean(s.cloudLoginEnabled),
      pollIntervalMs: s.pollIntervalMs,
      orderTimeoutSec: s.orderTimeoutSec,
      orderMaxConcurrent: clampInt(s.orderMaxConcurrent, 1, 4, 1),
      orderQueueGapMinSec,
      orderQueueGapMaxSec,
      adminSessionTtlHours: Math.round(resolveAdminSessionTtlMs(s.adminSessionTtlHours) / (60 * 60 * 1000)),
      maxEmailFailures: Math.min(100, Math.max(2, Number(s.maxEmailFailures ?? 5) || 5)),
      maxCdkAutoRefunds: Math.min(50, Math.max(1, Number(s.maxCdkAutoRefunds ?? 3) || 3)),
      cdkRetryCooldownMs: Number.isFinite(Number(s.cdkRetryCooldownMs)) && Number(s.cdkRetryCooldownMs) >= 0
        ? Math.min(600000, Math.round(Number(s.cdkRetryCooldownMs)))
        : 15000,
      portalHeartbeatEnabled: s.portalHeartbeatEnabled !== false,
      trustProxy: normalizeTrustProxySetting(s.trustProxy, { strict: false }),
      allowLoopbackUpstream: Boolean(s.allowLoopbackUpstream),
      upstreamHostAllowlist: Array.isArray(s.upstreamHostAllowlist) ? s.upstreamHostAllowlist : [],
      gptUpstreamHostAllowlist: Array.isArray(s.gptUpstreamHostAllowlist) ? s.gptUpstreamHostAllowlist : [],
      tgApiBaseAllowlist: Array.isArray(s.tgApiBaseAllowlist) ? s.tgApiBaseAllowlist : [],
      cardStrategy: s.cardStrategy,
      autoRefundCdkOnFail: Boolean(s.autoRefundCdkOnFail),
      autoDeclineCardOnPaymentDeclined: Boolean(s.autoDeclineCardOnPaymentDeclined),
      lowCardThreshold: Number(s.lowCardThreshold || 0),
      lowCdkThreshold: Number(s.lowCdkThreshold || 0),
      tgEnabled: Boolean(s.tgEnabled),
      hasTgBotToken: Boolean(rawTg),
      tgBotTokenMasked: rawTg ? `${rawTg.slice(0, 6)}••••${rawTg.slice(-4)}` : '',
      tgChatId: s.tgChatId,
      tgThreadId: s.tgThreadId,
      tgApiBase: s.tgApiBase,
      tgEvents: { ...s.tgEvents },
      configured: {
        upstream: Boolean((s.upstreamUrl || resolveDefaultUpstreamUrl()) && rawKey),
        gpt: Boolean((s.gptUpstreamUrl || resolveDefaultGptUpstreamUrl()) && rawGptKey),
        telegram: Boolean(s.tgEnabled && rawTg && s.tgChatId)
      }
    };
  }

  getPublicSettings() {
    const s = this.state.settings;
    const upstreamUrl = s.upstreamUrl || resolveDefaultUpstreamUrl();
    const localExt = this.getLocalExtensionInfo();
    const fallbackUrl = normalizeExtensionDownloadUrl(s.extensionDownloadUrl, upstreamUrl);
    return {
      siteName: s.siteName,
      siteSubtitle: s.siteSubtitle,
      announcement: s.announcement,
      supportContact: s.supportContact,
      extensionDownloadUrl: localExt ? LOCAL_EXTENSION_DOWNLOAD_PATH : fallbackUrl,
      extensionDownloadIsLocal: Boolean(localExt),
      extensionDownloadFilename: localExt?.filename || '',
      maintenanceMode: Boolean(s.maintenanceMode),
      maintenanceMessage: s.maintenanceMessage,
      upstreamMode: s.upstreamMode,
      extensionOnlyAuth: s.extensionOnlyAuth !== false,
      cloudLoginEnabled: Boolean(s.cloudLoginEnabled),
      cdkDisabled: true,
      personalMode: true
    };
  }

  getLocalExtensionFilePath() {
    return path.join(this.dataDir, LOCAL_EXTENSION_FILENAME);
  }

  getLocalExtensionInfo() {
    const filePath = this.getLocalExtensionFilePath();
    try {
      if (!fs.existsSync(filePath)) return null;
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size < 22) return null;
      const meta = this.state.settings.localExtensionFile || {};
      return {
        filename: sanitizeExtensionFilename(meta.filename || 'kc-gpay-hh-extension.zip'),
        size: stat.size,
        sha256: String(meta.sha256 || ''),
        uploadedAt: meta.uploadedAt || stat.mtime.toISOString()
      };
    } catch {
      return null;
    }
  }

  saveLocalExtensionFile(buffer, originalFilename = 'kc-gpay-hh-extension.zip') {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { ok: false, status: 400, error: 'EMPTY_FILE', message: '请先选择有效的插件 .zip 文件' };
    }
    if (buffer.length > MAX_LOCAL_EXTENSION_BYTES) {
      return { ok: false, status: 413, error: 'FILE_TOO_LARGE', message: '插件包体积超过 25MB 上限' };
    }
    if (!isValidZipBuffer(buffer)) {
      return { ok: false, status: 400, error: 'INVALID_ZIP_FILE', message: '仅支持上传标准 .zip 格式的浏览器插件压缩包' };
    }
    const filename = sanitizeExtensionFilename(originalFilename);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const filePath = this.getLocalExtensionFilePath();
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    this.state.settings.localExtensionFile = {
      filename,
      size: buffer.length,
      sha256,
      uploadedAt: nowIso()
    };
    this.save();
    return { ok: true, file: this.getLocalExtensionInfo() };
  }

  deleteLocalExtensionFile() {
    const filePath = this.getLocalExtensionFilePath();
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch { /* ignore */ }
    if (this.state.settings.localExtensionFile) {
      this.state.settings.localExtensionFile = null;
      this.save();
    }
    return { ok: true };
  }

  _prepareSettingsUpdate(rawPatch = {}) {
    const s = this.state.settings;
    let patch = { ...(rawPatch || {}) };

    const nextAllowLoopback = typeof patch.allowLoopbackUpstream === 'boolean'
      ? patch.allowLoopbackUpstream
      : Boolean(s.allowLoopbackUpstream);
    const nextUpstreamAllowlist = patch.upstreamHostAllowlist !== undefined
      ? parseOriginAllowlist(patch.upstreamHostAllowlist, { strict: true, label: 'Gemini 上游域名白名单' })
      : (Array.isArray(s.upstreamHostAllowlist) ? s.upstreamHostAllowlist : []);
    const nextGptAllowlist = patch.gptUpstreamHostAllowlist !== undefined
      ? parseOriginAllowlist(patch.gptUpstreamHostAllowlist, { strict: true, label: 'GPT 上游域名白名单' })
      : (Array.isArray(s.gptUpstreamHostAllowlist) ? s.gptUpstreamHostAllowlist : []);
    const nextTgAllowlist = patch.tgApiBaseAllowlist !== undefined
      ? parseOriginAllowlist(patch.tgApiBaseAllowlist, { strict: true, label: 'Telegram API 域名白名单' })
      : (Array.isArray(s.tgApiBaseAllowlist) ? s.tgApiBaseAllowlist : []);

    if (patch.trustProxy !== undefined) {
      patch.trustProxy = normalizeTrustProxySetting(patch.trustProxy, { strict: true });
    }
    if (typeof patch.siteUrl === 'string' && patch.siteUrl.trim()) {
      try {
        const checked = new URL(patch.siteUrl.trim());
        if (!['http:', 'https:'].includes(checked.protocol) || checked.username || checked.password || checked.pathname !== '/' || checked.search || checked.hash) {
          throw new Error('公网访问地址格式无效');
        }
        patch.siteUrl = checked.origin;
      } catch {
        const err = new Error('公网访问地址格式无效');
        err.code = 'SITE_URL_INVALID';
        err.status = 400;
        throw err;
      }
    }
    const effUpstreamUrl = typeof patch.upstreamUrl === 'string' ? patch.upstreamUrl.trim() : String(s.upstreamUrl || '').trim();
    const shouldCheckUpstream = (typeof patch.upstreamUrl === 'string' && patch.upstreamUrl.trim())
      || ((patch.allowLoopbackUpstream !== undefined || patch.upstreamHostAllowlist !== undefined) && Boolean(effUpstreamUrl));
    if (shouldCheckUpstream) {
      const checked = inspectUpstreamUrl(effUpstreamUrl, {
        allowLoopback: nextAllowLoopback,
        allowlist: nextUpstreamAllowlist
      });
      if (!checked.ok) {
        const err = new Error(checked.message);
        err.code = checked.error;
        err.status = 400;
        throw err;
      }
      if (typeof patch.upstreamUrl === 'string') patch.upstreamUrl = checked.origin;
    }
    const effGptUrl = typeof patch.gptUpstreamUrl === 'string' ? patch.gptUpstreamUrl.trim() : String(s.gptUpstreamUrl || '').trim();
    const shouldCheckGpt = (typeof patch.gptUpstreamUrl === 'string' && patch.gptUpstreamUrl.trim())
      || ((patch.allowLoopbackUpstream !== undefined || patch.gptUpstreamHostAllowlist !== undefined) && Boolean(effGptUrl));
    if (shouldCheckGpt) {
      const checked = inspectGptUpstreamUrl(effGptUrl, {
        allowLoopback: nextAllowLoopback,
        allowlist: nextGptAllowlist
      });
      if (!checked.ok) {
        const err = new Error(`GPT 上游地址无效：${checked.message}`);
        err.code = checked.error;
        err.status = 400;
        throw err;
      }
      if (typeof patch.gptUpstreamUrl === 'string') patch.gptUpstreamUrl = checked.origin;
    }
    const effTgBase = typeof patch.tgApiBase === 'string' ? patch.tgApiBase.trim() : String(s.tgApiBase || '').trim();
    const shouldCheckTg = (typeof patch.tgApiBase === 'string' && patch.tgApiBase.trim())
      || ((patch.allowLoopbackUpstream !== undefined || patch.tgApiBaseAllowlist !== undefined) && Boolean(effTgBase));
    if (shouldCheckTg) {
      const checked = inspectTelegramApiBase(effTgBase, {
        allowLoopback: nextAllowLoopback,
        allowlist: nextTgAllowlist
      });
      if (!checked.ok) {
        const err = new Error(checked.message);
        err.code = checked.error;
        err.status = 400;
        throw err;
      }
      if (typeof patch.tgApiBase === 'string') patch.tgApiBase = checked.origin;
    }
    if (typeof patch.tgBotToken === 'string' && patch.tgBotToken.trim() && !patch.tgBotToken.includes('••••')) {
      const token = normalizeBotToken(patch.tgBotToken);
      if (!token) {
        const err = new Error('Telegram Bot Token 格式无效');
        err.code = 'TG_BOT_TOKEN_INVALID';
        err.status = 400;
        throw err;
      }
      patch.tgBotToken = token;
    }
    if (typeof patch.extensionDownloadUrl === 'string') {
      const trimmedExt = patch.extensionDownloadUrl.trim();
      if (trimmedExt) {
        const validRelative = trimmedExt.startsWith('/') && !trimmedExt.startsWith('//');
        const validHttp = /^https?:\/\/.+/i.test(trimmedExt);
        if (!validRelative && !validHttp) {
          const err = new Error('插件下载地址格式无效（仅支持 http://、https:// 或站内相对路径）');
          err.code = 'EXTENSION_URL_INVALID';
          err.status = 400;
          throw err;
        }
      }
      const targetUpstream = (typeof patch.upstreamUrl === 'string' && patch.upstreamUrl.trim()) || s.upstreamUrl || resolveDefaultUpstreamUrl();
      patch.extensionDownloadUrl = normalizeExtensionDownloadUrl(trimmedExt, targetUpstream);
    }
    return {
      patch,
      nextUpstreamAllowlist,
      nextGptAllowlist,
      nextTgAllowlist
    };
  }

  _commitPreparedSettings({ patch, nextUpstreamAllowlist, nextGptAllowlist, nextTgAllowlist }) {
    const s = this.state.settings;
    const strFields = [
      'siteName', 'siteSubtitle', 'siteUrl', 'announcement', 'supportContact',
      'maintenanceMessage', 'defaultProxy', 'tgChatId', 'tgThreadId'
    ];
    for (const f of strFields) {
      if (typeof patch[f] === 'string') s[f] = patch[f].trim();
    }
    if (patch.allowedRegions !== undefined) {
      const rawList = Array.isArray(patch.allowedRegions)
        ? patch.allowedRegions
        : String(patch.allowedRegions || '').split(/[,，\s]+/);
      const cleaned = [];
      for (const item of rawList) {
        const code = String(item || '').trim().toUpperCase();
        if (/^[A-Z]{2}$/.test(code) && !cleaned.includes(code)) cleaned.push(code);
        if (cleaned.length >= 30) break;
      }
      s.allowedRegions = cleaned;
    }
    if (typeof patch.upstreamUrl === 'string') {
      const cleaned = patch.upstreamUrl.trim().replace(/\/+$/, '');
      s.upstreamUrl = cleaned || resolveDefaultUpstreamUrl();
    }
    if (typeof patch.extensionDownloadUrl === 'string') {
      s.extensionDownloadUrl = normalizeExtensionDownloadUrl(patch.extensionDownloadUrl, s.upstreamUrl);
    } else if (!s.extensionDownloadUrl) {
      s.extensionDownloadUrl = resolveDefaultExtensionDownloadUrl(s.upstreamUrl);
    }
    if (patch.upstreamMode === 'platform_v1' || patch.upstreamMode === 'panel_local') {
      s.upstreamMode = patch.upstreamMode;
    }
    if (typeof patch.upstreamApiKey === 'string' && patch.upstreamApiKey.trim() && !patch.upstreamApiKey.includes('••••')) {
      s.upstreamApiKeyEnc = encryptSecret(patch.upstreamApiKey.trim(), this.masterKey);
    }
    if (patch.clearUpstreamApiKey === true) {
      s.upstreamApiKeyEnc = '';
    }
    if (typeof patch.gptUpstreamUrl === 'string') {
      const cleaned = patch.gptUpstreamUrl.trim().replace(/\/+$/, '');
      s.gptUpstreamUrl = cleaned || resolveDefaultGptUpstreamUrl();
    }
    if (typeof patch.gptCardKey === 'string' && patch.gptCardKey.trim() && !patch.gptCardKey.includes('••••')) {
      s.gptCardKeyEnc = encryptSecret(patch.gptCardKey.trim(), this.masterKey);
    }
    if (patch.clearGptCardKey === true) {
      s.gptCardKeyEnc = '';
    }
    if (typeof patch.tgBotToken === 'string' && patch.tgBotToken.trim() && !patch.tgBotToken.includes('••••')) {
      s.tgBotTokenEnc = encryptSecret(patch.tgBotToken.trim(), this.masterKey);
    }
    if (patch.clearTgBotToken === true) {
      s.tgBotTokenEnc = '';
    }
    if (typeof patch.tgApiBase === 'string' && patch.tgApiBase.trim()) {
      s.tgApiBase = patch.tgApiBase.trim().replace(/\/+$/, '');
    }
    if (['least_used', 'round_robin', 'fill_first'].includes(patch.cardStrategy)) {
      s.cardStrategy = patch.cardStrategy;
    }
    const boolFields = [
      'maintenanceMode',
      'autoRefundCdkOnFail',
      'autoDeclineCardOnPaymentDeclined',
      'tgEnabled',
      'pauseOnRegionLock',
      'extensionOnlyAuth',
      'cloudLoginEnabled',
      'portalHeartbeatEnabled',
      'allowLoopbackUpstream'
    ];
    for (const f of boolFields) {
      if (typeof patch[f] === 'boolean') s[f] = patch[f];
    }
    if (patch.trustProxy !== undefined) {
      s.trustProxy = patch.trustProxy;
    }
    if (patch.upstreamHostAllowlist !== undefined) {
      s.upstreamHostAllowlist = nextUpstreamAllowlist;
    }
    if (patch.gptUpstreamHostAllowlist !== undefined) {
      s.gptUpstreamHostAllowlist = nextGptAllowlist;
    }
    if (patch.tgApiBaseAllowlist !== undefined) {
      s.tgApiBaseAllowlist = nextTgAllowlist;
    }
    if (patch.pollIntervalMs !== undefined) {
      s.pollIntervalMs = Math.max(1500, Math.min(30000, Number(patch.pollIntervalMs) || 3000));
    }
    if (patch.orderTimeoutSec !== undefined) {
      s.orderTimeoutSec = Math.max(60, Math.min(1800, Number(patch.orderTimeoutSec) || 360));
    }
    if (patch.orderMaxConcurrent !== undefined) {
      s.orderMaxConcurrent = clampInt(patch.orderMaxConcurrent, 1, 4, 1);
    }
    if (patch.orderQueueGapMinSec !== undefined) {
      s.orderQueueGapMinSec = clampInt(patch.orderQueueGapMinSec, 0, 120, 8);
      if (Number(s.orderQueueGapMaxSec ?? 20) < s.orderQueueGapMinSec) s.orderQueueGapMaxSec = s.orderQueueGapMinSec;
    }
    if (patch.orderQueueGapMaxSec !== undefined) {
      s.orderQueueGapMaxSec = clampInt(patch.orderQueueGapMaxSec, 0, 180, 20);
      if (s.orderQueueGapMaxSec < Number(s.orderQueueGapMinSec ?? 8)) s.orderQueueGapMinSec = s.orderQueueGapMaxSec;
    }
    if (patch.adminSessionTtlHours !== undefined) {
      const hours = Number(patch.adminSessionTtlHours);
      s.adminSessionTtlHours = Number.isFinite(hours) && hours > 0 ? Math.min(168, Math.max(1, Math.round(hours))) : 12;
    }
    if (patch.maxEmailFailures !== undefined) {
      const v = Number(patch.maxEmailFailures);
      s.maxEmailFailures = Number.isFinite(v) ? Math.min(100, Math.max(2, Math.round(v))) : 5;
    }
    if (patch.maxCdkAutoRefunds !== undefined) {
      const v = Number(patch.maxCdkAutoRefunds);
      s.maxCdkAutoRefunds = Number.isFinite(v) ? Math.min(50, Math.max(1, Math.round(v))) : 3;
    }
    if (patch.cdkRetryCooldownMs !== undefined) {
      const v = Number(patch.cdkRetryCooldownMs);
      s.cdkRetryCooldownMs = Number.isFinite(v) && v >= 0 ? Math.min(600000, Math.round(v)) : 15000;
    }
    if (patch.lowCardThreshold !== undefined) {
      s.lowCardThreshold = Math.max(0, Math.min(1000, Number(patch.lowCardThreshold) || 0));
    }
    if (patch.lowCdkThreshold !== undefined) {
      s.lowCdkThreshold = Math.max(0, Math.min(10000, Number(patch.lowCdkThreshold) || 0));
    }
    if (patch.tgEvents && typeof patch.tgEvents === 'object') {
      for (const k of Object.keys(s.tgEvents)) {
        if (typeof patch.tgEvents[k] === 'boolean') s.tgEvents[k] = patch.tgEvents[k];
      }
    }
  }

  updateSettings(patch = {}) {
    const prepared = this._prepareSettingsUpdate(patch);
    this._commitPreparedSettings(prepared);
    this.save();
    return this.getSanitizedSettings();
  }

  // ---------------- Admin Auth & 2FA ----------------
  getAdminProfile() {
    const a = this.state.admin;
    if (!a) return null;
    const now = Date.now();
    const liveSessions = (this.state.adminSessions || []).filter((s) => s.expiresAt > now);
    const activeSessions = liveSessions.filter((s) => (s.role || 'admin') === 'admin').length;
    const activeMemberSessions = liveSessions.filter((s) => s.role === 'member').length;
    return {
      id: 'admin',
      userId: 'admin',
      role: 'admin',
      isAdmin: true,
      username: a.username,
      displayName: a.username,
      totpEnabled: Boolean(a.totpEnabled),
      backupCodesRemaining: Array.isArray(a.backupCodeHashes) ? a.backupCodeHashes.length : 0,
      activeSessions,
      activeMemberSessions,
      quotaTotal: 0,
      quotaDaily: 0,
      cardGroupTag: '',
      sessionTtlHours: Math.round(resolveAdminSessionTtlMs(this.state.settings.adminSessionTtlHours) / (60 * 60 * 1000)),
      updatedAt: a.updatedAt
    };
  }

  _maskAccessCodeHint(raw) {
    const s = String(raw || '');
    if (s.length <= 4) return '••••';
    return `••••${s.slice(-4)}`;
  }

  _findPasswordCollision(rawPassword, { ignoreAdmin = false, ignoreUserId = null } = {}) {
    const candidate = String(rawPassword || '');
    if (!candidate) return null;
    if (!ignoreAdmin && this.state.admin?.passwordHash && verifyPassword(candidate, this.state.admin.passwordHash)) {
      return { role: 'admin', id: 'admin', name: this.state.admin.username || 'admin' };
    }
    for (const u of this.state.users || []) {
      if (ignoreUserId && u.id === ignoreUserId) continue;
      if (u.passwordHash && verifyPassword(candidate, u.passwordHash)) {
        return { role: 'member', id: u.id, name: u.name };
      }
    }
    return null;
  }

  /**
   * 统一免账号密码/访问码登录：
   * - 匹配超级管理员密码 -> 进入管理员身份（若开启 2FA 则进入二次验证）
   * - 匹配成员独立访问码 -> 进入隔离成员身份（仅可访问前台工作台）
   */
  authenticatePassword(rawPassword) {
    const a = this.state.admin;
    if (!a) return { ok: false, error: 'SETUP_REQUIRED' };
    const candidate = String(rawPassword || '');
    if (!candidate) return { ok: false, error: 'INVALID_CREDENTIALS' };

    if (verifyPassword(candidate, a.passwordHash)) {
      if (a.totpEnabled) {
        this._pruneSessions();
        const tempToken = randomToken(24);
        this.state.pending2fa.push({
          tokenHash: sha256Hex(tempToken),
          username: a.username,
          expiresAt: Date.now() + 5 * 60 * 1000
        });
        this.save();
        return { ok: true, role: 'admin', userId: 'admin', require2fa: true, tempToken };
      }
      return { ok: true, role: 'admin', userId: 'admin', require2fa: false, user: this.getAdminProfile() };
    }

    for (const u of this.state.users || []) {
      if (!u.passwordHash) continue;
      if (verifyPassword(candidate, u.passwordHash)) {
        if (u.enabled === false) {
          return { ok: false, error: 'MEMBER_DISABLED', message: '该访问码已被管理员停用' };
        }
        u.lastLoginAt = nowIso();
        u.updatedAt = u.lastLoginAt;
        this.save();
        return {
          ok: true,
          role: 'member',
          userId: u.id,
          require2fa: false,
          user: this.getMemberProfile(u.id)
        };
      }
    }

    return { ok: false, error: 'INVALID_CREDENTIALS' };
  }

  authenticateAdminPassword(passwordOrUsername, maybePassword) {
    const a = this.state.admin;
    if (!a) return { ok: false, error: 'SETUP_REQUIRED' };
    const rawPassword = maybePassword !== undefined ? maybePassword : passwordOrUsername;
    const passMatch = verifyPassword(String(rawPassword || ''), a.passwordHash);
    if (!passMatch) {
      return { ok: false, error: 'INVALID_CREDENTIALS' };
    }
    if (a.totpEnabled) {
      this._pruneSessions();
      const tempToken = randomToken(24);
      this.state.pending2fa.push({
        tokenHash: sha256Hex(tempToken),
        username: a.username,
        expiresAt: Date.now() + 5 * 60 * 1000
      });
      this.save();
      return { ok: true, require2fa: true, tempToken };
    }
    return { ok: true, require2fa: false };
  }

  verifyAdmin2faLogin(tempToken, code) {
    const a = this.state.admin;
    if (!a) return { ok: false, error: 'SETUP_REQUIRED' };
    this._pruneSessions();
    const hash = sha256Hex(tempToken);
    const idx = this.state.pending2fa.findIndex((p) => p.tokenHash === hash && p.expiresAt > Date.now());
    if (idx < 0) return { ok: false, error: 'TWO_FA_SESSION_EXPIRED' };

    const secret = decryptSecret(a.totpSecretEnc, this.masterKey);
    const clean = String(code || '').trim().toUpperCase();
    let verified = false;
    let usedBackup = false;

    if (verifyTotpToken(secret, clean)) {
      verified = true;
    } else if (/^[A-F0-9]{4}-[A-F0-9]{4}$/.test(clean)) {
      const codeHash = sha256Hex(clean);
      const bIdx = (a.backupCodeHashes || []).indexOf(codeHash);
      if (bIdx >= 0) {
        a.backupCodeHashes.splice(bIdx, 1);
        verified = true;
        usedBackup = true;
      }
    }

    if (!verified) return { ok: false, error: 'INVALID_TWO_FA_CODE' };
    this.state.pending2fa.splice(idx, 1);
    this.save();
    return { ok: true, usedBackup };
  }

  createAdminSession({ ip = '', ua = '' } = {}) {
    return this.createSession({ userId: 'admin', role: 'admin', ip, ua });
  }

  createSession({ userId = 'admin', role = 'admin', ip = '', ua = '' } = {}) {
    if (!this.state.admin) throw new Error('SETUP_REQUIRED');
    const isMember = role === 'member';
    const member = isMember ? this.getMember(userId) : null;
    if (isMember && (!member || member.enabled === false)) {
      throw new Error('MEMBER_UNAVAILABLE');
    }
    this._pruneSessions();
    const token = randomToken(32);
    const ttlMs = resolveAdminSessionTtlMs(this.state.settings.adminSessionTtlHours);
    const expiresAt = Date.now() + ttlMs;
    this.state.adminSessions.push({
      tokenHash: sha256Hex(token),
      userId: isMember ? member.id : 'admin',
      role: isMember ? 'member' : 'admin',
      username: isMember ? member.name : this.state.admin.username,
      ip,
      ua: String(ua || '').slice(0, 200),
      createdAt: nowIso(),
      expiresAt
    });
    this.save();
    return { token, expiresAt, ttlSec: Math.floor(ttlMs / 1000) };
  }

  verifySession(token) {
    if (!token || !this.state.admin) return null;
    const hash = sha256Hex(token);
    const s = this.state.adminSessions.find((item) => item.tokenHash === hash && item.expiresAt > Date.now());
    if (!s) return null;
    if ((s.role || 'admin') === 'admin') {
      return this.getAdminProfile();
    }
    const member = this.getMember(s.userId);
    if (!member || member.enabled === false) return null;
    return this.getMemberProfile(member.id);
  }

  verifyAdminSession(token) {
    const user = this.verifySession(token);
    return user && user.role === 'admin' ? user : null;
  }

  revokeSession(token) {
    return this.revokeAdminSession(token);
  }

  revokeAdminSession(token) {
    if (!token) return;
    const hash = sha256Hex(token);
    this.state.adminSessions = this.state.adminSessions.filter((item) => item.tokenHash !== hash);
    this.save();
  }

  revokeUserSessions(userId) {
    const targetId = String(userId || '').trim();
    if (!targetId) return { revokedCount: 0 };
    const before = this.state.adminSessions.length;
    this.state.adminSessions = this.state.adminSessions.filter((item) => (item.userId || 'admin') !== targetId);
    const revokedCount = Math.max(0, before - this.state.adminSessions.length);
    if (revokedCount > 0) this.save();
    return { revokedCount };
  }

  revokeAllAdminSessions({ exceptToken = null, includeMembers = false } = {}) {
    const keepHash = exceptToken ? sha256Hex(exceptToken) : null;
    const before = this.state.adminSessions.length;
    const now = Date.now();
    this.state.adminSessions = this.state.adminSessions.filter((item) => {
      if (item.expiresAt <= now) return false;
      if (keepHash && item.tokenHash === keepHash) return true;
      if (!includeMembers && item.role === 'member') return true;
      return false;
    });
    this.state.pending2fa = [];
    this.save();
    return { revokedCount: Math.max(0, before - this.state.adminSessions.length) };
  }

  _pruneSessions() {
    const now = Date.now();
    this.state.adminSessions = this.state.adminSessions.filter((s) => s.expiresAt > now).slice(-500);
    this.state.pending2fa = this.state.pending2fa.filter((p) => p.expiresAt > now).slice(-20);
  }

  changeAdminPassword(oldPassword, newPassword, newUsername) {
    const a = this.state.admin;
    if (!a) return { error: 'SETUP_REQUIRED' };
    if (!verifyPassword(String(oldPassword || ''), a.passwordHash)) {
      return { error: 'OLD_PASSWORD_WRONG' };
    }
    if (String(newPassword || '').length < 8) {
      return { error: 'PASSWORD_TOO_SHORT' };
    }
    if (this._findPasswordCollision(newPassword, { ignoreAdmin: true })) {
      return { error: 'PASSWORD_CONFLICT', message: '新密码与现有成员的独立访问码冲突，请换一个密码' };
    }
    if (typeof newUsername === 'string' && newUsername.trim().length >= 3) {
      a.username = newUsername.trim();
    }
    a.passwordHash = hashPassword(newPassword);
    a.updatedAt = nowIso();
    // 改密后立即强制清空超级管理员会话与待验证 2FA 会话（不影响已启用的普通成员会话）
    this.state.adminSessions = this.state.adminSessions.filter((s) => s.role === 'member' && s.expiresAt > Date.now());
    this.state.pending2fa = [];
    this.save();
    return { ok: true, reloginRequired: true, profile: this.getAdminProfile() };
  }

  // ---------------- Members & Multi-User Quota Isolation ----------------
  getExclusiveCardGroupTags() {
    const set = new Set();
    for (const u of this.state.users || []) {
      const tag = String(u.cardGroupTag || '').trim();
      if (tag) set.add(tag);
    }
    return set;
  }

  getUserUsageStats(userId) {
    const target = String(userId || 'admin');
    const todayPrefix = nowIso().slice(0, 10);
    let ordersTotal = 0;
    let successTotal = 0;
    let failedTotal = 0;
    let cancelledTotal = 0;
    let activeNow = 0;
    let successToday = 0;
    let activeToday = 0;
    for (const o of this.state.orders || []) {
      if ((o.ownerId || 'admin') !== target) continue;
      ordersTotal += 1;
      const isToday = (o.createdAt || '').startsWith(todayPrefix);
      if (o.status === 'SUCCESS') {
        successTotal += 1;
        if (isToday) successToday += 1;
      } else if (o.status === 'SUBMITTING' || o.status === 'RUNNING' || o.status === 'PENDING') {
        activeNow += 1;
        if (isToday) activeToday += 1;
      } else if (o.status === 'FAILED') {
        failedTotal += 1;
      } else if (o.status === 'CANCELLED') {
        cancelledTotal += 1;
      }
    }
    return {
      ordersTotal,
      successTotal,
      failedTotal,
      cancelledTotal,
      activeNow,
      consumedTotal: successTotal + activeNow,
      successToday,
      activeToday,
      consumedToday: successToday + activeToday
    };
  }

  getMember(id) {
    return (this.state.users || []).find((u) => u.id === id) || null;
  }

  getMemberProfile(id) {
    const u = this.getMember(id);
    if (!u) return null;
    const usage = this.getUserUsageStats(u.id);
    const now = Date.now();
    const activeSessions = (this.state.adminSessions || []).filter(
      (s) => s.role === 'member' && s.userId === u.id && s.expiresAt > now
    ).length;
    const quotaTotal = Math.max(0, Number(u.quotaTotal || 0));
    const quotaDaily = Math.max(0, Number(u.quotaDaily || 0));
    const cardGroupTag = String(u.cardGroupTag || '').trim();
    const exclusiveCardsAvailable = cardGroupTag
      ? (this.state.cards || []).filter((c) => c.status === 'active' && Number(c.usedCount || 0) < 1 && c.groupTag === cardGroupTag).length
      : null;
    return {
      id: u.id,
      userId: u.id,
      role: 'member',
      isAdmin: false,
      name: u.name,
      username: u.name,
      displayName: u.name,
      accessCodeHint: u.accessCodeHint || '••••',
      enabled: u.enabled !== false,
      quotaTotal,
      quotaDaily,
      remainingTotal: quotaTotal > 0 ? Math.max(0, quotaTotal - usage.consumedTotal) : null,
      remainingDaily: quotaDaily > 0 ? Math.max(0, quotaDaily - usage.consumedToday) : null,
      cardGroupTag,
      exclusiveCardsAvailable,
      note: u.note || '',
      activeSessions,
      usage,
      lastLoginAt: u.lastLoginAt || null,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt
    };
  }

  listMembers() {
    return (this.state.users || [])
      .map((u) => this.getMemberProfile(u.id))
      .filter(Boolean)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  createMember({ name, password, quotaTotal = 0, quotaDaily = 0, cardGroupTag = '', note = '', enabled = true } = {}) {
    const cleanName = String(name || '').trim().slice(0, 40);
    if (!cleanName) return { error: 'MEMBER_NAME_REQUIRED', message: '请填写成员备注名称' };
    const rawPass = String(password || '').trim();
    if (rawPass.length < 6 || rawPass.length > 128) {
      return { error: 'PASSWORD_TOO_SHORT', message: '成员独立访问码/密码长度需为 6-128 位' };
    }
    if (this._findPasswordCollision(rawPass)) {
      return { error: 'PASSWORD_CONFLICT', message: '该访问码与管理员或其他成员重复，请换一个独立访问码' };
    }
    const ts = nowIso();
    const record = {
      id: randomId('usr'),
      name: cleanName,
      passwordHash: hashPassword(rawPass),
      accessCodeHint: this._maskAccessCodeHint(rawPass),
      role: 'member',
      enabled: enabled !== false,
      quotaTotal: Math.max(0, Math.min(100000, Math.floor(Number(quotaTotal) || 0))),
      quotaDaily: Math.max(0, Math.min(10000, Math.floor(Number(quotaDaily) || 0))),
      cardGroupTag: String(cardGroupTag || '').trim().slice(0, 40),
      note: String(note || '').trim().slice(0, 200),
      lastLoginAt: null,
      createdAt: ts,
      updatedAt: ts
    };
    this.state.users.push(record);
    this.save();
    return { ok: true, user: this.getMemberProfile(record.id) };
  }

  updateMember(id, patch = {}) {
    const u = this.getMember(id);
    if (!u) return { error: 'MEMBER_NOT_FOUND', message: '成员不存在' };
    if (typeof patch.name === 'string') {
      const cleanName = patch.name.trim().slice(0, 40);
      if (!cleanName) return { error: 'MEMBER_NAME_REQUIRED', message: '成员备注名称不能为空' };
      u.name = cleanName;
    }
    if (patch.quotaTotal !== undefined) {
      u.quotaTotal = Math.max(0, Math.min(100000, Math.floor(Number(patch.quotaTotal) || 0)));
    }
    if (patch.quotaDaily !== undefined) {
      u.quotaDaily = Math.max(0, Math.min(10000, Math.floor(Number(patch.quotaDaily) || 0)));
    }
    if (typeof patch.cardGroupTag === 'string') {
      u.cardGroupTag = patch.cardGroupTag.trim().slice(0, 40);
    }
    if (typeof patch.note === 'string') {
      u.note = patch.note.trim().slice(0, 200);
    }
    if (typeof patch.enabled === 'boolean') {
      u.enabled = patch.enabled;
      if (!u.enabled) {
        this.state.adminSessions = this.state.adminSessions.filter((s) => s.userId !== u.id);
      }
    }
    u.updatedAt = nowIso();
    this.save();
    return { ok: true, user: this.getMemberProfile(u.id) };
  }

  resetMemberPassword(id, newPassword) {
    const u = this.getMember(id);
    if (!u) return { error: 'MEMBER_NOT_FOUND', message: '成员不存在' };
    const rawPass = String(newPassword || '').trim();
    if (rawPass.length < 6 || rawPass.length > 128) {
      return { error: 'PASSWORD_TOO_SHORT', message: '新访问码/密码长度需为 6-128 位' };
    }
    if (this._findPasswordCollision(rawPass, { ignoreUserId: u.id })) {
      return { error: 'PASSWORD_CONFLICT', message: '该访问码与管理员或其他成员重复，请换一个独立访问码' };
    }
    u.passwordHash = hashPassword(rawPass);
    u.accessCodeHint = this._maskAccessCodeHint(rawPass);
    u.updatedAt = nowIso();
    // 重置访问码后立即撤销该成员旧会话
    this.state.adminSessions = this.state.adminSessions.filter((s) => s.userId !== u.id);
    this.save();
    return { ok: true, user: this.getMemberProfile(u.id) };
  }

  deleteMember(id) {
    const idx = (this.state.users || []).findIndex((u) => u.id === id);
    if (idx < 0) return { error: 'MEMBER_NOT_FOUND', message: '成员不存在' };
    this.state.users.splice(idx, 1);
    this.state.adminSessions = this.state.adminSessions.filter((s) => s.userId !== id);
    this.save();
    return { ok: true };
  }

  checkMemberQuota(userId) {
    const target = String(userId || 'admin');
    if (target === 'admin') return { ok: true, unlimited: true };
    const u = this.getMember(target);
    if (!u || u.enabled === false) {
      return { ok: false, error: 'MEMBER_DISABLED', message: '当前访问码已被管理员停用，无法继续开通' };
    }
    const usage = this.getUserUsageStats(u.id);
    const quotaTotal = Math.max(0, Number(u.quotaTotal || 0));
    const quotaDaily = Math.max(0, Number(u.quotaDaily || 0));
    if (quotaTotal > 0 && usage.consumedTotal >= quotaTotal) {
      return {
        ok: false,
        error: 'QUOTA_TOTAL_EXCEEDED',
        message: `您的累计开通次数配额已用完（已用/进行中 ${usage.consumedTotal} / 上限 ${quotaTotal} 次），请联系管理员增加配额`
      };
    }
    if (quotaDaily > 0 && usage.consumedToday >= quotaDaily) {
      return {
        ok: false,
        error: 'QUOTA_DAILY_EXCEEDED',
        message: `您今日开通次数配额已用完（今日已用/进行中 ${usage.consumedToday} / 每日上限 ${quotaDaily} 次），请明日再试或联系管理员调整`
      };
    }
    return { ok: true, user: u, usage };
  }

  beginTotpSetup() {
    const a = this.state.admin;
    if (!a) return { error: 'SETUP_REQUIRED' };
    const secret = generateTotpSecret(20);
    a.pendingTotpSecretEnc = encryptSecret(secret, this.masterKey);
    this.save();
    const otpauthUri = buildOtpAuthUri({
      issuer: this.state.settings.siteName || 'Gemini CDK Portal',
      account: a.username,
      secret
    });
    const qrSvg = generateQrSvg(otpauthUri);
    return { secret, otpauthUri, qrSvg };
  }

  confirmTotpSetup(code) {
    const a = this.state.admin;
    if (!a) return { error: 'SETUP_REQUIRED' };
    const pending = decryptSecret(a.pendingTotpSecretEnc, this.masterKey);
    if (!pending) return { error: 'NO_PENDING_TOTP' };
    if (!verifyTotpToken(pending, code)) return { error: 'INVALID_TWO_FA_CODE' };
    const backupCodes = generateBackupCodes(8);
    a.totpSecretEnc = a.pendingTotpSecretEnc;
    a.pendingTotpSecretEnc = '';
    a.totpEnabled = true;
    a.backupCodeHashes = backupCodes.map((c) => sha256Hex(c));
    a.updatedAt = nowIso();
    this.save();
    return { ok: true, backupCodes, profile: this.getAdminProfile() };
  }

  disableTotp(password, code) {
    const a = this.state.admin;
    if (!a) return { error: 'SETUP_REQUIRED' };
    if (!verifyPassword(String(password || ''), a.passwordHash)) {
      return { error: 'INVALID_PASSWORD' };
    }
    if (a.totpEnabled) {
      const secret = decryptSecret(a.totpSecretEnc, this.masterKey);
      const clean = String(code || '').trim().toUpperCase();
      const okTotp = verifyTotpToken(secret, clean);
      const okBackup = (a.backupCodeHashes || []).includes(sha256Hex(clean));
      if (!okTotp && !okBackup) return { error: 'INVALID_TWO_FA_CODE' };
    }
    a.totpEnabled = false;
    a.totpSecretEnc = '';
    a.pendingTotpSecretEnc = '';
    a.backupCodeHashes = [];
    a.updatedAt = nowIso();
    this.save();
    return { ok: true, profile: this.getAdminProfile() };
  }

  regenerateBackupCodes(code) {
    const a = this.state.admin;
    if (!a) return { error: 'SETUP_REQUIRED' };
    if (!a.totpEnabled) return { error: 'TOTP_NOT_ENABLED' };
    const secret = decryptSecret(a.totpSecretEnc, this.masterKey);
    if (!verifyTotpToken(secret, code)) return { error: 'INVALID_TWO_FA_CODE' };
    const backupCodes = generateBackupCodes(8);
    a.backupCodeHashes = backupCodes.map((c) => sha256Hex(c));
    a.updatedAt = nowIso();
    this.save();
    return { ok: true, backupCodes, profile: this.getAdminProfile() };
  }

  // ---------------- Plans ----------------
  listPlans({ onlyEnabled = false } = {}) {
    let list = [...this.state.plans];
    if (onlyEnabled) list = list.filter((p) => p.enabled);
    return list.sort((a, b) => (a.sortOrder ?? 100) - (b.sortOrder ?? 100));
  }

  getPlan(id) {
    return this.state.plans.find((p) => p.id === id) || null;
  }

  createPlan(body) {
    const name = String(body.name || '').trim();
    const serviceType = String(body.serviceType || 'gemini').trim().toLowerCase() === 'gpt' ? 'gpt' : 'gemini';
    const rawUpstreamPlanId = String(body.upstreamPlanId || '').trim();
    const upstreamPlanId = serviceType === 'gpt' ? rawUpstreamPlanId.toLowerCase() : rawUpstreamPlanId.toUpperCase();
    if (!name || !upstreamPlanId) return { error: 'PLAN_NAME_AND_UPSTREAM_ID_REQUIRED' };
    const rawOrderMode = String(body.orderMode || 'new').trim().toLowerCase();
    const orderMode = serviceType === 'gpt'
      ? 'new'
      : (['new', 'upgrade_annual', 'upgrade_ultra'].includes(rawOrderMode) ? rawOrderMode : 'new');
    const rawCardBindMode = String(body.cardBindMode || (orderMode === 'new' ? 'pool_card' : 'auto')).trim().toLowerCase();
    const cardBindMode = serviceType === 'gpt'
      ? 'pool_card'
      : (['pool_card', 'existing_card', 'auto'].includes(rawCardBindMode) ? rawCardBindMode : 'pool_card');
    const ts = nowIso();
    const plan = {
      id: randomId('plan'),
      serviceType,
      orderMode,
      cardBindMode,
      name,
      upstreamPlanId,
      badge: String(body.badge || '').trim().slice(0, 16),
      storage: String(body.storage || '').trim().slice(0, 40),
      displayPrice: String(body.displayPrice || '').trim().slice(0, 40),
      description: String(body.description || '').trim().slice(0, 300),
      defaultCountry: String(body.defaultCountry || (serviceType === 'gpt' ? 'PH' : 'JP')).trim().toUpperCase(),
      defaultCurrency: String(body.defaultCurrency || '').trim().toUpperCase().slice(0, 8),
      allowUserCountry: body.allowUserCountry !== false,
      cardGroupTag: String(body.cardGroupTag || '').trim(),
      enabled: body.enabled !== false,
      sortOrder: Number(body.sortOrder ?? 100),
      createdAt: ts,
      updatedAt: ts
    };
    this.state.plans.push(plan);
    this.save();
    return { plan };
  }

  updatePlan(id, body) {
    const plan = this.getPlan(id);
    if (!plan) return { error: 'PLAN_NOT_FOUND' };
    if (typeof body.serviceType === 'string') {
      plan.serviceType = body.serviceType.trim().toLowerCase() === 'gpt' ? 'gpt' : 'gemini';
    }
    const effectiveServiceType = plan.serviceType || 'gemini';
    if (typeof body.name === 'string' && body.name.trim()) plan.name = body.name.trim();
    if (typeof body.upstreamPlanId === 'string' && body.upstreamPlanId.trim()) {
      plan.upstreamPlanId = effectiveServiceType === 'gpt'
        ? body.upstreamPlanId.trim().toLowerCase()
        : body.upstreamPlanId.trim().toUpperCase();
    }
    if (typeof body.orderMode === 'string') {
      const m = body.orderMode.trim().toLowerCase();
      plan.orderMode = effectiveServiceType === 'gpt'
        ? 'new'
        : (['new', 'upgrade_annual', 'upgrade_ultra'].includes(m) ? m : 'new');
    }
    if (typeof body.cardBindMode === 'string') {
      const bm = body.cardBindMode.trim().toLowerCase();
      plan.cardBindMode = effectiveServiceType === 'gpt'
        ? 'pool_card'
        : (['pool_card', 'existing_card', 'auto'].includes(bm) ? bm : 'pool_card');
    }
    for (const f of ['badge', 'storage', 'displayPrice', 'description', 'cardGroupTag']) {
      if (typeof body[f] === 'string') plan[f] = body[f].trim();
    }
    if (typeof body.defaultCurrency === 'string') {
      plan.defaultCurrency = body.defaultCurrency.trim().toUpperCase().slice(0, 8);
    }
    if (typeof body.defaultCountry === 'string' && body.defaultCountry.trim()) {
      plan.defaultCountry = body.defaultCountry.trim().toUpperCase();
    }
    if (typeof body.allowUserCountry === 'boolean') plan.allowUserCountry = body.allowUserCountry;
    if (typeof body.enabled === 'boolean') plan.enabled = body.enabled;
    if (body.sortOrder !== undefined) plan.sortOrder = Number(body.sortOrder) || 0;
    plan.updatedAt = nowIso();
    this.save();
    return { plan };
  }

  deletePlan(id) {
    const idx = this.state.plans.findIndex((p) => p.id === id);
    if (idx < 0) return { error: 'PLAN_NOT_FOUND' };
    this.state.plans.splice(idx, 1);
    this.save();
    return { ok: true };
  }

  // ---------------- Countries ----------------
  listCountries({ onlyEnabled = false } = {}) {
    let list = [...this.state.countries];
    if (onlyEnabled) list = list.filter((c) => c.enabled);
    return list.sort((a, b) => (a.sortOrder ?? 100) - (b.sortOrder ?? 100));
  }

  getCountry(code) {
    const clean = String(code || '').trim().toUpperCase();
    return this.state.countries.find((c) => c.code === clean) || null;
  }

  upsertCountry(body) {
    const code = String(body.code || '').trim().toUpperCase();
    const name = String(body.name || '').trim();
    if (!/^[A-Z]{2}$/.test(code) || !name) return { error: 'INVALID_COUNTRY_FIELDS' };
    const existing = this.getCountry(code);
    const ts = nowIso();
    if (existing) {
      existing.name = name;
      if (typeof body.enName === 'string') existing.enName = body.enName.trim();
      if (typeof body.flag === 'string') existing.flag = body.flag.trim();
      if (typeof body.currency === 'string') existing.currency = body.currency.trim().toUpperCase();
      if (typeof body.proxy === 'string') existing.proxy = body.proxy.trim();
      if (typeof body.enabled === 'boolean') existing.enabled = body.enabled;
      if (body.sortOrder !== undefined) existing.sortOrder = Number(body.sortOrder) || 0;
      if (typeof body.note === 'string') existing.note = body.note.trim();
      existing.updatedAt = ts;
      this.save();
      return { country: existing };
    }
    const country = {
      code,
      name,
      enName: String(body.enName || code).trim(),
      flag: String(body.flag || '🌐').trim(),
      currency: String(body.currency || 'USD').trim().toUpperCase(),
      proxy: String(body.proxy || '').trim(),
      enabled: body.enabled !== false,
      sortOrder: Number(body.sortOrder ?? 100),
      note: String(body.note || '').trim(),
      createdAt: ts,
      updatedAt: ts
    };
    this.state.countries.push(country);
    this.save();
    return { country };
  }

  deleteCountry(code) {
    const clean = String(code || '').trim().toUpperCase();
    const idx = this.state.countries.findIndex((c) => c.code === clean);
    if (idx < 0) return { error: 'COUNTRY_NOT_FOUND' };
    this.state.countries.splice(idx, 1);
    this.save();
    return { ok: true };
  }

  // ---------------- Card Pool ----------------
  _publicCard(c) {
    const maxUses = 1;
    const usedCount = Number(c.usedCount || 0);
    const remaining = c.status === 'active' ? Math.max(0, maxUses - usedCount) : 0;
    return {
      id: c.id,
      brand: c.brand,
      bin: c.bin,
      last4: c.last4,
      masked: maskCardSummary(c),
      exp: c.exp,
      holder: c.holder,
      country: c.country,
      billingCountry: c.billingCountry || 'US',
      address1: c.address1,
      address2: c.address2,
      city: c.city,
      region: c.region,
      postal: c.postal,
      phone: c.phone,
      groupTag: c.groupTag || 'default',
      maxUses,
      usedCount,
      inUseCount: c.inUseCount || 0,
      remaining,
      cooldownSec: c.cooldownSec || 0,
      lastUsedAt: c.lastUsedAt || null,
      status: c.status,
      lastError: c.lastError || '',
      note: c.note || '',
      createdAt: c.createdAt,
      updatedAt: c.updatedAt
    };
  }

  listCards({ status = '', country = '', groupTag = '', q = '' } = {}) {
    const needle = String(q || '').trim().toLowerCase();
    return this.state.cards
      .filter((c) => {
        if (status && c.status !== status) return false;
        if (country && c.country !== country.toUpperCase()) return false;
        if (groupTag && c.groupTag !== groupTag) return false;
        if (needle) {
          const hay = `${c.bin} ${c.last4} ${c.holder} ${c.groupTag} ${c.note} ${c.country}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map((c) => this._publicCard(c));
  }

  getCardStats() {
    let total = 0;
    let active = 0;
    let exhausted = 0;
    let declined = 0;
    let disabled = 0;
    let usedDisabled = 0;
    let remainingUses = 0;
    for (const c of this.state.cards) {
      total += 1;
      const used = Number(c.usedCount || 0);
      if (c.status === 'active' && used < 1) {
        active += 1;
        remainingUses += 1;
      } else if (c.status === 'declined') {
        declined += 1;
      } else if (c.status === 'exhausted') {
        exhausted += 1;
        disabled += 1;
        usedDisabled += 1;
      } else {
        disabled += 1;
        if (used >= 1) usedDisabled += 1;
      }
    }
    return { total, active, exhausted, declined, disabled, usedDisabled, remainingUses };
  }

  addCard(input) {
    const checked = validateCardInput(input);
    if (!checked.ok) return { error: 'CARD_INVALID', details: checked.errors };
    const cardData = checked.card;
    const numberHash = sha256Hex(cardData.number);
    if (this.state.cards.some((c) => c.numberHash === numberHash)) {
      return { error: 'CARD_DUPLICATE', details: [`卡号尾号 ${cardData.last4} 已存在于卡池中`] };
    }
    const ts = nowIso();
    const billing = normalizeTaxFreeBillingAddress({ ...cardData, numberHash });
    const record = {
      id: randomId('card'),
      numberEnc: encryptSecret(cardData.number, this.masterKey),
      cvvEnc: encryptSecret(cardData.cvv, this.masterKey),
      numberHash,
      brand: cardData.brand,
      bin: cardData.bin,
      last4: cardData.last4,
      exp: cardData.exp,
      holder: cardData.holder,
      country: cardData.country,
      billingCountry: billing.billingCountry,
      address1: billing.address1,
      address2: billing.address2,
      city: billing.city,
      region: billing.region,
      postal: billing.postal,
      phone: billing.phone,
      groupTag: cardData.groupTag,
      maxUses: 1,
      usedCount: 0,
      inUseCount: 0,
      cooldownSec: cardData.cooldownSec,
      lastUsedAt: null,
      status: 'active',
      lastError: '',
      note: cardData.note,
      createdAt: ts,
      updatedAt: ts
    };
    this.state.cards.push(record);
    this.save();
    return { card: this._publicCard(record) };
  }

  batchAddCards(items) {
    const added = [];
    const skipped = [];
    for (const item of items) {
      const res = this.addCard(item);
      if (res.error) skipped.push({ last4: item.last4, error: res.error, details: res.details });
      else added.push(res.card);
    }
    return { added, skipped };
  }

  updateCard(id, patch = {}) {
    const card = this.state.cards.find((c) => c.id === id);
    if (!card) return { error: 'CARD_NOT_FOUND' };
    for (const f of ['holder', 'address1', 'address2', 'city', 'region', 'postal', 'phone', 'groupTag', 'note']) {
      if (typeof patch[f] === 'string') card[f] = patch[f].trim();
    }
    if (typeof patch.country === 'string' && patch.country.trim()) {
      card.country = patch.country.trim().toUpperCase();
    }
    applyTaxFreeBillingBinding(card);
    card.maxUses = 1;
    if (patch.cooldownSec !== undefined) {
      card.cooldownSec = Math.max(0, Math.min(86400, Number(patch.cooldownSec) || 0));
    }
    if (patch.resetUsage === true) {
      card.usedCount = 0;
      card.inUseCount = 0;
      card.lastError = '';
      if (card.status === 'disabled' || card.status === 'exhausted' || card.status === 'declined') {
        card.status = 'active';
      }
    }
    if (['active', 'disabled', 'exhausted', 'declined'].includes(patch.status)) {
      const normalizedStatus = patch.status === 'exhausted' ? 'disabled' : patch.status;
      if (normalizedStatus === 'active' && Number(card.usedCount || 0) >= 1 && patch.resetUsage !== true) {
        return {
          error: 'CARD_ALREADY_USED',
          message: '该卡已使用过 1 次（一卡一用自动禁用），如需重新启用请点击「重置并启用」'
        };
      }
      card.status = normalizedStatus;
      if (normalizedStatus === 'active') {
        card.lastError = '';
      }
    }
    card.updatedAt = nowIso();
    this.save();
    return { card: this._publicCard(card) };
  }

  deleteCard(id) {
    const idx = this.state.cards.findIndex((c) => c.id === id);
    if (idx < 0) return { error: 'CARD_NOT_FOUND' };
    this.state.cards.splice(idx, 1);
    this.save();
    return { ok: true };
  }

  deleteCards(ids) {
    const uniqueIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )];
    if (!uniqueIds.length) return { error: 'CARD_IDS_REQUIRED' };

    const selected = new Set(uniqueIds);
    const deleted = new Set();
    this.state.cards = this.state.cards.filter((card) => {
      if (!selected.has(card.id)) return true;
      deleted.add(card.id);
      return false;
    });
    const deletedIds = uniqueIds.filter((id) => deleted.has(id));
    const missingIds = uniqueIds.filter((id) => !deleted.has(id));
    if (deletedIds.length) this.save();

    return {
      ok: true,
      deletedCount: deletedIds.length,
      deletedIds,
      missingIds
    };
  }

  getCardField(id, field) {
    const normalizedField = String(field || '').trim().toLowerCase();
    if (!['number', 'exp', 'cvv'].includes(normalizedField)) {
      return { error: 'CARD_FIELD_INVALID' };
    }
    const card = this.state.cards.find((c) => c.id === id);
    if (!card) return { error: 'CARD_NOT_FOUND' };

    if (normalizedField === 'exp') {
      return card.exp
        ? { field: normalizedField, value: card.exp }
        : { error: 'CARD_SECRET_UNAVAILABLE' };
    }
    const value = decryptSecret(
      normalizedField === 'number' ? card.numberEnc : card.cvvEnc,
      this.masterKey
    );
    if (!value) return { error: 'CARD_SECRET_UNAVAILABLE' };
    return { field: normalizedField, value };
  }

  /**
   * 原子挑选并占用一张可用卡，生成完整上游 card payload（缺少账单字段时按目标国家自动生成）
   */
  acquireCardForOrder({ countryCode, groupTag = '', ownerGroupTag = '' }) {
    const now = Date.now();
    const targetCountry = String(countryCode || 'JP').toUpperCase();
    const wantedGroup = String(groupTag || '').trim();
    const ownerGroup = String(ownerGroupTag || '').trim();
    const exclusiveGroups = ownerGroup ? null : this.getExclusiveCardGroupTags();

    const eligible = this.state.cards.filter((c) => {
      if (c.status !== 'active') return false;
      const usedTotal = Number(c.usedCount || 0) + Number(c.inUseCount || 0);
      if (usedTotal >= 1) return false;
      if (ownerGroup) {
        if (c.groupTag !== ownerGroup) return false;
      } else if (wantedGroup) {
        if (c.groupTag !== wantedGroup) return false;
      } else if (exclusiveGroups && exclusiveGroups.size && c.groupTag && exclusiveGroups.has(c.groupTag)) {
        return false;
      }
      if (c.country !== 'ANY' && c.country !== targetCountry) return false;
      if (c.cooldownSec > 0 && c.lastUsedAt) {
        const elapsed = (now - new Date(c.lastUsedAt).getTime()) / 1000;
        if (elapsed < c.cooldownSec) return false;
      }
      return true;
    });

    if (!eligible.length) {
      return { error: 'NO_AVAILABLE_CARD' };
    }

    // 优先匹配指定国家的专属卡，其次匹配 ANY 通用卡
    const exactCountry = eligible.filter((c) => c.country === targetCountry);
    const pool = exactCountry.length ? exactCountry : eligible;

    const strategy = this.state.settings.cardStrategy || 'least_used';
    let chosen;
    if (strategy === 'fill_first') {
      pool.sort((a, b) => (b.usedCount - a.usedCount) || (a.createdAt || '').localeCompare(b.createdAt || ''));
      chosen = pool[0];
    } else if (strategy === 'round_robin') {
      const idx = (this.state.settings.cardRoundRobinIdx || 0) % pool.length;
      this.state.settings.cardRoundRobinIdx = idx + 1;
      chosen = pool[idx];
    } else {
      // least_used
      pool.sort((a, b) => ((a.usedCount + (a.inUseCount || 0)) - (b.usedCount + (b.inUseCount || 0)))
        || (a.lastUsedAt || '').localeCompare(b.lastUsedAt || ''));
      chosen = pool[0];
    }

    applyTaxFreeBillingBinding(chosen);
    const usedAt = nowIso();
    chosen.inUseCount = Number(chosen.inUseCount || 0) + 1;
    chosen.lastUsedAt = usedAt;
    chosen.updatedAt = usedAt;
    this.save();

    const rawNumber = decryptSecret(chosen.numberEnc, this.masterKey);
    const rawCvv = decryptSecret(chosen.cvvEnc, this.masterKey);

    return {
      cardId: chosen.id,
      masked: maskCardSummary(chosen),
      last4: chosen.last4 || String(rawNumber || '').replace(/\D+/g, '').slice(-4),
      payload: {
        number: rawNumber,
        exp: chosen.exp,
        cvv: rawCvv,
        holder: chosen.holder || generateCardholderName(),
        country: chosen.billingCountry,
        address1: chosen.address1,
        address2: chosen.address2,
        city: chosen.city,
        region: chosen.region,
        postal: chosen.postal,
        phone: chosen.phone
      }
    };
  }

  finalizeCardUsage(cardId, { succeeded, consumed = false, declined = false, errorNote = '' }) {
    const card = this.state.cards.find((c) => c.id === cardId);
    if (!card) return;
    const finishedAt = nowIso();
    card.inUseCount = Math.max(0, Number(card.inUseCount || 1) - 1);
    // consumed: 已发起或完成真实扣款，即使订阅最终失败也不能再次分配。
    const isConsumed = Boolean(succeeded || consumed);
    const shouldDecline = Boolean(declined && this.state.settings.autoDeclineCardOnPaymentDeclined);
    if (isConsumed) {
      card.usedCount = Number(card.usedCount || 0) + 1;
      card.maxUses = 1;
    }
    if (shouldDecline) {
      card.status = 'declined';
      card.lastError = errorNote || '上游反馈银行卡拒付/余额不足';
    } else if (isConsumed && card.usedCount >= 1) {
      card.status = 'disabled';
      card.lastError = succeeded ? '' : (errorNote || '已发起扣款但订阅未完成');
    }
    card.updatedAt = finishedAt;
    this.save();
  }

  // ---------------- CDKs ----------------
  _formatCdk(c) {
    const plan = this.getPlan(c.planId);
    const expired = Boolean(c.expiresAt && new Date(c.expiresAt).getTime() < Date.now());
    const effectiveStatus = c.status === 'unused' && expired ? 'expired' : c.status;
    return {
      ...c,
      effectiveStatus,
      planName: plan?.name || c.planName || '未知套餐',
      upstreamPlanId: plan?.upstreamPlanId || ''
    };
  }

  listCdks({ status = '', planId = '', q = '', limit = 300 } = {}) {
    const needle = String(q || '').trim().toLowerCase();
    return this.state.cdks
      .map((c) => this._formatCdk(c))
      .filter((c) => {
        if (status && c.effectiveStatus !== status) return false;
        if (planId && c.planId !== planId) return false;
        if (needle) {
          const hay = `${c.code} ${c.batchNote} ${c.usedEmail || ''} ${c.planName}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      })
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .slice(0, Math.max(1, Math.min(1000, Number(limit) || 300)));
  }

  getCdkByCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    const raw = this.state.cdks.find((c) => c.code === clean);
    return raw ? this._formatCdk(raw) : null;
  }

  getUnusedCdkCount(planId = null) {
    const now = Date.now();
    return this.state.cdks.filter((c) => {
      if (c.status !== 'unused') return false;
      if (planId && c.planId !== planId) return false;
      if (c.expiresAt && new Date(c.expiresAt).getTime() < now) return false;
      return true;
    }).length;
  }

  generateCdks({ count = 1, planId, prefix = 'GMN', countryOverride = '', batchNote = '', expiresAt = null, createdBy = 'admin' }) {
    const plan = this.getPlan(planId);
    if (!plan) return { error: 'PLAN_NOT_FOUND' };
    const n = Math.max(1, Math.min(500, Number(count) || 1));
    const safePrefix = String(prefix || 'GMN').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'GMN';
    const override = String(countryOverride || '').trim().toUpperCase();
    const existingSet = new Set(this.state.cdks.map((c) => c.code));
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const makeSegment = (len) => {
      let s = '';
      const bytes = crypto.randomBytes(len);
      for (let i = 0; i < len; i += 1) s += alphabet[bytes[i] % alphabet.length];
      return s;
    };

    const created = [];
    const ts = nowIso();
    for (let i = 0; i < n; i += 1) {
      let code;
      do {
        code = `${safePrefix}-${makeSegment(4)}-${makeSegment(4)}-${makeSegment(4)}`;
      } while (existingSet.has(code));
      existingSet.add(code);
      const record = {
        id: randomId('cdk'),
        code,
        planId: plan.id,
        planName: plan.name,
        countryOverride: /^[A-Z]{2}$/.test(override) ? override : '',
        status: 'unused',
        batchNote: String(batchNote || '').trim().slice(0, 100),
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        orderId: null,
        usedEmail: null,
        usedAt: null,
        createdBy,
        createdAt: ts,
        updatedAt: ts
      };
      this.state.cdks.push(record);
      created.push(this._formatCdk(record));
    }
    this.save();
    return { cdks: created };
  }

  updateCdk(id, patch = {}) {
    const cdk = this.state.cdks.find((c) => c.id === id);
    if (!cdk) return { error: 'CDK_NOT_FOUND' };
    if (patch.status === 'unused') {
      cdk.status = 'unused';
      cdk.orderId = null;
      cdk.usedEmail = null;
      cdk.usedAt = null;
    } else if (patch.status === 'disabled' && cdk.status !== 'used') {
      cdk.status = 'disabled';
    }
    if (typeof patch.batchNote === 'string') cdk.batchNote = patch.batchNote.trim();
    if (typeof patch.countryOverride === 'string') {
      const ov = patch.countryOverride.trim().toUpperCase();
      cdk.countryOverride = /^[A-Z]{2}$/.test(ov) ? ov : '';
    }
    cdk.updatedAt = nowIso();
    this.save();
    return { cdk: this._formatCdk(cdk) };
  }

  deleteCdk(id) {
    const idx = this.state.cdks.findIndex((c) => c.id === id);
    if (idx < 0) return { error: 'CDK_NOT_FOUND' };
    this.state.cdks.splice(idx, 1);
    this.save();
    return { ok: true };
  }

  lockCdk(cdkId, { orderId, email }) {
    const cdk = this.state.cdks.find((c) => c.id === cdkId);
    if (!cdk) return { error: 'CDK_NOT_FOUND' };
    if (cdk.status !== 'unused') return { error: 'CDK_NOT_AVAILABLE' };
    if (cdk.expiresAt && new Date(cdk.expiresAt).getTime() < Date.now()) {
      return { error: 'CDK_EXPIRED' };
    }
    cdk.status = 'locked';
    cdk.orderId = orderId;
    cdk.usedEmail = email || null;
    cdk.updatedAt = nowIso();
    this.save();
    return { cdk };
  }

  markCdkUsed(cdkId, { email }) {
    const cdk = this.state.cdks.find((c) => c.id === cdkId);
    if (!cdk) return;
    cdk.status = 'used';
    cdk.usedEmail = email || cdk.usedEmail;
    cdk.usedAt = nowIso();
    cdk.updatedAt = nowIso();
    this.save();
  }

  releaseCdk(cdkId) {
    const cdk = this.state.cdks.find((c) => c.id === cdkId);
    if (!cdk) return false;
    cdk.status = 'unused';
    cdk.orderId = null;
    cdk.usedEmail = null;
    cdk.usedAt = null;
    cdk.updatedAt = nowIso();
    this.save();
    return true;
  }

  // ---------------- Orders ----------------
  createOrder(record) {
    this.state.orders.unshift(record);
    this.save();
    return record;
  }

  getOrder(id) {
    return this.state.orders.find((o) => o.id === id || o.orderNo === id) || null;
  }

  getOrderByCdkCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    return this.state.orders.find((o) => o.cdkCode === clean) || null;
  }

  updateOrder(id, updater) {
    const order = this.state.orders.find((o) => o.id === id);
    if (!order) return null;
    if (typeof updater === 'function') updater(order);
    else Object.assign(order, updater);
    order.updatedAt = nowIso();
    this.save();
    return order;
  }

  listOrders({ status = '', country = '', ownerId = '', q = '', limit = 200 } = {}) {
    const needle = String(q || '').trim().toLowerCase();
    const targetOwner = String(ownerId || '').trim();
    return this.state.orders
      .filter((o) => {
        if (status && o.status !== status) return false;
        if (country && o.countryCode !== country.toUpperCase()) return false;
        if (targetOwner && (o.ownerId || 'admin') !== targetOwner) return false;
        if (needle) {
          const hay = `${o.orderNo} ${o.cdkCode} ${o.ownerName || ''} ${o.ownerId || ''} ${o.email || ''} ${o.planName} ${o.upstreamOrderId || ''} ${o.cardMasked || ''} ${o.boundCardLast4 || ''} ${o.serviceType || 'gemini'} ${o.orderMode || 'new'}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      })
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
  }

  deleteOrder(id) {
    const result = this.deleteOrders([id]);
    if (!result.deletedCount) return { error: 'ORDER_NOT_FOUND' };
    return { ok: true };
  }

  deleteOrders(ids) {
    const uniqueIds = [...new Set(
      (Array.isArray(ids) ? ids : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )];
    if (!uniqueIds.length) return { error: 'ORDER_IDS_REQUIRED' };

    const selected = new Set(uniqueIds);
    const deleted = new Set();
    this.state.orders = this.state.orders.filter((order) => {
      if (!selected.has(order.id)) return true;
      deleted.add(order.id);
      return false;
    });
    const deletedIds = uniqueIds.filter((id) => deleted.has(id));
    const missingIds = uniqueIds.filter((id) => !deleted.has(id));
    if (deletedIds.length) this.save();

    return {
      ok: true,
      deletedCount: deletedIds.length,
      deletedIds,
      missingIds
    };
  }

  // ---------------- TG Logs & Dashboard Stats ----------------
  appendTgLog(entry) {
    this.state.tgLogs.unshift({
      id: randomId('tg'),
      at: nowIso(),
      ...entry
    });
    if (this.state.tgLogs.length > 100) this.state.tgLogs.length = 100;
    this.save();
  }

  listTgLogs(limit = 30) {
    return this.state.tgLogs.slice(0, limit);
  }

  getDashboardStats() {
    const todayPrefix = nowIso().slice(0, 10);
    let ordersTotal = this.state.orders.length;
    let ordersToday = 0;
    let ordersSuccess = 0;
    let ordersRunning = 0;
    let ordersFailed = 0;
    for (const o of this.state.orders) {
      if ((o.createdAt || '').startsWith(todayPrefix)) ordersToday += 1;
      if (o.status === 'SUCCESS') ordersSuccess += 1;
      else if (o.status === 'RUNNING' || o.status === 'SUBMITTING' || o.status === 'PENDING') ordersRunning += 1;
      else if (o.status === 'FAILED') ordersFailed += 1;
    }
    const cdksUnused = this.getUnusedCdkCount();
    const cdksUsed = this.state.cdks.filter((c) => c.status === 'used').length;
    const cardStats = this.getCardStats();
    const activeCountries = this.state.countries.filter((c) => c.enabled).length;
    const activePlans = this.state.plans.filter((p) => p.enabled).length;
    const now = Date.now();
    const liveSessions = (this.state.adminSessions || []).filter((s) => s.expiresAt > now);
    const membersTotal = (this.state.users || []).length;
    const membersEnabled = (this.state.users || []).filter((u) => u.enabled !== false).length;
    const activeAdminSessions = liveSessions.filter((s) => (s.role || 'admin') === 'admin').length;
    const activeMemberSessions = liveSessions.filter((s) => s.role === 'member').length;
    return {
      ordersTotal,
      ordersToday,
      ordersSuccess,
      ordersRunning,
      ordersFailed,
      successRate: (ordersSuccess + ordersFailed) > 0
        ? Math.round((ordersSuccess / (ordersSuccess + ordersFailed)) * 100)
        : 100,
      cdksTotal: this.state.cdks.length,
      cdksUnused,
      cdksUsed,
      cardStats,
      activeCountries,
      activePlans,
      membersTotal,
      membersEnabled,
      activeAdminSessions,
      activeMemberSessions
    };
  }
}
