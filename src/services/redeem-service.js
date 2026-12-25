import crypto from 'node:crypto';
import { randomId } from '../utils/crypto.js';
import { parseManualCookies } from '../utils/cookies.js';
import { getOrderInspectionKind } from '../utils/novnc-inspect.js';

const FAKE_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net',
  'test.com', 'fake.com', 'invalid', 'localhost',
  'mailinator.com', 'guerrillamail.com', '10minutemail.com',
  'yopmail.com', 'tempmail.com', 'trashmail.com', 'sharklasers.com'
]);

const DEFAULT_MAX_EMAIL_FAILURES = 5;
const ORDER_PACING_DEFAULTS = Object.freeze({
  orderMaxConcurrent: 1,
  orderQueueGapMinSec: 8,
  orderQueueGapMaxSec: 20
});
// 上游会话位（session slot）有效期 30 分钟，过期后需要重新申请并重新推送账号
const SLOT_TTL_MS = 30 * 60 * 1000;
const SLOT_DEAD_UPSTREAM_ERRORS = new Set(['SESSION_EXPIRED', 'SESSION_NOT_FOUND', 'SESSION_TOKEN_INVALID']);
export const ACCOUNT_BILLING_PROFILE_EXISTS_CODE = 'ACCOUNT_BILLING_PROFILE_EXISTS';
export const ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE = '当前账号与系统账单地址不符，请手动关闭账单资料';

const EXISTING_BILLING_PROFILE_CODES = new Set([
  'REGION_LOCKED',
  'BILLING_PROFILE_EXISTS',
  'BILLING_PROFILE_ALREADY_EXISTS',
  'PAYMENT_PROFILE_EXISTS',
  'PAYMENT_PROFILE_ALREADY_EXISTS',
  'ACCOUNT_BILLING_PROFILE_EXISTS',
  'ACCOUNT_HAS_BILLING_PROFILE'
]);

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined && String(value).trim()) return String(value).trim();
  }
  return '';
}

// 上游在填卡/扣款前检测到账号已有支付资料时，统一转为终止信号，不允许继续确认付款。
export function isExistingBillingProfileFailure(payload, fallbackText = '') {
  const outcome = payload?.outcome || {};
  const workerResult = payload?.worker?.result || {};
  const codes = [
    payload?.errorCode,
    payload?.error,
    payload?.code,
    outcome.code,
    outcome.tag,
    workerResult.code,
    workerResult.error,
    workerResult.errorCode
  ].map((value) => String(value || '').trim().toUpperCase());
  if (codes.some((code) => EXISTING_BILLING_PROFILE_CODES.has(code))) return true;

  if (payload?.hasBillingProfile === true
    || payload?.billingProfileExists === true
    || payload?.existingBillingProfile === true
    || outcome.billingProfileExists === true
    || outcome.hasBillingProfile === true
    || workerResult.billingProfileExists === true
    || workerResult.hasBillingProfile === true) {
    return true;
  }

  const hay = firstNonEmpty(
    outcome.reason,
    outcome.detail,
    outcome.summary,
    workerResult.detail,
    workerResult.reason,
    payload?.errorMessage,
    payload?.message,
    payload?.detail,
    fallbackText
  );
  return /(?:账号|账户).{0,24}(?:已绑定|已经绑定|已有|(?<!不)存在).{0,16}(?:账单|付款|支付).{0,8}资料/i.test(hay)
    || /(?:billing|payment)\s+profile\s+(?:already\s+exists|already\s+bound)/i.test(hay)
    || /existing\s+(?:billing|payment)\s+profile/i.test(hay)
    || /account\s+(?:already\s+has|has)\s+(?:an?\s+)?(?:billing|payment)\s+profile/i.test(hay);
}

export function buildRegionLockPolicy({ useExistingCard = false, pauseOnRegionLock = true } = {}) {
  if (!useExistingCard) {
    // 卡池绑卡订单绝不允许对已有支付资料的账号继续提交卡片或付款。
    return { policy: 'reject', timeoutSec: undefined };
  }
  return pauseOnRegionLock
    ? { policy: 'confirm', timeoutSec: 600 }
    : { policy: 'auto', timeoutSec: undefined };
}

function billingProfileFailure() {
  return {
    state: 'FAILED',
    stage: ACCOUNT_BILLING_PROFILE_EXISTS_CODE,
    label: '账号已绑定账单资料',
    errorCode: ACCOUNT_BILLING_PROFILE_EXISTS_CODE,
    errorMessage: ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE,
    cardBound: false,
    chargeSubmitted: false,
    cardConsumed: false,
    retryable: false,
    billingProfileExists: true
  };
}

function normalizeSlotExpiresAt(value, fallbackMs) {
  if (value === null || value === undefined || value === '') return fallbackMs;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const numeric = Number(text);
    if (Number.isFinite(numeric)) {
      return numeric > 0 && numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function clampInteger(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function maskCdkCode(code) {
  const s = String(code || '').trim().toUpperCase();
  if (!s) return '';
  const parts = s.split('-');
  if (parts.length >= 3) {
    const head = parts[0];
    const tail = parts[parts.length - 1];
    const maskedMid = parts.slice(1, -1).map(() => '••••');
    return [head, ...maskedMid, tail].join('-');
  }
  if (s.length <= 8) return `${s.slice(0, 2)}••••${s.slice(-2)}`;
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function maskEmail(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 0) return s;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function isPlausibleAccountEmail(email) {
  const s = String(email || '').trim().toLowerCase();
  if (!s || s.length > 120) return false;
  if (!/^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{2,63}\.[a-z]{2,24}$/i.test(s)) return false;
  if (s.includes('..')) return false;
  const domain = s.split('@')[1] || '';
  if (FAKE_EMAIL_DOMAINS.has(domain)) return false;
  return true;
}

const DECLINE_PATTERNS = [
  /DECLIN/i,
  /INSUFFICIENT/i,
  /NO_REFUND_DECLINED/i,
  /NO_REFUND_INSUFFICIENT/i,
  /CARD_INVALID/i,
  /余额不足/,
  /拒付/,
  /扣款失败/,
  /付款方式无效/,
  /交易被拒绝/
];

function sanitizeCustomerReason(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  text = text
    .replace(/[（(]\s*不退(?:还)?次数\s*[）)]/g, '')
    .replace(/[，,。；;]?\s*(?:本次)?不退(?:还)?次数/g, '')
    .replace(/上游执行失败/g, '开通失败')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function computeDurationMs(order) {
  if (!order) return null;
  if (Number.isFinite(Number(order.durationMs)) && Number(order.durationMs) >= 0) {
    return Math.round(Number(order.durationMs));
  }
  const startMs = order.createdAt ? new Date(order.createdAt).getTime() : NaN;
  if (!Number.isFinite(startMs)) return null;
  const settled = ['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status);
  const endRaw = settled ? (order.finishedAt || order.updatedAt) : null;
  const endMs = endRaw ? new Date(endRaw).getTime() : Date.now();
  if (!Number.isFinite(endMs)) return null;
  return Math.max(0, Math.round(endMs - startMs));
}

function isPaymentDeclineError(upstreamOrder, errText = '') {
  const hay = [
    upstreamOrder?.refundPolicy,
    upstreamOrder?.error,
    upstreamOrder?.errorDetail,
    upstreamOrder?.outcome?.code,
    upstreamOrder?.outcome?.tag,
    upstreamOrder?.outcome?.reason,
    upstreamOrder?.outcome?.summary,
    upstreamOrder?.outcome?.detail,
    upstreamOrder?.worker?.result?.error,
    upstreamOrder?.worker?.result?.detail,
    upstreamOrder?.worker?.result?.subscribeError,
    upstreamOrder?.worker?.result?.subscribeDetail,
    errText
  ].filter(Boolean).join(' | ');
  return DECLINE_PATTERNS.some((re) => re.test(hay));
}

function upstreamOrderHasBoundCard(upstreamOrder) {
  if (!upstreamOrder) return false;
  const st = String(upstreamOrder.status || '').toUpperCase();
  if (st === 'SUBSCRIPTION_PENDING') return true;
  const explicit = upstreamOrder.cardBound
    ?? upstreamOrder.worker?.result?.cardBound
    ?? upstreamOrder.outcome?.cardBound;
  if (explicit === true) return true;
  const stage = String(upstreamOrder.worker?.stage || upstreamOrder.outcome?.stage || '').toUpperCase();
  return stage === 'SUBSCRIBE' || stage.startsWith('SUBSCRIBE_') || stage === 'CARD_BOUND';
}

function upstreamOrderHasCharge(upstreamOrder) {
  if (!upstreamOrder) return false;
  const submitted = upstreamOrder.outcome?.chargeSubmitted
    ?? upstreamOrder.chargeSubmitted
    ?? upstreamOrder.worker?.result?.chargeSubmitted;
  if (submitted === true) return true;
  const amount = Number(upstreamOrder.payment_amount ?? upstreamOrder.paymentAmount);
  return Number.isFinite(amount) && amount > 0;
}

export function classifyUpstreamOrder(upstreamOrder) {
  if (!upstreamOrder) return { state: 'RUNNING', stage: 'POLLING', label: '等待上游同步状态' };
  if (isExistingBillingProfileFailure(upstreamOrder)) {
    return {
      ...billingProfileFailure(),
      lockedRegion: upstreamOrder.outcome?.lockedRegion
        || upstreamOrder.lockedRegion
        || upstreamOrder.regionConfirm?.lockedRegion
        || null
    };
  }
  const st = String(upstreamOrder.status || '').toUpperCase();

  if (st === 'SUBSCRIPTION_ACTIVE') {
    return { state: 'SUCCESS', stage: 'SUBSCRIBED', label: '订阅开通成功' };
  }
  if (st === 'CANCELLED') {
    return { state: 'CANCELLED', stage: 'CANCELLED', label: '订单已取消', errorCode: 'CANCELLED', errorMessage: '订单已被取消' };
  }
  if (st === 'EXPIRED') {
    return { state: 'FAILED', stage: 'EXPIRED', label: '会话已过期', errorCode: 'EXPIRED', errorMessage: '授权会话已过期，请重新授权' };
  }
  const subStatus = upstreamOrder.worker?.subscription?.status;
  const subErr = upstreamOrder.worker?.result?.subscribeError
    || (subStatus && subStatus !== 'ACTIVE' && subStatus !== 'PENDING_ADAPTER' && subStatus !== 'PENDING_SUBSCRIBE' ? subStatus : null);

  if (st === 'FAILED' || (st === 'SUBSCRIPTION_PENDING' && subErr)) {
    const outcomeCode = upstreamOrder.outcome?.code || '';
    const outcomeTag = upstreamOrder.outcome?.tag || '';
    const lockedRegion = upstreamOrder.outcome?.lockedRegion || null;
    if (outcomeCode === 'REGION_LOCKED' || outcomeTag === 'REGION_LOCKED') {
      const msg = lockedRegion
        ? `账号付款资料锁定在 ${lockedRegion}，不在允许的地区白名单内，请关闭付款资料或更换谷歌账号后重试`
        : '账号付款资料锁区不在允许的地区白名单内，请关闭付款资料或更换谷歌账号后重试';
      return {
        state: 'FAILED',
        stage: 'REGION_LOCKED',
        label: lockedRegion ? `账号锁区（${lockedRegion}）` : '账号锁区不在白名单内',
        errorCode: 'REGION_LOCKED',
        errorMessage: msg,
        lockedRegion
      };
    }
    const rawDetail = upstreamOrder.outcome?.reason
      || upstreamOrder.outcome?.detail
      || upstreamOrder.outcome?.summary
      || upstreamOrder.worker?.result?.subscribeDetail
      || upstreamOrder.worker?.result?.detail
      || upstreamOrder.worker?.error
      || outcomeTag
      || subErr
      || '开通失败';
    const cleanDetail = sanitizeCustomerReason(rawDetail) || '开通失败';
    const cardBound = upstreamOrderHasBoundCard(upstreamOrder);
    const boundPending = st === 'SUBSCRIPTION_PENDING';
    const chargeSubmitted = upstreamOrderHasCharge(upstreamOrder);
    const declined = isPaymentDeclineError(upstreamOrder, cleanDetail);
    let reason = cleanDetail;
    if (cardBound && chargeSubmitted) {
      reason = `已发起扣款但订阅未完成：${cleanDetail}`;
    } else if (cardBound && !declined) {
      reason = `订阅未完成（本次未扣款，卡片保持可用）：${cleanDetail}`;
    }
    return {
      state: 'FAILED',
      stage: 'FAILED',
      label: upstreamOrder.display?.label || '开通失败',
      errorCode: upstreamOrder.outcome?.code || outcomeTag || subErr || 'ORDER_FAILED',
      errorMessage: reason,
      cardBound,
      chargeSubmitted,
      cardConsumed: cardBound && chargeSubmitted,
      retryable: boundPending,
      lockedRegion
    };
  }

  if (st === 'AWAITING_LOGIN') {
    return {
      state: 'RUNNING',
      stage: 'AWAITING_LOGIN',
      label: '等待完成 Google 云端免插件登录（完成登录后将继续开通订阅流程）'
    };
  }
  if (st === 'AWAITING_REGION_CONFIRM') {
    const rc = upstreamOrder.regionConfirm || null;
    const lockedRegion = rc?.lockedRegion || upstreamOrder.lockedRegion || upstreamOrder.outcome?.lockedRegion || null;
    return {
      state: 'RUNNING',
      stage: 'AWAITING_REGION_CONFIRM',
      label: lockedRegion
        ? `账号支付资料锁定在 ${lockedRegion}，已卡单等待管理员确认是否按锁定地区继续付款`
        : '账号支付资料锁区，已卡单等待管理员确认是否继续付款',
      lockedRegion,
      regionConfirm: rc
    };
  }
  if (st === 'AWAITING_3DS') {
    return {
      state: 'RUNNING',
      stage: 'AWAITING_3DS',
      label: '发卡行触发 3DS 安全验证，请打开人工验证工作台完成付款验证',
      threeDs: upstreamOrder.threeDs || null
    };
  }
  if (st === 'SUBSCRIPTION_PENDING') {
    return {
      state: 'RUNNING',
      stage: 'SUBSCRIPTION_PENDING',
      label: upstreamOrder.display?.label || '卡已绑定，等待订阅生效'
    };
  }

  return {
    state: 'RUNNING',
    stage: upstreamOrder.display?.phase || upstreamOrder.worker?.stage || st,
    label: upstreamOrder.display?.label || '正在处理账号与绑卡订阅...'
  };
}

function extractUpstreamCardLast4(upstreamOrder) {
  if (!upstreamOrder || typeof upstreamOrder !== 'object') return '';
  const raw = upstreamOrder.cardLast4
    || upstreamOrder.card_last4
    || upstreamOrder.worker?.result?.cardLast4
    || upstreamOrder.worker?.cardLast4
    || upstreamOrder.result?.cardLast4
    || upstreamOrder.outcome?.cardLast4
    || '';
  const digits = String(raw).replace(/\D+/g, '');
  return digits.length >= 4 ? digits.slice(-4) : '';
}

function classifyGptUpstreamOrder(upstreamOrder) {
  if (!upstreamOrder || typeof upstreamOrder !== 'object') {
    return { state: 'RUNNING', stage: 'POLLING', label: '正在同步 GPT 上游状态...' };
  }
  const st = String(upstreamOrder.status || upstreamOrder.state || '').trim().toLowerCase();
  if (st === 'succeeded' || st === 'success' || st === 'completed' || st === 'active') {
    return { state: 'SUCCESS', stage: 'SUBSCRIBED', label: 'ChatGPT 订阅已成功开通' };
  }
  if (st === 'failed' || st === 'error' || st === 'cancelled' || st === 'canceled' || st === 'timeout') {
    const msg = upstreamOrder.errorMessage
      || upstreamOrder.message
      || upstreamOrder.reason
      || upstreamOrder.error
      || 'GPT 上游订阅执行失败';
    return {
      state: st === 'cancelled' || st === 'canceled' ? 'CANCELLED' : 'FAILED',
      stage: st.toUpperCase(),
      label: st === 'cancelled' || st === 'canceled' ? '订单已取消' : '开通失败',
      errorCode: String(upstreamOrder.code || upstreamOrder.errorCode || st.toUpperCase()),
      errorMessage: String(msg)
    };
  }
  if (st === 'queued' || st === 'pending') {
    return { state: 'RUNNING', stage: 'QUEUED', label: '已进入 GPT 上游队列排队中...' };
  }
  return {
    state: 'RUNNING',
    stage: 'PROCESSING',
    label: upstreamOrder.stageLabel || upstreamOrder.detail || '正在执行 ChatGPT 订阅结算...'
  };
}

function parseJwtPayload(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return null;
  if (parts[0].length < 10 || parts[1].length < 20 || parts[2].length < 20) return null;
  if (!parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const json = Buffer.from(`${b64}${pad}`, 'base64').toString('utf8');
    const obj = JSON.parse(json);
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : null;
  } catch {
    return null;
  }
}

function parseGptSessionInput(rawSession) {
  let obj = rawSession;
  if (typeof obj === 'string') {
    const text = obj.trim();
    if (!text) return { error: 'GPT_SESSION_REQUIRED', message: '请粘贴 ChatGPT Session JSON' };
    try {
      obj = JSON.parse(text);
    } catch {
      return { error: 'GPT_SESSION_INVALID_JSON', message: 'ChatGPT Session 不是合法的 JSON 格式，请从 chatgpt.com/api/auth/session 复制完整内容' };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { error: 'GPT_SESSION_INVALID', message: 'ChatGPT Session 格式无效，请粘贴完整的 JSON 对象' };
  }
  const accessToken = String(obj.accessToken || '').trim();
  const sessionToken = String(obj.sessionToken || '').trim();
  if (!accessToken && !sessionToken) {
    return { error: 'GPT_SESSION_TOKEN_MISSING', message: 'Session JSON 中缺少 accessToken 或 sessionToken，请确认已登录 chatgpt.com 后再复制' };
  }
  let jwtPayload = null;
  if (accessToken) {
    jwtPayload = parseJwtPayload(accessToken);
    if (!jwtPayload) {
      return { error: 'GPT_SESSION_INVALID_TOKEN', message: 'accessToken 格式无效（非标准 JWT），请重新从 chatgpt.com/api/auth/session 复制完整内容' };
    }
    if (Number.isFinite(Number(jwtPayload.exp)) && Number(jwtPayload.exp) * 1000 <= Date.now()) {
      return { error: 'GPT_SESSION_EXPIRED', message: 'ChatGPT Session 已过期，请刷新 chatgpt.com 后重新获取最新 Session JSON' };
    }
  } else if (sessionToken.length < 64 || /\s/.test(sessionToken)) {
    return { error: 'GPT_SESSION_INVALID_TOKEN', message: 'sessionToken 长度或格式无效，请从 chatgpt.com/api/auth/session 复制完整内容' };
  }
  const jwtEmail = String(
    jwtPayload?.['https://api.openai.com/profile']?.email
    || jwtPayload?.email
    || ''
  ).trim().toLowerCase();
  const email = String(obj.user?.email || obj.email || jwtEmail || '').trim().toLowerCase();
  if (!isPlausibleAccountEmail(email)) {
    return { error: 'INVALID_EMAIL', message: 'Session 中缺少真实有效的 ChatGPT 账号邮箱（已拦截伪造/临时邮箱）' };
  }
  return { session: obj, email };
}

function generateOrderNo(serviceType = 'gemini') {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const rnd = crypto.randomBytes(6).toString('hex').toUpperCase();
  return `${serviceType === 'gpt' ? 'GP' : 'GM'}${ymd}${rnd}`;
}

export class RedeemService {
  constructor({ db, upstream, gptUpstream = null, telegram }) {
    this.db = db;
    this.upstream = upstream;
    this.gptUpstream = gptUpstream;
    this.telegram = telegram;
    // 临时会话槽位：内存索引 + 加密持久化，避免部署/重启后已授权的会话位立即丢失。
    // 这里不保存 Cookie；仅短暂保存上游会话位映射，随 30 分钟 TTL 自动清理。
    this.slots = this._restoreSlots();
    this.cloudLoginRelays = new Map();
    this._cloudStatusCache = { at: 0, value: null };
    this.pollers = new Map();
    this._lastLookupSync = new Map();
    this._submittingKeys = new Set();
    this._orderGate = { active: 0, queue: [], lastDispatchAt: 0, nextDispatchAt: 0, timer: null };
    this._cleanupTimer = setInterval(() => this._cleanupSlots(), 60_000);
    this._cleanupTimer.unref?.();
  }

  _restoreSlots() {
    const restored = new Map();
    if (typeof this.db.listSessionSlots !== 'function') return restored;
    const now = Date.now();
    let rows = [];
    try {
      rows = this.db.listSessionSlots();
    } catch {
      rows = [];
    }
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || !row.id || !row.upstreamSessionId || !row.upstreamSessionToken) continue;
      const expiresAt = Number(row.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
      restored.set(row.id, {
        id: row.id,
        ownerId: row.ownerId || 'admin',
        sessionId: row.sessionId || '',
        planId: row.planId || '',
        upstreamSessionId: row.upstreamSessionId,
        upstreamSessionToken: row.upstreamSessionToken,
        pushUrl: row.pushUrl || '',
        email: row.email || null,
        hasSession: Boolean(row.hasSession),
        expiresAt
      });
    }
    if (typeof this.db.pruneSessionSlots === 'function') {
      try {
        this.db.pruneSessionSlots(now);
      } catch {
        // Best-effort cleanup; a damaged legacy row must not prevent the service from starting.
      }
    }
    return restored;
  }

  _persistSlot(slot) {
    if (!slot || typeof this.db.upsertSessionSlot !== 'function') return;
    try {
      this.db.upsertSessionSlot(slot);
    } catch {
      // Persistence is a recovery aid; keep serving from memory if the disk write fails.
    }
  }

  _deleteSlot(slotId) {
    this.slots.delete(slotId);
    if (typeof this.db.deleteSessionSlot !== 'function') return;
    try {
      this.db.deleteSessionSlot(slotId);
    } catch {
      // Ignore persistence cleanup errors after the in-memory invalidation.
    }
  }

  _getOrderPacing() {
    const s = this.db.getRawSettings() || {};
    const orderQueueGapMinSec = clampInteger(s.orderQueueGapMinSec, 0, 120, ORDER_PACING_DEFAULTS.orderQueueGapMinSec);
    const orderQueueGapMaxSec = clampInteger(
      s.orderQueueGapMaxSec,
      orderQueueGapMinSec,
      180,
      Math.max(orderQueueGapMinSec, ORDER_PACING_DEFAULTS.orderQueueGapMaxSec)
    );
    return {
      orderMaxConcurrent: clampInteger(s.orderMaxConcurrent, 1, 4, ORDER_PACING_DEFAULTS.orderMaxConcurrent),
      orderQueueGapMinSec,
      orderQueueGapMaxSec
    };
  }

  // 低风控节奏：全局并发上限 + 相邻两次建单之间的随机间隔。
  // 队列按 FIFO 放行；间隔在真正放行时重新采样，避免并发 > 1 时两单同时发出。
  _acquireOrderExecutionPermit(pacing = this._getOrderPacing()) {
    const gate = this._orderGate;
    return new Promise((resolve) => {
      gate.queue.push({ pacing, resolve });
      this._drainOrderGate();
    });
  }

  _drainOrderGate() {
    const gate = this._orderGate;
    if (gate.timer) return;
    while (gate.queue.length > 0) {
      const head = gate.queue[0];
      if (gate.active >= head.pacing.orderMaxConcurrent) return;
      const now = Date.now();
      if (!gate.nextDispatchAt) {
        const minMs = head.pacing.orderQueueGapMinSec * 1000;
        const maxMs = head.pacing.orderQueueGapMaxSec * 1000;
        const gapMs = maxMs > minMs
          ? minMs + Math.floor(Math.random() * (maxMs - minMs + 1))
          : minMs;
        gate.nextDispatchAt = now + gapMs;
      }
      const wait = gate.nextDispatchAt - now;
      if (wait > 0) {
        gate.timer = setTimeout(() => {
          gate.timer = null;
          this._drainOrderGate();
        }, wait);
        gate.timer.unref?.();
        return;
      }
      gate.queue.shift();
      gate.active += 1;
      gate.lastDispatchAt = now;
      gate.nextDispatchAt = 0;
      let released = false;
      head.resolve(() => {
        if (released) return;
        released = true;
        gate.active = Math.max(0, gate.active - 1);
        this._drainOrderGate();
      });
    }
  }

  // 全局建单队列 → 执行回调（回调返回前持有并发许可）。
  async _withOrderPacing(fn) {
    const pacing = this._getOrderPacing();
    const release = await this._acquireOrderExecutionPermit(pacing);
    try {
      return await fn(pacing);
    } finally {
      release();
    }
  }

  resumePendingOrders() {
    // 清理上次进程异常退出残留的未建单 SUBMITTING 孤儿订单并释放卡片占用
    const orphans = (this.db.state.orders || []).filter((o) => o.status === 'SUBMITTING' && !o.upstreamOrderId);
    for (const orphan of orphans) {
      if (orphan.cardId) {
        this.db.finalizeCardUsage(orphan.cardId, {
          succeeded: false,
          declined: false,
          errorNote: 'SERVER_RESTART_INTERRUPTED'
        });
      }
      this.db.updateOrder(orphan.id, (o) => {
        o.status = 'FAILED';
        o.stage = 'SUBMIT_FAILED';
        o.stageLabel = '服务重启中断，未成功提交上游';
        o.errorCode = 'SERVER_RESTART_INTERRUPTED';
        o.errorMessage = '服务重启导致提交中断，请重新发起开通';
        o.finishedAt = new Date().toISOString();
        o.events.push({ at: o.finishedAt, stage: 'ERROR', detail: o.errorMessage });
      });
    }
    if (typeof this.db.reconcileCardInUseCounts === 'function') {
      this.db.reconcileCardInUseCounts();
    }
    const active = this.db.listOrders({ limit: 200 })
      .filter((o) => (o.status === 'RUNNING' || o.status === 'SUBMITTING') && o.upstreamOrderId);
    for (const order of active) {
      this._startPolling(order.id);
    }
  }

  _cleanupSlots() {
    const now = Date.now();
    for (const [id, slot] of this.slots.entries()) {
      if (slot.expiresAt <= now) this._deleteSlot(id);
    }
    for (const [orderNo, relay] of this.cloudLoginRelays.entries()) {
      if (!relay || relay.expiresAt <= now) this.cloudLoginRelays.delete(orderNo);
    }
  }

  async getCloudLoginPublicStatus({ forceRefresh = false } = {}) {
    const settings = this.db.getRawSettings();
    if (!settings.cloudLoginEnabled) {
      return {
        enabled: false,
        available: false,
        onlineNodes: 0,
        freeLoginSlots: 0,
        maxConcurrentLogins: 0,
        timeoutSec: 180
      };
    }
    const nowMs = Date.now();
    if (!forceRefresh && this._cloudStatusCache.value && (nowMs - this._cloudStatusCache.at) < 8000) {
      return this._cloudStatusCache.value;
    }
    const res = await this.upstream.getCloudLoginStatus().catch(() => ({ ok: false }));
    const st = res?.ok && res.status && typeof res.status === 'object' ? res.status : null;
    const onlineNodes = Number(st?.onlineNodes || 0);
    const freeLoginSlots = Number(st?.freeLoginSlots || 0);
    const maxConcurrentLogins = Number(st?.maxConcurrentLogins || 0);
    const authorized = Boolean(st?.authorized);
    const upstreamEnabled = Boolean(st?.enabled);
    const out = {
      enabled: true,
      available: Boolean(authorized && upstreamEnabled && onlineNodes > 0 && freeLoginSlots > 0),
      authorized,
      upstreamEnabled,
      onlineNodes,
      freeLoginSlots,
      maxConcurrentLogins,
      timeoutSec: Number(st?.timeoutSec || 180)
    };
    this._cloudStatusCache = { at: nowMs, value: out };
    return out;
  }

  getCloudLoginRelayTarget(orderNo, watchToken, { ownerId = null } = {}) {
    const key = String(orderNo || '').trim().toUpperCase();
    const rawTok = String(watchToken || '').trim();
    if (!key || !rawTok) return null;
    const relay = this.cloudLoginRelays.get(key);
    if (!relay || relay.expiresAt <= Date.now()) {
      if (relay) this.cloudLoginRelays.delete(key);
      return null;
    }
    if (ownerId && relay.ownerId && relay.ownerId !== ownerId) {
      return null;
    }
    const providedHash = Buffer.from(crypto.createHash('sha256').update(rawTok).digest('hex'), 'utf8');
    const expectedHash = Buffer.from(String(relay.watchTokenHash || ''), 'utf8');
    if (!expectedHash.length || providedHash.length !== expectedHash.length) return null;
    if (!crypto.timingSafeEqual(providedHash, expectedHash)) return null;
    return relay;
  }

  _resolveOwner(owner) {
    if (owner && typeof owner === 'object') {
      const id = String(owner.id || owner.userId || 'admin').trim() || 'admin';
      const role = owner.role === 'member' || id !== 'admin' ? 'member' : 'admin';
      const displayName = String(owner.displayName || owner.name || owner.username || (role === 'admin' ? 'admin' : id)).trim();
      return {
        id,
        role,
        username: String(owner.username || displayName).trim(),
        displayName,
        cardGroupTag: String(owner.cardGroupTag || '').trim()
      };
    }
    const admin = this.db.getAdminProfile?.();
    const name = admin?.username || 'admin';
    return { id: 'admin', role: 'admin', username: name, displayName: name, cardGroupTag: '' };
  }

  _cardPoolEmptyMessage(actor) {
    if (actor?.role === 'admin') {
      return '当前地区暂无可用支付卡库存，请先前往后台「卡池管理」补充卡片后重试';
    }
    return '当前地区暂无可用支付卡库存，请联系管理员补充卡片后重试';
  }

  // 1. CDK 功能已禁用（当前为个人登录后直用模式）
  verifyCdk() {
    return {
      ok: false,
      error: 'CDK_DISABLED',
      message: 'CDK 功能已禁用，当前为个人直用模式，登录后直接选择套餐开通即可'
    };
  }

  _countEmailFailures(email) {
    const target = String(email || '').trim().toLowerCase();
    if (!target) return 0;
    return (this.db.state.orders || []).filter((o) => (
      o.status === 'FAILED'
      && String(o.email || '').trim().toLowerCase() === target
      && o.errorCode !== 'CARD_POOL_EMPTY'
      && o.errorCode !== 'CANCELLED_BY_ADMIN'
      && o.errorCode !== ACCOUNT_BILLING_PROFILE_EXISTS_CODE
    )).length;
  }

  _hasActiveOrderForEmail(email) {
    const target = String(email || '').trim().toLowerCase();
    if (!target) return false;
    return (this.db.state.orders || []).some((o) => (
      ['SUBMITTING', 'RUNNING'].includes(o.status)
      && String(o.email || '').trim().toLowerCase() === target
    ));
  }

  _getMaxEmailFailures() {
    const raw = Number(this.db.getRawSettings().maxEmailFailures);
    return Number.isFinite(raw) ? Math.min(100, Math.max(2, Math.round(raw))) : DEFAULT_MAX_EMAIL_FAILURES;
  }

  // 2. 为本次开通申请会话位（给前端插件一键推送或手动粘贴 Cookie）
  async createRedeemSlot({ planId = '', ownerId = 'admin', sessionId = '', forceNew = false } = {}) {
    const cleanPlanId = String(planId || '').trim();
    const cleanOwnerId = String(ownerId || 'admin').trim() || 'admin';
    const cleanSessionId = String(sessionId || '').trim();
    if (cleanPlanId) {
      const plan = this.db.getPlan(cleanPlanId);
      if (!plan || !plan.enabled) {
        return { ok: false, error: 'PLAN_UNAVAILABLE', message: '所选套餐不存在或已停用' };
      }
      if ((plan.serviceType || 'gemini') === 'gpt') {
        return { ok: false, error: 'PLAN_SLOT_NOT_NEEDED', message: 'ChatGPT 套餐无需申请 Google 扩展会话位' };
      }
    }
    const nowMs = Date.now();
    // 仅清理当前用户同一登录会话下同套餐旧的未提交槽位，严格避免多人或多设备互删会话槽；
    // 已经完成授权的会话位直接复用，避免多标签页 / 重复进入时互相覆盖导致「已就绪却提示过期」。
    for (const [existingId, existingSlot] of this.slots.entries()) {
      const sameOwner = (existingSlot.ownerId || 'admin') === cleanOwnerId;
      const sameSession = !cleanSessionId || !existingSlot.sessionId || existingSlot.sessionId === cleanSessionId;
      const samePlan = !cleanPlanId || existingSlot.planId === cleanPlanId;
      if (existingSlot.submitting || !sameOwner || !sameSession || !samePlan) continue;
      if (!forceNew && existingSlot.expiresAt > nowMs && existingSlot.hasSession) {
        return { ok: true, reused: true, slot: this._slotClientView(existingSlot, { includeSecret: true }) };
      }
      this._deleteSlot(existingId);
    }
    const upstreamSlot = await this.upstream.createSessionSlot();
    if (!upstreamSlot.ok) {
      return { ok: false, error: upstreamSlot.error, message: upstreamSlot.detail || '向上游申请会话位失败' };
    }
    const localSlotId = randomId('slot');
    const slotRecord = {
      id: localSlotId,
      ownerId: cleanOwnerId,
      sessionId: cleanSessionId,
      planId: cleanPlanId,
      upstreamSessionId: upstreamSlot.sessionId,
      upstreamSessionToken: upstreamSlot.sessionToken,
      pushUrl: upstreamSlot.pushUrl,
      email: null,
      hasSession: false,
      expiresAt: normalizeSlotExpiresAt(upstreamSlot.expiresAt, Date.now() + SLOT_TTL_MS)
    };
    this.slots.set(localSlotId, slotRecord);
    this._persistSlot(slotRecord);
    return {
      ok: true,
      slot: this._slotClientView(slotRecord, { includeSecret: true })
    };
  }

  _slotClientView(slot, { includeSecret = false } = {}) {
    const view = {
      id: slot.id,
      expiresAt: slot.expiresAt,
      remainingSec: Math.max(0, Math.ceil((slot.expiresAt - Date.now()) / 1000)),
      hasSession: Boolean(slot.hasSession),
      email: slot.email || null
    };
    if (includeSecret) {
      view.sessionId = slot.upstreamSessionId;
      view.sessionToken = slot.upstreamSessionToken;
    }
    return view;
  }

  // 3. 手动粘贴 Cookie 写入会话位
  async uploadManualCookies({ slotId, ownerId = 'admin', email, rawCookies }) {
    const slot = this.slots.get(slotId);
    if (!slot || slot.expiresAt <= Date.now()) {
      if (slot) this._deleteSlot(slotId);
      return { ok: false, error: 'SLOT_EXPIRED', message: '当前授权会话已过期（会话位有效期为 30 分钟），请重新授权 Google 账号' };
    }
    if (ownerId && (slot.ownerId || 'admin') !== ownerId) {
      return { ok: false, error: 'SLOT_FORBIDDEN', message: '无权操作他人的授权会话，请刷新页面重新开始' };
    }
    const parsed = parseManualCookies(rawCookies);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, message: parsed.message };
    }
    const finalEmail = String(email || parsed.email || '').trim().toLowerCase();
    if (!isPlausibleAccountEmail(finalEmail)) {
      return { ok: false, error: 'INVALID_EMAIL', message: '请输入真实有效的 Google 账号邮箱（拒绝临时邮箱或伪造格式）' };
    }
    const maxEmailFailures = this._getMaxEmailFailures();
    if (this._countEmailFailures(finalEmail) >= maxEmailFailures) {
      return {
        ok: false,
        error: 'EMAIL_FAIL_LIMIT_REACHED',
        message: `该账号（${finalEmail}）已累计失败 ${maxEmailFailures} 次，已暂停提交以防异常刷单，请更换正常账号或联系客服`
      };
    }

    const pushed = await this.upstream.pushSessionCookies({
      sessionId: slot.upstreamSessionId,
      sessionToken: slot.upstreamSessionToken,
      email: finalEmail,
      cookies: parsed.cookies,
      userAgent: parsed.userAgent
    });
    if (!pushed.ok) {
      return { ok: false, error: pushed.error, message: pushed.detail || '向服务推送 Cookie 失败' };
    }
    slot.hasSession = true;
    slot.email = finalEmail;
    this._persistSlot(slot);
    return { ok: true, hasSession: true, email: finalEmail, cookieCount: parsed.cookies.length };
  }

  // 4. 查询会话位是否已收到扩展推送
  async getSlotStatus(slotId, { ownerId = null } = {}) {
    const slot = this.slots.get(slotId);
    if (!slot) {
      return { ok: false, error: 'SLOT_EXPIRED', message: '授权会话已过期，请重新授权 Google 账号' };
    }
    if (slot.expiresAt <= Date.now()) {
      this._deleteSlot(slotId);
      return { ok: false, error: 'SLOT_EXPIRED', message: '授权会话已过期（会话位有效期为 30 分钟），请重新授权 Google 账号' };
    }
    if (ownerId && (slot.ownerId || 'admin') !== ownerId) {
      return { ok: false, error: 'SLOT_FORBIDDEN', message: '无权查询他人的授权会话' };
    }
    if (slot.hasSession) {
      return { ok: true, ...this._slotClientView(slot) };
    }
    if (slot.upstreamSessionId) {
      const st = await this.upstream.getSessionStatus({
        sessionId: slot.upstreamSessionId,
        sessionToken: slot.upstreamSessionToken
      });
      if (!st.ok) {
        const upstreamError = String(st.error || '').toUpperCase();
        if ([404, 410].includes(Number(st.status)) || SLOT_DEAD_UPSTREAM_ERRORS.has(upstreamError)) {
          this._deleteSlot(slotId);
          return { ok: false, error: 'SLOT_EXPIRED', message: '授权会话已失效（会话位过期或已被消费），请重新授权 Google 账号' };
        }
        return { ok: false, error: st.error, message: st.detail || '查询会话状态失败' };
      }
      if (st.data?.hasSession || st.session?.hasSession || st.session?.email) {
        slot.hasSession = true;
        slot.email = st.session?.email || null;
        this._persistSlot(slot);
      }
      return { ok: true, ...this._slotClientView(slot) };
    }
    return { ok: true, ...this._slotClientView(slot) };
  }

  // 5. 提交开通单（个人直用模式，无需 CDK）：支持 Gemini（新购/升级年付/升级Ultra，兼容插件/Cookie 与云端免插件直登）与 ChatGPT 订阅
  async submitRedemption({ planId, slotId, authMode, countryCode, useExistingCard, cardLast4, gptSession, owner = null }) {
    const settings = this.db.getRawSettings();
    if (settings.maintenanceMode) {
      return { ok: false, error: 'MAINTENANCE_MODE', message: settings.maintenanceMessage || '系统维护中' };
    }

    const actor = this._resolveOwner(owner);
    const preQuota = this.db.checkMemberQuota(actor.id);
    if (!preQuota.ok) {
      return { ok: false, error: preQuota.error, message: preQuota.message };
    }

    const cleanPlanId = String(planId || '').trim();
    if (!cleanPlanId) {
      return { ok: false, error: 'PLAN_REQUIRED', message: '请先选择要开通的订阅套餐' };
    }
    const plan = this.db.getPlan(cleanPlanId);
    if (!plan || !plan.enabled) {
      return { ok: false, error: 'PLAN_UNAVAILABLE', message: '所选套餐不存在或已停用' };
    }

    if ((plan.serviceType || 'gemini') === 'gpt') {
      const lockKey = `gpt:${actor.id}:${plan.id}`;
      if (this._submittingKeys.has(lockKey)) {
        return { ok: false, error: 'SLOT_BUSY', message: '当前套餐正在提交处理中，请勿重复点击' };
      }
      this._submittingKeys.add(lockKey);
      try {
        return await this._submitGptRedemption({
          plan,
          countryCode,
          gptSession,
          settings,
          owner: actor
        });
      } finally {
        this._submittingKeys.delete(lockKey);
      }
    }

    const useCloudLogin = String(authMode || '').trim().toLowerCase() === 'cloud_login';
    if (useCloudLogin) {
      if (!settings.cloudLoginEnabled) {
        return { ok: false, error: 'CLOUD_LOGIN_DISABLED', message: '站点暂未开启云端免插件直登通道，请使用浏览器扩展授权' };
      }
      const lockKey = `cloud:${actor.id}:${plan.id}`;
      if (this._submittingKeys.has(lockKey)) {
        return { ok: false, error: 'SLOT_BUSY', message: '当前云端登录请求正在提交中，请勿重复点击' };
      }
      this._submittingKeys.add(lockKey);
      try {
        return await this._submitCloudLoginRedemption({
          plan,
          countryCode,
          useExistingCard,
          cardLast4,
          settings,
          owner: actor
        });
      } finally {
        this._submittingKeys.delete(lockKey);
      }
    }

    const slot = this.slots.get(slotId);
    if (!slot || slot.expiresAt <= Date.now()) {
      if (slot) this._deleteSlot(slotId);
      return { ok: false, error: 'SLOT_EXPIRED', message: '授权会话已过期（会话位有效期为 30 分钟），请重新授权 Google 账号' };
    }
    if ((slot.ownerId || 'admin') !== actor.id) {
      return { ok: false, error: 'SLOT_FORBIDDEN', message: '无权使用他人的授权会话，请刷新页面重新授权' };
    }
    if (slot.planId && cleanPlanId !== slot.planId) {
      return { ok: false, error: 'SLOT_PLAN_MISMATCH', message: '授权会话位与当前套餐不匹配，请返回重新进入授权步骤' };
    }
    if (slot.submitting) {
      return { ok: false, error: 'SLOT_BUSY', message: '当前开通请求正在提交中，请勿重复点击' };
    }
    slot.submitting = true;
    let releaseOrderPermit = null;

    try {
      // 若前端扩展刚推完，最后再同步一次会话状态确认
      if (!slot.hasSession) {
        const sync = await this.getSlotStatus(slotId, { ownerId: actor.id });
        if (!sync.ok && sync.error === 'SLOT_EXPIRED') {
          slot.submitting = false;
          return { ok: false, error: 'SLOT_EXPIRED', message: sync.message };
        }
      }
      if (!slot.hasSession) {
        slot.submitting = false;
        return { ok: false, error: 'SESSION_NOT_READY', message: '尚未接收到 Google 登录态，请先完成插件授权或粘贴 Cookie' };
      }
      if (slot.email && !isPlausibleAccountEmail(slot.email)) {
        slot.submitting = false;
        return { ok: false, error: 'INVALID_EMAIL', message: '授权账号邮箱格式无效，请重新使用真实 Google 账号授权' };
      }
      if (slot.email && this._hasActiveOrderForEmail(slot.email)) {
        slot.submitting = false;
        return {
          ok: false,
          error: 'EMAIL_ORDER_IN_PROGRESS',
          message: `该账号（${slot.email}）已有正在处理中的订单，请等待当前订单完成后再提交`
        };
      }
      const maxEmailFailures = this._getMaxEmailFailures();
      if (slot.email && this._countEmailFailures(slot.email) >= maxEmailFailures) {
        slot.submitting = false;
        return {
          ok: false,
          error: 'EMAIL_FAIL_LIMIT_REACHED',
          message: `该账号（${slot.email}）已累计失败 ${maxEmailFailures} 次，已暂停提交以防异常刷单，请更换正常账号或联系客服`
        };
      }

      const effectiveOrderMode = ['new', 'upgrade_annual', 'upgrade_ultra'].includes(plan.orderMode) ? plan.orderMode : 'new';
      const planBindMode = ['pool_card', 'existing_card', 'auto'].includes(plan.cardBindMode) ? plan.cardBindMode : 'pool_card';
      let effectiveUseExistingCard = false;
      if (planBindMode === 'existing_card') {
        effectiveUseExistingCard = true;
      } else if (planBindMode === 'auto') {
        effectiveUseExistingCard = useExistingCard !== undefined
          ? Boolean(useExistingCard)
          : effectiveOrderMode !== 'new';
      }

      const explicitCardLast4 = String(cardLast4 || '').trim();
      if (explicitCardLast4 && !/^\d{4}$/.test(explicitCardLast4)) {
        slot.submitting = false;
        return { ok: false, error: 'INVALID_CARD_LAST4', message: '指定已绑卡尾号必须为 4 位数字' };
      }

      // 解析国家地区（套餐锁定 > 用户选择 > 套餐默认）
      let resolvedCode = (!plan.allowUserCountry ? plan.defaultCountry : (countryCode || plan.defaultCountry))
        || 'JP';
      resolvedCode = String(resolvedCode).trim().toUpperCase();
      const country = this.db.getCountry(resolvedCode);
      if (!country || !country.enabled) {
        slot.submitting = false;
        return { ok: false, error: 'COUNTRY_UNAVAILABLE', message: `所选国家地区 (${resolvedCode}) 未启用` };
      }

      // 安全节奏：全局低并发队列 → 随机等待 → 原子配额/取卡校验
      const pacing = this._getOrderPacing();
      releaseOrderPermit = await this._acquireOrderExecutionPermit(pacing);
      if (slot.expiresAt <= Date.now()) {
        this._deleteSlot(slotId);
        slot.submitting = false;
        return { ok: false, error: 'SLOT_EXPIRED', message: '排队期间授权会话已过期，请重新授权 Google 账号' };
      }

      // 同步段再次原子校验成员次数配额，杜绝并发超刷
      const quotaCheck = this.db.checkMemberQuota(actor.id);
      if (!quotaCheck.ok) {
        slot.submitting = false;
        return { ok: false, error: quotaCheck.error, message: quotaCheck.message };
      }

      const orderId = randomId('ord');
      const orderNo = generateOrderNo('gemini');

      // 仅「未绑卡/新绑卡」模式从卡池原子取卡；「已有卡」模式跳过取卡，复用账号内已绑卡并记录尾号
      let acquired = null;
      if (!effectiveUseExistingCard) {
        acquired = this.db.acquireCardForOrder({
          countryCode: country.code,
          groupTag: plan.cardGroupTag || '',
          ownerGroupTag: actor.cardGroupTag || ''
        });
        if (acquired.error) {
          this._checkLowResourceAlerts();
          slot.submitting = false;
          return {
            ok: false,
            error: 'CARD_POOL_EMPTY',
            message: this._cardPoolEmptyMessage(actor)
          };
        }
      }

      const initialLast4 = effectiveUseExistingCard
        ? explicitCardLast4
        : (acquired?.last4 || String(acquired?.payload?.number || '').replace(/\D+/g, '').slice(-4));
      const initialCardMasked = effectiveUseExistingCard
        ? (explicitCardLast4 ? `已有卡 •••• ${explicitCardLast4}` : '账号已有卡（待识别尾号）')
        : acquired.masked;

      const proxy = country.proxy || settings.defaultProxy || '';
      const nowIso = new Date().toISOString();
      const modeDesc = effectiveOrderMode === 'upgrade_annual'
        ? '升级年付'
        : effectiveOrderMode === 'upgrade_ultra'
          ? '升级 Ultra'
          : '新购开通';
      const cardDesc = effectiveUseExistingCard
        ? `已有卡${explicitCardLast4 ? `（尾号 ${explicitCardLast4}）` : '（自动识别尾号）'}`
        : `卡池绑卡（${initialCardMasked}）`;

      const order = this.db.createOrder({
        id: orderId,
        orderNo,
        ownerId: actor.id,
        ownerName: actor.displayName,
        ownerRole: actor.role,
        serviceType: 'gemini',
        orderMode: effectiveOrderMode,
        useExistingCard: effectiveUseExistingCard,
        cdkId: null,
        cdkCode: '',
        planId: plan.id,
        planName: plan.name,
        upstreamPlanId: plan.upstreamPlanId,
        countryCode: country.code,
        countryName: `${country.flag || ''} ${country.name}`.trim(),
        cardId: acquired ? acquired.cardId : null,
        cardMasked: initialCardMasked,
        boundCardLast4: initialLast4 || '',
        email: slot.email || '',
        proxyUsed: proxy ? proxy.replace(/\/\/[^@]+@/, '//***@') : '',
        upstreamMode: slot.mode,
        upstreamOrderId: null,
        upstreamOrderToken: null,
        upstreamSessionId: slot.upstreamSessionId || null,
        status: 'SUBMITTING',
        upstreamStatus: 'CREATED',
        stage: 'SUBMITTING',
        stageLabel: '正在向上游提交开通任务...',
        errorCode: null,
        errorMessage: null,
        cdkRefunded: false,
        cardDeclined: false,
        events: [
          { at: nowIso, stage: 'INIT', detail: `${actor.role === 'member' ? `成员 ${actor.displayName}` : '管理员'}建单 · 套餐 ${plan.name} · ${modeDesc} · ${cardDesc} · 地区 ${country.code}` }
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null
      });

      // 发起上游建单请求（默认启用锁区卡单确认策略：遇到支付锁区先挂起等待管理员后台审批）
      const allowedRegions = Array.isArray(settings.allowedRegions) && settings.allowedRegions.length
        ? settings.allowedRegions
        : undefined;
      const regionPolicy = buildRegionLockPolicy({
        useExistingCard: effectiveUseExistingCard,
        pauseOnRegionLock: settings.pauseOnRegionLock !== false
      });
      const regionLockPolicy = regionPolicy.policy;
      const created = await this.upstream.createOrder({
        planId: plan.upstreamPlanId,
        countryCode: country.code,
        allowedRegions,
        regionLockPolicy,
        regionConfirmTimeoutSec: regionPolicy.timeoutSec,
        orderMode: effectiveOrderMode,
        useExistingCard: effectiveUseExistingCard,
        cardLast4: effectiveUseExistingCard && explicitCardLast4 ? explicitCardLast4 : undefined,
        sessionId: slot.upstreamSessionId,
        sessionToken: slot.upstreamSessionToken,
        cardPayload: effectiveUseExistingCard ? undefined : acquired.payload,
        proxy
      });

      // 消费临时会话槽位
      this._deleteSlot(slotId);

      if (!created.ok) {
        const billingProfileBlocked = isExistingBillingProfileFailure(created.data, created.detail);
        const declined = !billingProfileBlocked && isPaymentDeclineError(created.data, created.detail);
        if (acquired?.cardId) {
          this.db.finalizeCardUsage(acquired.cardId, {
            succeeded: false,
            declined,
            errorNote: billingProfileBlocked ? ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE : (created.detail || created.error)
          });
        }
        const failedOrder = this.db.updateOrder(order.id, (o) => {
          o.status = 'FAILED';
          o.stage = 'SUBMIT_FAILED';
          o.stageLabel = '上游建单失败';
          o.errorCode = billingProfileBlocked ? ACCOUNT_BILLING_PROFILE_EXISTS_CODE : (created.error || 'UPSTREAM_CREATE_FAILED');
          o.errorMessage = billingProfileBlocked
            ? ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE
            : (created.detail || created.error || '上游接口拒绝创建订单');
          o.cdkRefunded = false;
          o.cardDeclined = declined;
          o.finishedAt = new Date().toISOString();
          o.events.push({ at: o.finishedAt, stage: 'ERROR', detail: o.errorMessage });
        });
        this.telegram.notifyOrderFailed(failedOrder).catch(() => {});
        this._checkLowResourceAlerts();
        return {
          ok: false,
          error: failedOrder.errorCode,
          message: failedOrder.errorMessage,
          order: this.publicOrderView(failedOrder)
        };
      }

      const detectedLast4 = extractUpstreamCardLast4(created.order);
      const runningOrder = this.db.updateOrder(order.id, (o) => {
        o.upstreamOrderId = created.orderId;
        // 门户轮询与取消均通过 API Key 走 /api/v1/orders/:id，不落盘上游订单能力令牌
        o.upstreamOrderToken = null;
        o.email = created.order?.email || o.email;
        if (detectedLast4) {
          o.boundCardLast4 = detectedLast4;
          if (o.useExistingCard) o.cardMasked = `已有卡 •••• ${detectedLast4}`;
        }
        o.status = 'RUNNING';
        o.upstreamStatus = created.order?.status || 'SESSION_RECEIVED';
        o.stage = 'RUNNING';
        o.stageLabel = '已进入自动开通队列，正在执行...';
        o.events.push({
          at: new Date().toISOString(),
          stage: 'UPSTREAM_CREATED',
          detail: `上游订单已受理 (${String(created.orderId || '').slice(0, 12)})`
        });
      });

      this.telegram.notifyOrderCreated(runningOrder).catch(() => {});
      this._startPolling(runningOrder.id);
      return {
        ok: true,
        order: this.publicOrderView(runningOrder)
      };
    } catch (err) {
      slot.submitting = false;
      throw err;
    } finally {
      if (releaseOrderPermit) releaseOrderPermit();
    }
  }

  // 5A. 提交 Gemini 云端免插件直登开通单（白标 WebSocket 代理中转，零暴露上游）
  async _submitCloudLoginRedemption({ plan, countryCode, useExistingCard, cardLast4, settings, owner = null }) {
    if (!plan || !plan.enabled) {
      return { ok: false, error: 'PLAN_UNAVAILABLE', message: '对应套餐暂不可用' };
    }
    const actor = this._resolveOwner(owner);

    const effectiveOrderMode = ['new', 'upgrade_annual', 'upgrade_ultra'].includes(plan.orderMode) ? plan.orderMode : 'new';
    const planBindMode = ['pool_card', 'existing_card', 'auto'].includes(plan.cardBindMode) ? plan.cardBindMode : 'pool_card';
    let effectiveUseExistingCard = false;
    if (planBindMode === 'existing_card') {
      effectiveUseExistingCard = true;
    } else if (planBindMode === 'auto') {
      effectiveUseExistingCard = useExistingCard !== undefined
        ? Boolean(useExistingCard)
        : effectiveOrderMode !== 'new';
    }

    const explicitCardLast4 = String(cardLast4 || '').trim();
    if (explicitCardLast4 && !/^\d{4}$/.test(explicitCardLast4)) {
      return { ok: false, error: 'INVALID_CARD_LAST4', message: '指定已绑卡尾号必须为 4 位数字' };
    }

    let resolvedCode = (!plan.allowUserCountry ? plan.defaultCountry : (countryCode || plan.defaultCountry))
      || 'JP';
    resolvedCode = String(resolvedCode).trim().toUpperCase();
    const country = this.db.getCountry(resolvedCode);
    if (!country || !country.enabled) {
      return { ok: false, error: 'COUNTRY_UNAVAILABLE', message: `所选国家地区 (${resolvedCode}) 未启用` };
    }

    return this._withOrderPacing(async () => {
      const quotaCheck = this.db.checkMemberQuota(actor.id);
      if (!quotaCheck.ok) {
        return { ok: false, error: quotaCheck.error, message: quotaCheck.message };
      }

      const orderId = randomId('ord');
      const orderNo = generateOrderNo('gemini');

      let acquired = null;
      if (!effectiveUseExistingCard) {
        acquired = this.db.acquireCardForOrder({
          countryCode: country.code,
          groupTag: plan.cardGroupTag || '',
          ownerGroupTag: actor.cardGroupTag || ''
        });
        if (acquired.error) {
          this._checkLowResourceAlerts();
          return {
            ok: false,
            error: 'CARD_POOL_EMPTY',
            message: this._cardPoolEmptyMessage(actor)
          };
        }
      }

      const initialLast4 = effectiveUseExistingCard
        ? explicitCardLast4
        : (acquired?.last4 || String(acquired?.payload?.number || '').replace(/\D+/g, '').slice(-4));
      const initialCardMasked = effectiveUseExistingCard
        ? (explicitCardLast4 ? `已有卡 •••• ${explicitCardLast4}` : '账号已有卡（待识别尾号）')
        : acquired.masked;

      const proxy = country.proxy || settings.defaultProxy || '';
      const nowIso = new Date().toISOString();
      const modeDesc = effectiveOrderMode === 'upgrade_annual'
        ? '升级年付'
        : effectiveOrderMode === 'upgrade_ultra'
          ? '升级 Ultra'
          : '新购开通';
      const cardDesc = effectiveUseExistingCard
        ? `已有卡${explicitCardLast4 ? `（尾号 ${explicitCardLast4}）` : '（自动识别尾号）'}`
        : `卡池绑卡（${initialCardMasked}）`;

      const order = this.db.createOrder({
        id: orderId,
        orderNo,
        ownerId: actor.id,
        ownerName: actor.displayName,
        ownerRole: actor.role,
        serviceType: 'gemini',
        authMode: 'cloud_login',
        orderMode: effectiveOrderMode,
        useExistingCard: effectiveUseExistingCard,
        cdkId: null,
        cdkCode: '',
        planId: plan.id,
        planName: plan.name,
        upstreamPlanId: plan.upstreamPlanId,
        countryCode: country.code,
        countryName: `${country.flag || ''} ${country.name}`.trim(),
        cardId: acquired ? acquired.cardId : null,
        cardMasked: initialCardMasked,
        boundCardLast4: initialLast4 || '',
        email: '',
        proxyUsed: proxy ? proxy.replace(/\/\/[^@]+@/, '//***@') : '',
        upstreamMode: 'cloud_login',
        upstreamOrderId: null,
        upstreamOrderToken: null,
        upstreamSessionId: null,
        status: 'SUBMITTING',
        upstreamStatus: 'AWAITING_LOGIN',
        stage: 'SUBMITTING',
        stageLabel: '正在分配云端隔离登录节点...',
        errorCode: null,
        errorMessage: null,
        cdkRefunded: false,
        cardDeclined: false,
        events: [
          { at: nowIso, stage: 'INIT', detail: `${actor.role === 'member' ? `成员 ${actor.displayName}` : '管理员'}建单 · 套餐 ${plan.name} · 云端免插件 · ${modeDesc} · ${cardDesc} · 地区 ${country.code}` }
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null
      });

      const allowedRegions = Array.isArray(settings.allowedRegions) && settings.allowedRegions.length
        ? settings.allowedRegions
        : undefined;
      const regionPolicy = buildRegionLockPolicy({
        useExistingCard: effectiveUseExistingCard,
        pauseOnRegionLock: settings.pauseOnRegionLock !== false
      });
      const regionLockPolicy = regionPolicy.policy;
      const created = await this.upstream.createOrder({
        planId: plan.upstreamPlanId,
        countryCode: country.code,
        allowedRegions,
        regionLockPolicy,
        regionConfirmTimeoutSec: regionPolicy.timeoutSec,
        orderMode: effectiveOrderMode,
        useExistingCard: effectiveUseExistingCard,
        cardLast4: effectiveUseExistingCard && explicitCardLast4 ? explicitCardLast4 : undefined,
        authMode: 'cloud_login',
        cardPayload: effectiveUseExistingCard ? undefined : acquired.payload,
        proxy
      });

      if (!created.ok || !created.cloudLogin?.wsPath) {
        const billingProfileBlocked = isExistingBillingProfileFailure(created.data, created.detail);
        if (acquired?.cardId) {
          this.db.finalizeCardUsage(acquired.cardId, {
            succeeded: false,
            declined: false,
            errorNote: billingProfileBlocked
              ? ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE
              : (created.detail || created.error || 'CLOUD_LOGIN_DISPATCH_FAILED')
          });
        }
        const errCode = billingProfileBlocked
          ? ACCOUNT_BILLING_PROFILE_EXISTS_CODE
          : (created.error || 'CLOUD_LOGIN_DISPATCH_FAILED');
        const errDetail = billingProfileBlocked
          ? ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE
          : sanitizeCustomerReason(created.detail || created.message || '云端免插件节点分配失败，请稍后重试或改用插件模式');
        const failedOrder = this.db.updateOrder(order.id, (o) => {
          o.status = 'FAILED';
          o.stage = 'SUBMIT_FAILED';
          o.stageLabel = '云端登录节点分配失败';
          o.errorCode = errCode;
          o.errorMessage = errDetail;
          o.cdkRefunded = false;
          o.finishedAt = new Date().toISOString();
          o.events.push({ at: o.finishedAt, stage: 'ERROR', detail: errDetail });
        });
        this._cloudStatusCache = { at: 0, value: null };
        this.telegram.notifyOrderFailed(failedOrder).catch(() => {});
        return {
          ok: false,
          error: errCode,
          message: errDetail,
          order: this.publicOrderView(failedOrder)
        };
      }

      const watchToken = crypto.randomBytes(24).toString('base64url');
      const watchTokenHash = crypto.createHash('sha256').update(watchToken).digest('hex');
      const timeoutSec = Math.max(60, Math.min(600, Number(created.cloudLogin.timeoutSec || 180)));
      const expiresAt = Number(created.cloudLogin.expiresAt || (Date.now() + timeoutSec * 1000));
      this.cloudLoginRelays.set(orderNo.toUpperCase(), {
        orderId: order.id,
        orderNo,
        ownerId: actor.id,
        watchTokenHash,
        upstreamOrderId: created.orderId,
        wsPath: created.cloudLogin.wsPath,
        timeoutSec,
        expiresAt: expiresAt + 30_000
      });

      const runningOrder = this.db.updateOrder(order.id, (o) => {
        o.upstreamOrderId = created.orderId;
        o.upstreamOrderToken = null;
        o.status = 'RUNNING';
        o.upstreamStatus = created.order?.status || 'AWAITING_LOGIN';
        o.stage = 'AWAITING_LOGIN';
        o.stageLabel = '等待完成 Google 云端免插件登录（完成登录后将继续开通订阅流程）';
        o.events.push({
          at: new Date().toISOString(),
          stage: 'AWAITING_LOGIN',
          detail: '云端隔离登录窗口已就绪，请在弹窗内自行填写 Google 账号密码完成登录'
        });
      });

      this.telegram.notifyOrderCreated(runningOrder).catch(() => {});
      this._startPolling(runningOrder.id);
      return {
        ok: true,
        order: this.publicOrderView(runningOrder),
        cloudLogin: {
          wsPath: `/ws/public/orders/${encodeURIComponent(orderNo)}/cloud-login?token=${encodeURIComponent(watchToken)}`,
          timeoutSec,
          expiresAt
        }
      };
    });
  }

  // 5B. 提交 ChatGPT 开通单（对接 XY GPT 上游 /api/v1/subscribe）
  async _submitGptRedemption({ plan, countryCode, gptSession, owner = null }) {
    if (!this.gptUpstream) {
      return { ok: false, error: 'GPT_UPSTREAM_NOT_READY', message: 'GPT 上游服务未初始化' };
    }
    if (!plan || !plan.enabled) {
      return { ok: false, error: 'PLAN_UNAVAILABLE', message: '对应套餐暂不可用' };
    }
    const actor = this._resolveOwner(owner);

    const parsed = parseGptSessionInput(gptSession);
    if (parsed.error) {
      return { ok: false, error: parsed.error, message: parsed.message };
    }
    const email = parsed.email || '';
    if (this._hasActiveOrderForEmail(email)) {
      return {
        ok: false,
        error: 'EMAIL_ORDER_IN_PROGRESS',
        message: `该账号（${email}）已有正在处理中的订单，请等待当前订单完成后再提交`
      };
    }
    const maxEmailFailures = this._getMaxEmailFailures();
    if (email && this._countEmailFailures(email) >= maxEmailFailures) {
      return {
        ok: false,
        error: 'EMAIL_FAIL_LIMIT_REACHED',
        message: `该账号（${email}）已累计失败 ${maxEmailFailures} 次，已暂停提交以防异常刷单，请更换正常账号或联系客服`
      };
    }

    let resolvedCode = (!plan.allowUserCountry ? plan.defaultCountry : (countryCode || plan.defaultCountry))
      || 'PH';
    resolvedCode = String(resolvedCode).trim().toUpperCase();
    const country = this.db.getCountry(resolvedCode);
    const isPlanDefaultFallback = resolvedCode === String(plan.defaultCountry || 'PH').trim().toUpperCase();
    if ((!country || !country.enabled) && !isPlanDefaultFallback) {
      return { ok: false, error: 'COUNTRY_UNAVAILABLE', message: `所选国家地区 (${resolvedCode}) 未启用` };
    }
    const effectiveCountryCode = country?.code || resolvedCode;
    const effectiveCountryName = country ? `${country.flag || ''} ${country.name}`.trim() : resolvedCode;
    const currency = String(plan.defaultCurrency || country?.currency || 'PHP').trim().toUpperCase();

    return this._withOrderPacing(async () => {
      const quotaCheck = this.db.checkMemberQuota(actor.id);
      if (!quotaCheck.ok) {
        return { ok: false, error: quotaCheck.error, message: quotaCheck.message };
      }

      const orderId = randomId('ord');
      const orderNo = generateOrderNo('gpt');

      const acquired = this.db.acquireCardForOrder({
        countryCode: effectiveCountryCode,
        groupTag: plan.cardGroupTag || '',
        ownerGroupTag: actor.cardGroupTag || ''
      });
      if (acquired.error) {
        this._checkLowResourceAlerts();
        return {
          ok: false,
          error: 'CARD_POOL_EMPTY',
          message: this._cardPoolEmptyMessage(actor)
        };
      }

      const boundLast4 = acquired.last4 || String(acquired.payload?.number || '').replace(/\D+/g, '').slice(-4);
      const nowIso = new Date().toISOString();
      const order = this.db.createOrder({
        id: orderId,
        orderNo,
        ownerId: actor.id,
        ownerName: actor.displayName,
        ownerRole: actor.role,
        serviceType: 'gpt',
        orderMode: 'new',
        useExistingCard: false,
        cdkId: null,
        cdkCode: '',
        planId: plan.id,
        planName: plan.name,
        upstreamPlanId: plan.upstreamPlanId,
        countryCode: effectiveCountryCode,
        countryName: effectiveCountryName,
        currency,
        cardId: acquired.cardId,
        cardMasked: acquired.masked,
        boundCardLast4: boundLast4 || '',
        email,
        proxyUsed: '',
        upstreamMode: 'gpt_v1',
        upstreamOrderId: null,
        upstreamOrderToken: null,
        upstreamSessionId: null,
        status: 'SUBMITTING',
        upstreamStatus: 'CREATED',
        stage: 'SUBMITTING',
        stageLabel: '正在向 GPT 上游提交订阅任务...',
        errorCode: null,
        errorMessage: null,
        cdkRefunded: false,
        cardDeclined: false,
        events: [
          { at: nowIso, stage: 'INIT', detail: `${actor.role === 'member' ? `成员 ${actor.displayName}` : '管理员'}建单 · ChatGPT 套餐 ${plan.name} (${plan.upstreamPlanId}) · 地区 ${effectiveCountryCode}/${currency} · 卡片 ${acquired.masked}` }
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null
      });

      const created = await this.gptUpstream.submitSubscribe({
        planId: plan.upstreamPlanId,
        regionCode: effectiveCountryCode,
        currency,
        session: parsed.session,
        cardPayload: acquired.payload
      });

      if (!created.ok) {
        const declined = isPaymentDeclineError(created.data, created.detail);
        this.db.finalizeCardUsage(acquired.cardId, {
          succeeded: false,
          declined,
          errorNote: created.detail || created.error
        });
        const failedOrder = this.db.updateOrder(order.id, (o) => {
          o.status = 'FAILED';
          o.stage = 'SUBMIT_FAILED';
          o.stageLabel = 'GPT 上游建单失败';
          o.errorCode = created.error || 'GPT_UPSTREAM_CREATE_FAILED';
          o.errorMessage = created.detail || created.error || 'GPT 上游接口拒绝创建订单';
          o.cdkRefunded = false;
          o.cardDeclined = declined;
          o.finishedAt = new Date().toISOString();
          o.events.push({ at: o.finishedAt, stage: 'ERROR', detail: o.errorMessage });
        });
        this.telegram.notifyOrderFailed(failedOrder).catch(() => {});
        this._checkLowResourceAlerts();
        return {
          ok: false,
          error: failedOrder.errorCode,
          message: failedOrder.errorMessage,
          order: this.publicOrderView(failedOrder)
        };
      }

      const runningOrder = this.db.updateOrder(order.id, (o) => {
        o.upstreamOrderId = created.orderId;
        o.email = created.order?.email || o.email;
        o.status = 'RUNNING';
        o.upstreamStatus = created.order?.status || 'queued';
        o.stage = 'QUEUED';
        o.stageLabel = '已进入 GPT 自动开通队列，正在执行...';
        o.events.push({
          at: new Date().toISOString(),
          stage: 'UPSTREAM_CREATED',
          detail: `GPT 上游任务已受理 (${String(created.orderId || '').slice(0, 16)})`
        });
      });

      this.telegram.notifyOrderCreated(runningOrder).catch(() => {});
      this._startPolling(runningOrder.id);
      return {
        ok: true,
        order: this.publicOrderView(runningOrder)
      };
    });
  }

  _startPolling(orderId) {
    if (this.pollers.has(orderId)) return;
    const poll = async () => {
      const order = this.db.getOrder(orderId);
      if (!order || !['RUNNING', 'SUBMITTING'].includes(order.status)) {
        this._stopPolling(orderId);
        return;
      }
      const settings = this.db.getRawSettings();
      const ageSec = (Date.now() - new Date(order.createdAt).getTime()) / 1000;
      const baseTimeout = Number(settings.orderTimeoutSec || 360);
      const effectiveTimeout = order.stage === 'AWAITING_REGION_CONFIRM'
        ? Math.max(baseTimeout, 720)
        : (order.serviceType === 'gpt' ? Math.max(baseTimeout, 620) : baseTimeout);
      if (ageSec > effectiveTimeout) {
        this._finalizeOrder(order.id, {
          state: 'FAILED',
          stage: 'TIMEOUT',
          label: '执行超时',
          errorCode: 'ORDER_TIMEOUT',
          errorMessage: `上游任务超过 ${effectiveTimeout} 秒未完成`
        }, null);
        this._stopPolling(orderId);
        return;
      }

      await this.syncOrderStatus(orderId);
    };

    const intervalMs = Math.max(1500, this.db.getRawSettings().pollIntervalMs || 3000);
    const timer = setInterval(() => {
      poll().catch(() => {});
    }, intervalMs);
    timer.unref?.();
    this.pollers.set(orderId, timer);
    setTimeout(() => poll().catch(() => {}), 1500).unref?.();
  }

  _stopPolling(orderId) {
    const timer = this.pollers.get(orderId);
    if (timer) {
      clearInterval(timer);
      this.pollers.delete(orderId);
    }
  }

  async syncOrderStatus(orderId, { fromPublicLookup = false } = {}) {
    const order = this.db.getOrder(orderId);
    if (!order) return { error: 'ORDER_NOT_FOUND' };
    if (!order.upstreamOrderId) return { ok: true, order };
    if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) return { ok: true, order };

    if (fromPublicLookup) {
      const lastAt = this._lastLookupSync.get(order.id) || 0;
      if (Date.now() - lastAt < 2500) {
        return { ok: true, order };
      }
      this._lastLookupSync.set(order.id, Date.now());
    }

    if (order.serviceType === 'gpt') {
      if (!this.gptUpstream) return { ok: false, error: 'GPT_UPSTREAM_NOT_READY', detail: 'GPT 上游未初始化' };
      const res = await this.gptUpstream.getOrderStatus(order.upstreamOrderId);
      if (!res.ok) return { ok: false, error: res.error, detail: res.detail };
      const classified = classifyGptUpstreamOrder(res.order);
      if (classified.state === 'RUNNING') {
        const updated = this.db.updateOrder(order.id, (o) => {
          const prevLabel = o.stageLabel;
          o.upstreamStatus = res.order?.status || o.upstreamStatus;
          o.stage = classified.stage;
          o.stageLabel = classified.label;
          if (res.order?.email) o.email = res.order.email;
          if (prevLabel !== classified.label) {
            o.events.push({ at: new Date().toISOString(), stage: classified.stage, detail: classified.label });
          }
        });
        return { ok: true, order: updated };
      }
      const finished = this._finalizeOrder(order.id, classified, res.order);
      this._stopPolling(order.id);
      return { ok: true, order: finished };
    }

    const res = await this.upstream.getOrderStatus(order.upstreamOrderId);
    if (!res.ok) return { ok: false, error: res.error, detail: res.detail };

    const detectedLast4 = extractUpstreamCardLast4(res.order);
    const classified = classifyUpstreamOrder(res.order);
    if (classified.state === 'RUNNING') {
      if (classified.stage !== 'AWAITING_LOGIN') {
        this.cloudLoginRelays.delete(String(order.orderNo || '').toUpperCase());
      }
      const enteredThreeDs = classified.stage === 'AWAITING_3DS' && !order.threeDsNotified;
      const enteredRegionLock = classified.stage === 'AWAITING_REGION_CONFIRM' && !order.regionLockNotified;
      const updated = this.db.updateOrder(order.id, (o) => {
        const prevLabel = o.stageLabel;
        o.upstreamStatus = res.order?.status || o.upstreamStatus;
        o.stage = classified.stage;
        o.stageLabel = classified.label;
        if (detectedLast4) {
          o.boundCardLast4 = detectedLast4;
          if (o.useExistingCard) o.cardMasked = `已有卡 •••• ${detectedLast4}`;
        }
        o.threeDs = classified.stage === 'AWAITING_3DS'
          ? (classified.threeDs || res.order?.threeDs || o.threeDs || null)
          : null;
        o.regionConfirm = classified.stage === 'AWAITING_REGION_CONFIRM'
          ? (classified.regionConfirm || res.order?.regionConfirm || o.regionConfirm || null)
          : (o.regionConfirm && o.regionConfirm.status === 'WAITING' ? { ...o.regionConfirm, status: 'ENDED' } : (o.regionConfirm || null));
        if (classified.lockedRegion || res.order?.lockedRegion) {
          o.lockedRegion = classified.lockedRegion || res.order.lockedRegion;
        }
        if (enteredThreeDs) o.threeDsNotified = true;
        if (enteredRegionLock) o.regionLockNotified = true;
        if (res.order?.email) o.email = res.order.email;
        if (prevLabel !== classified.label) {
          o.events.push({ at: new Date().toISOString(), stage: classified.stage, detail: classified.label });
        }
      });
      if (enteredThreeDs) {
        this.telegram.notifyOrderThreeDs(updated).catch(() => {});
      }
      if (enteredRegionLock) {
        this.telegram.notifyOrderRegionLock(updated).catch(() => {});
      }
      return { ok: true, order: updated };
    }

    const finished = this._finalizeOrder(order.id, classified, res.order);
    this._stopPolling(order.id);
    return { ok: true, order: finished };
  }

  _finalizeOrder(orderId, classified, upstreamOrder) {
    const order = this.db.getOrder(orderId);
    if (!order || ['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) return order;
    this.cloudLoginRelays.delete(String(order.orderNo || '').toUpperCase());

    const detectedLast4 = extractUpstreamCardLast4(upstreamOrder);

    if (classified.state === 'SUCCESS') {
      if (order.cdkId) {
        this.db.markCdkUsed(order.cdkId, { email: upstreamOrder?.email || order.email });
      }
      if (order.cardId) {
        this.db.finalizeCardUsage(order.cardId, { succeeded: true });
      }
      const done = this.db.updateOrder(order.id, (o) => {
        o.status = 'SUCCESS';
        o.upstreamStatus = upstreamOrder?.status || (o.serviceType === 'gpt' ? 'succeeded' : 'SUBSCRIPTION_ACTIVE');
        o.stage = 'SUBSCRIBED';
        o.stageLabel = o.serviceType === 'gpt' ? 'ChatGPT 订阅已成功激活' : '订阅已成功激活';
        o.threeDs = null;
        if (detectedLast4) {
          o.boundCardLast4 = detectedLast4;
          if (o.useExistingCard) o.cardMasked = `已有卡 •••• ${detectedLast4}`;
        }
        if (upstreamOrder?.payment_amount != null) o.paymentAmount = upstreamOrder.payment_amount;
        if (upstreamOrder?.payment_currency) o.paymentCurrency = upstreamOrder.payment_currency;
        if (upstreamOrder?.outcome?.lockedRegion) o.lockedRegion = upstreamOrder.outcome.lockedRegion;
        o.autoRenewCancelled = Boolean(
          upstreamOrder?.autoRenewCancelled
          ?? upstreamOrder?.worker?.subscription?.autoRenewCancelled
          ?? upstreamOrder?.worker?.result?.autoRenewCancelled
        );
        o.finishedAt = new Date().toISOString();
        o.durationMs = computeDurationMs(o);
        const payNote = (o.paymentAmount != null && o.paymentCurrency) ? `（实扣 ${o.paymentAmount} ${o.paymentCurrency}）` : '';
        const cancelNote = o.autoRenewCancelled ? ' · 已自动取消次月订阅' : '';
        const svcTitle = o.serviceType === 'gpt' ? 'ChatGPT 订阅已成功开通并激活' : 'Google AI 订阅已成功开通并验证激活';
        o.events.push({ at: o.finishedAt, stage: 'SUCCESS', detail: `${svcTitle}${payNote}${cancelNote}` });
      });
      this.telegram.notifyOrderSuccess(done).catch(() => {});
      this._checkLowResourceAlerts();
      return done;
    }

    const declined = isPaymentDeclineError(upstreamOrder, classified.errorMessage);
    const chargeSubmitted = Boolean(classified.chargeSubmitted) || upstreamOrderHasCharge(upstreamOrder);
    if (order.cardId) {
      this.db.finalizeCardUsage(order.cardId, {
        succeeded: false,
        consumed: chargeSubmitted,
        declined,
        errorNote: classified.errorMessage || classified.errorCode
      });
    }

    let cdkRefunded = false;
    if (order.cdkId) {
      const settings = this.db.getRawSettings();
      if (classified.state === 'CANCELLED' || settings.autoRefundCdkOnFail) {
        cdkRefunded = this.db.releaseCdk(order.cdkId);
      }
    }

    const failed = this.db.updateOrder(order.id, (o) => {
      o.status = classified.state === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
      o.upstreamStatus = upstreamOrder?.status || classified.stage;
      o.stage = classified.stage;
      o.stageLabel = classified.label;
      o.threeDs = null;
      if (detectedLast4) {
        o.boundCardLast4 = detectedLast4;
        if (o.useExistingCard) o.cardMasked = `已有卡 •••• ${detectedLast4}`;
      }
      o.errorCode = classified.errorCode || 'FAILED';
      o.errorMessage = sanitizeCustomerReason(classified.errorMessage) || '执行失败';
      if (classified.lockedRegion || upstreamOrder?.outcome?.lockedRegion) {
        o.lockedRegion = classified.lockedRegion || upstreamOrder.outcome.lockedRegion;
      }
      o.cdkRefunded = cdkRefunded;
      o.cardDeclined = declined;
      o.finishedAt = new Date().toISOString();
      o.durationMs = computeDurationMs(o);
      o.events.push({
        at: o.finishedAt,
        stage: o.status,
        detail: o.errorMessage
      });
    });

    this.telegram.notifyOrderFailed(failed).catch(() => {});
    this._checkLowResourceAlerts();
    return failed;
  }

  async cancelOrder(orderId) {
    const order = this.db.getOrder(orderId);
    if (!order) return { error: 'ORDER_NOT_FOUND' };
    if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) {
      return { ok: true, order };
    }
    if (order.upstreamOrderId && order.serviceType !== 'gpt') {
      await this.upstream.cancelOrder(order.upstreamOrderId).catch(() => {});
    }
    const updated = this._finalizeOrder(order.id, {
      state: 'CANCELLED',
      stage: 'CANCELLED',
      label: '管理员已取消',
      errorCode: 'CANCELLED_BY_ADMIN',
      errorMessage: '管理员手动取消订单'
    }, null);
    this._stopPolling(order.id);
    return { ok: true, order: updated };
  }

  deleteOrder(orderId) {
    const order = this.db.getOrder(orderId);
    if (!order) {
      return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在或已被删除' };
    }
    if (['PENDING', 'SUBMITTING', 'RUNNING'].includes(order.status)) {
      return {
        ok: false,
        status: 409,
        error: 'ORDER_IN_PROGRESS',
        message: '订单仍在执行中，请先完成或取消订单后再删除'
      };
    }

    this._stopPolling(order.id);
    this._lastLookupSync.delete(order.id);
    const result = this.db.deleteOrder(order.id);
    if (result.error) {
      return { ok: false, status: 404, error: result.error, message: '订单不存在或已被删除' };
    }
    return {
      ok: true,
      deletedId: order.id,
      deletedOrderNo: order.orderNo
    };
  }

  deleteOrders(orderIds) {
    const uniqueIds = [...new Set(
      (Array.isArray(orderIds) ? orderIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )];
    if (!uniqueIds.length) {
      return { ok: false, status: 400, error: 'ORDER_IDS_REQUIRED', message: '请先选择要删除的订单' };
    }

    const foundOrders = uniqueIds
      .map((id) => this.db.getOrder(id))
      .filter(Boolean);
    const foundIds = new Set(foundOrders.map((order) => order.id));
    const missingIds = uniqueIds.filter((id) => !foundIds.has(id));
    const activeOrders = foundOrders.filter((order) => ['PENDING', 'SUBMITTING', 'RUNNING'].includes(order.status));
    if (activeOrders.length) {
      return {
        ok: false,
        status: 409,
        error: 'ORDERS_IN_PROGRESS',
        message: `选中的订单中有 ${activeOrders.length} 笔仍在执行中，请先完成或取消后再批量删除`,
        activeIds: activeOrders.map((order) => order.id),
        activeOrderNos: activeOrders.map((order) => order.orderNo).filter(Boolean)
      };
    }
    if (!foundOrders.length) {
      return {
        ok: true,
        deletedCount: 0,
        deletedIds: [],
        deletedOrderNos: [],
        missingIds
      };
    }

    for (const order of foundOrders) {
      this._stopPolling(order.id);
      this._lastLookupSync.delete(order.id);
    }
    const result = typeof this.db.deleteOrders === 'function'
      ? this.db.deleteOrders(foundOrders.map((order) => order.id))
      : (() => {
          const deletedIds = [];
          for (const order of foundOrders) {
            if (!this.db.deleteOrder(order.id).error) deletedIds.push(order.id);
          }
          return { deletedIds };
        })();
    if (result.error) {
      return { ok: false, status: 500, error: result.error, message: '批量删除订单失败' };
    }

    const deletedIdSet = new Set(result.deletedIds || []);
    const deletedOrders = foundOrders.filter((order) => deletedIdSet.has(order.id));
    return {
      ok: true,
      deletedCount: deletedOrders.length,
      deletedIds: deletedOrders.map((order) => order.id),
      deletedOrderNos: deletedOrders.map((order) => order.orderNo).filter(Boolean),
      missingIds: [...new Set([...missingIds, ...(result.missingIds || [])])]
    };
  }

  _checkLowResourceAlerts() {
    const settings = this.db.getRawSettings();
    const cardStats = this.db.getCardStats();
    if (settings.lowCardThreshold > 0 && cardStats.remainingUses <= settings.lowCardThreshold) {
      this.telegram.notifyLowCard(cardStats, settings.lowCardThreshold).catch(() => {});
    }
  }

  async getOrderThreeDs(orderId) {
    const order = this.db.getOrder(orderId);
    if (!order) return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
    if (!order.upstreamOrderId) {
      return { ok: false, status: 400, error: 'NO_UPSTREAM_ORDER', message: '该订单尚未关联上游任务' };
    }
    const r = await this.upstream.getOrderThreeDs(order.upstreamOrderId);
    if (!r.ok) {
      return { ok: false, status: r.status || 502, error: r.error || 'UPSTREAM_ERROR', message: r.message || r.detail || '获取 3DS 状态失败' };
    }
    let currentOrder = order;
    if (r.status && ['SUBSCRIPTION_ACTIVE', 'FAILED', 'CANCELLED'].includes(String(r.status).toUpperCase())) {
      const synced = await this.syncOrderStatus(order.id).catch(() => null);
      if (synced?.order) currentOrder = synced.order;
    } else if (!['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) {
      currentOrder = this.db.updateOrder(order.id, (o) => {
        if (r.status) o.upstreamStatus = r.status;
        if (String(r.status || '').toUpperCase() === 'AWAITING_3DS') {
          o.stage = 'AWAITING_3DS';
          o.stageLabel = '发卡行触发 3DS 安全验证，请打开人工验证工作台完成付款验证';
          o.threeDs = r.threeDs || o.threeDs || null;
        } else if (o.stage === 'AWAITING_3DS') {
          o.threeDs = r.threeDs || null;
        }
      });
    }
    return { ok: true, order: currentOrder, upstreamStatus: r.status || currentOrder.upstreamStatus, threeDs: r.threeDs || null };
  }

  async getOrderThreeDsScreenshot(orderId) {
    const order = this.db.getOrder(orderId);
    if (!order) return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
    if (!order.upstreamOrderId) {
      return { ok: false, status: 400, error: 'NO_UPSTREAM_ORDER', message: '该订单尚未关联上游任务' };
    }
    const r = await this.upstream.getOrderThreeDsScreenshot(order.upstreamOrderId);
    if (!r.ok) {
      return { ok: false, status: r.status || 502, error: r.error || 'SCREENSHOT_UNAVAILABLE', message: r.message || r.detail || '暂未获取到 3DS 验证截图' };
    }
    return {
      ok: true,
      mimeType: r.mimeType || 'image/png',
      screenshotVersion: r.screenshotVersion ?? null,
      dataUrl: r.dataUrl || ''
    };
  }

  async submitOrderThreeDsAction(orderId, payload = {}, { actorName = '', actorRole = 'member', adminUsername = '' } = {}) {
    const order = this.db.getOrder(orderId);
    if (!order) return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
    if (!order.upstreamOrderId) {
      return { ok: false, status: 400, error: 'NO_UPSTREAM_ORDER', message: '该订单尚未关联上游任务' };
    }
    const action = String(payload?.action || '').trim().toLowerCase();
    const allowed = new Set(['click_continue', 'submit_code', 'click_button', 'click_point', 'continue', 'refresh', 'cancel']);
    if (!allowed.has(action)) {
      return { ok: false, status: 400, error: 'INVALID_3DS_ACTION', message: '不支持的 3DS 操作类型' };
    }
    const cleanPayload = { action };
    if (payload?.code !== undefined) cleanPayload.code = String(payload.code).trim();
    if (payload?.label !== undefined) cleanPayload.label = String(payload.label).trim();
    if (payload?.x !== undefined) cleanPayload.x = Number(payload.x);
    if (payload?.y !== undefined) cleanPayload.y = Number(payload.y);

    const r = await this.upstream.submitOrderThreeDsAction(order.upstreamOrderId, cleanPayload);
    if (!r.ok) {
      return { ok: false, status: r.status || 502, error: r.error || 'THREE_DS_ACTION_FAILED', message: r.message || r.detail || '提交 3DS 操作失败' };
    }
    const actionNames = {
      click_continue: '点击验证继续',
      submit_code: '提交验证码',
      click_button: `点击按钮${cleanPayload.label ? `「${cleanPayload.label}」` : ''}`,
      click_point: '点击验证页面坐标',
      continue: '确认完成验证并继续',
      refresh: '刷新验证画面',
      cancel: '取消 3DS 验证'
    };
    const isAdmin = actorRole === 'admin';
    const operatorName = String(actorName || adminUsername || (isAdmin ? '管理员' : '订单用户'))
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 80) || (isAdmin ? '管理员' : '订单用户');
    const updated = this.db.updateOrder(order.id, (o) => {
      if (r.threeDs) o.threeDs = r.threeDs;
      if (action !== 'refresh') {
        o.events.push({
          at: new Date().toISOString(),
          stage: isAdmin ? 'ADMIN_3DS' : 'USER_3DS',
          detail: `${isAdmin ? '管理员' : '订单用户'} ${operatorName} 执行人工 3DS：${actionNames[action] || action}`
        });
      }
    });
    this._lastLookupSync.delete(order.id);
    setTimeout(() => this.syncOrderStatus(order.id).catch(() => {}), 1500).unref?.();
    return { ok: true, order: updated, action: r.action || cleanPayload, threeDs: r.threeDs || null };
  }

  async getOrderRegionConfirm(orderId) {
    const order = this.db.getOrder(orderId);
    if (!order) return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
    if (!order.upstreamOrderId) {
      return { ok: false, status: 400, error: 'NO_UPSTREAM_ORDER', message: '该订单尚未关联上游任务' };
    }
    const r = await this.upstream.getOrderRegionConfirm(order.upstreamOrderId);
    if (!r.ok) {
      return { ok: false, status: r.status || 502, error: r.error || 'UPSTREAM_ERROR', message: r.message || r.detail || '获取锁区确认状态失败' };
    }
    let currentOrder = order;
    if (r.status && ['SUBSCRIPTION_ACTIVE', 'FAILED', 'CANCELLED'].includes(String(r.status).toUpperCase())) {
      const synced = await this.syncOrderStatus(order.id).catch(() => null);
      if (synced?.order) currentOrder = synced.order;
    } else if (!['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status)) {
      currentOrder = this.db.updateOrder(order.id, (o) => {
        if (r.status) o.upstreamStatus = r.status;
        if (r.lockedRegion) o.lockedRegion = r.lockedRegion;
        if (String(r.status || '').toUpperCase() === 'AWAITING_REGION_CONFIRM') {
          o.stage = 'AWAITING_REGION_CONFIRM';
          o.stageLabel = r.lockedRegion
            ? `账号支付资料锁定在 ${r.lockedRegion}，已卡单等待管理员确认是否按锁定地区继续付款`
            : '账号支付资料锁区，已卡单等待管理员确认是否继续付款';
          o.regionConfirm = r.regionConfirm || o.regionConfirm || null;
        } else if (o.stage === 'AWAITING_REGION_CONFIRM') {
          o.regionConfirm = r.regionConfirm || null;
        }
      });
    }
    return {
      ok: true,
      order: currentOrder,
      upstreamStatus: r.status || currentOrder.upstreamStatus,
      lockedRegion: r.lockedRegion || currentOrder.lockedRegion || null,
      regionConfirm: r.regionConfirm || null
    };
  }

  async submitOrderRegionConfirm(orderId, payload = {}, { adminUsername = 'admin' } = {}) {
    const order = this.db.getOrder(orderId);
    if (!order) return { ok: false, status: 404, error: 'ORDER_NOT_FOUND', message: '订单不存在' };
    if (!order.upstreamOrderId) {
      return { ok: false, status: 400, error: 'NO_UPSTREAM_ORDER', message: '该订单尚未关联上游任务' };
    }
    const action = String(payload?.action || '').trim().toLowerCase();
    if (action !== 'continue' && action !== 'cancel') {
      return { ok: false, status: 400, error: 'INVALID_REGION_CONFIRM_ACTION', message: '仅支持 continue（按锁定地区继续）或 cancel（取消订单）' };
    }
    if (action === 'continue' && !order.useExistingCard) {
      return {
        ok: false,
        status: 409,
        error: ACCOUNT_BILLING_PROFILE_EXISTS_CODE,
        message: ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE
      };
    }
    const lockedRegion = String(order.lockedRegion || order.regionConfirm?.lockedRegion || '').trim().toUpperCase();
    const cleanPayload = { action };
    if (action === 'continue') {
      const requestedRegion = String(payload?.confirmRegion || lockedRegion || '').trim().toUpperCase();
      if (lockedRegion && requestedRegion && requestedRegion !== lockedRegion) {
        return {
          ok: false,
          status: 400,
          error: 'REGION_CONFIRM_MISMATCH',
          message: `该账号支付资料锁定在 ${lockedRegion}，只能按锁定地区 ${lockedRegion} 继续执行付款`
        };
      }
      if (requestedRegion) cleanPayload.confirmRegion = requestedRegion;
    }

    const r = await this.upstream.submitOrderRegionConfirm(order.upstreamOrderId, cleanPayload);
    if (!r.ok) {
      return { ok: false, status: r.status || 502, error: r.error || 'REGION_CONFIRM_ACTION_FAILED', message: r.message || r.detail || '提交锁区审批操作失败' };
    }
    const targetLocked = r.lockedRegion || cleanPayload.confirmRegion || lockedRegion || '锁定地区';
    const updated = this.db.updateOrder(order.id, (o) => {
      if (r.regionConfirm) o.regionConfirm = r.regionConfirm;
      if (targetLocked && targetLocked !== '锁定地区') o.lockedRegion = targetLocked;
      if (action === 'continue') {
        o.stage = 'SUBSCRIBING';
        o.stageLabel = `管理员已审批通过，正在按锁定地区 ${targetLocked} 继续提交订阅付款…`;
      } else {
        o.stageLabel = `管理员已拒绝锁区（${targetLocked}）订单，正在取消…`;
      }
      o.events.push({
        at: new Date().toISOString(),
        stage: 'ADMIN_REGION_CONFIRM',
        detail: action === 'continue'
          ? `管理员 ${adminUsername} 确认按锁定地区 ${targetLocked} 继续执行付款`
          : `管理员 ${adminUsername} 取消锁区（${targetLocked}）订单`
      });
    });
    this._lastLookupSync.delete(order.id);
    setTimeout(() => this.syncOrderStatus(order.id).catch(() => {}), 1500).unref?.();
    return {
      ok: true,
      order: updated,
      action: r.action || action,
      lockedRegion: targetLocked,
      regionConfirm: r.regionConfirm || null
    };
  }

  publicOrderView(order, { maskEmailField = false } = {}) {
    if (!order) return null;
    const isAwaitingLogin = order.status === 'RUNNING' && order.stage === 'AWAITING_LOGIN';
    const isAwaiting3ds = order.status === 'RUNNING' && order.stage === 'AWAITING_3DS';
    const isAwaitingRegion = order.status === 'RUNNING' && order.stage === 'AWAITING_REGION_CONFIRM';
    const isFailed3ds = order.status === 'FAILED' && /3DS/i.test(`${order.errorCode || ''} ${order.errorMessage || ''}`);
    const lockedRegion = order.lockedRegion || order.regionConfirm?.lockedRegion || null;
    const threeDsNotice = isAwaiting3ds
      ? '发卡行触发 3DS 安全验证，请直接打开人工验证工作台，按画面提示完成验证。'
      : isFailed3ds
        ? '该订单触发发卡行 3DS 安全验证且未能自动完成，订单所属用户可打开人工验证工作台继续处理，管理员也可协助。'
        : null;
    const regionConfirmNotice = isAwaitingRegion
      ? `检测到您的 Google 账号支付资料已锁定在 ${lockedRegion || '其他地区'}（与下单地区 ${order.countryCode} 不一致），Google 仅允许在该锁定地区继续提交订阅。当前订单已暂存卡单并通知管理员后台审核，请耐心等待或联系客服确认。`
      : null;
    return {
      id: order.id,
      orderNo: order.orderNo,
      ownerName: order.ownerName || '',
      serviceType: order.serviceType || 'gemini',
      authMode: order.authMode || 'extension',
      orderMode: order.orderMode || 'new',
      useExistingCard: Boolean(order.useExistingCard),
      boundCardLast4: order.boundCardLast4 || '',
      cdkCode: maskCdkCode(order.cdkCode),
      planName: order.planName,
      upstreamPlanId: order.upstreamPlanId,
      countryCode: order.countryCode,
      countryName: order.countryName,
      email: maskEmailField ? maskEmail(order.email) : order.email,
      status: order.status,
      stage: order.stage,
      stageLabel: order.stageLabel,
      awaitingLogin: isAwaitingLogin,
      awaiting3ds: isAwaiting3ds,
      awaitingRegionConfirm: isAwaitingRegion,
      regionConfirmNotice,
      regionConfirmExpiresAt: isAwaitingRegion ? (order.regionConfirm?.expiresAt || null) : null,
      threeDsSupportRequired: isAwaiting3ds || isFailed3ds,
      threeDsNotice,
      threeDsExpiresAt: isAwaiting3ds ? (order.threeDs?.expiresAt || null) : null,
      errorCode: order.errorCode,
      errorMessage: sanitizeCustomerReason(order.errorMessage),
      inspectionKind: getOrderInspectionKind(order),
      lockedRegion,
      autoRenewCancelled: Boolean(order.autoRenewCancelled),
      cdkRefunded: Boolean(order.cdkRefunded),
      events: (order.events || []).map((ev) => ({ ...ev, detail: sanitizeCustomerReason(ev.detail) })),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      finishedAt: order.finishedAt,
      durationMs: computeDurationMs(order)
    };
  }
}
