import { inspectGptUpstreamUrl, loopbackAllowed } from '../utils/safe-url.js';

const DEFAULT_GPT_UPSTREAM_URL = 'https://kcgpt.vpss.eu.cc';

const GPT_ERROR_MESSAGES = {
  card_not_found: 'GPT 上游卡密不存在，请检查后台「GPT 卡密」配置',
  card_void: 'GPT 上游卡密已作废，请更换有效卡密',
  card_expired: 'GPT 上游卡密已过期，请更换有效卡密',
  points_not_enough: 'GPT 上游卡密剩余点数不足，请联系管理员充值卡密',
  order_in_progress: '该 ChatGPT 账号当前已有处理中或排队中的同套餐订单，请勿重复提交',
  protocol_not_ready: 'GPT 上游服务暂未就绪（未扣点），请稍后重试'
};

function gptErrorDetail(data, fallback) {
  if (!data || typeof data !== 'object') return fallback;
  const code = String(data.code || data.error || '').trim();
  if (code && GPT_ERROR_MESSAGES[code]) return GPT_ERROR_MESSAGES[code];
  return data.message || data.detail || data.error || data.reason || fallback;
}

export function parseCardExpToMonthYear(exp) {
  const cleaned = String(exp || '').trim();
  const m = cleaned.match(/^(\d{1,2})\s*[/\-]\s*(\d{2,4})$/);
  if (!m) return { expiry: '', expMonth: '', expYear: '' };
  const expMonth = m[1].padStart(2, '0');
  const expYear = m[2].length === 2 ? `20${m[2]}` : m[2];
  const yy = expYear.slice(-2);
  return { expiry: `${expMonth}/${yy}`, expMonth, expYear };
}

export function extractGptOrderId(data) {
  if (!data || typeof data !== 'object') return '';
  return String(
    data.task?.id
    || data.task?.taskId
    || data.task?.task_id
    || data.taskId
    || data.task_id
    || data.orderId
    || data.order_id
    || data.id
    || data.order?.taskId
    || data.order?.task_id
    || data.order?.id
    || data.payment?.id
    || data.data?.task?.id
    || data.data?.taskId
    || data.data?.task_id
    || data.data?.id
    || ''
  ).trim();
}

export function unwrapGptOrderPayload(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.task && typeof data.task === 'object') return data.task;
  if (data.order && typeof data.order === 'object') return data.order;
  if (data.payment && typeof data.payment === 'object') return data.payment;
  if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
    return (data.data.task && typeof data.data.task === 'object') ? data.data.task : data.data;
  }
  return data;
}

export class GptUpstreamClient {
  constructor({ db }) {
    this.db = db;
  }

  _target(override = {}) {
    const s = this.db.getRawSettings();
    const rawUrl = String(override.gptUpstreamUrl || s.gptUpstreamUrl || DEFAULT_GPT_UPSTREAM_URL).trim();
    const checked = inspectGptUpstreamUrl(rawUrl, { allowLoopback: loopbackAllowed() });
    if (!checked.ok) {
      return {
        ok: false,
        error: checked.error,
        detail: checked.message
      };
    }
    const cardKey = String(override.gptCardKey || s.gptCardKey || '').trim();
    return {
      ok: true,
      baseUrl: checked.origin,
      cardKey
    };
  }

  async _request(pathname, { method = 'GET', body = null, timeoutMs = 25000, requireKey = true, override = {} } = {}) {
    const target = this._target(override);
    if (!target.ok) {
      return { ok: false, status: 400, error: target.error, detail: target.detail, data: null };
    }
    if (requireKey && !target.cardKey) {
      return {
        ok: false,
        status: 400,
        error: 'GPT_CARD_KEY_MISSING',
        detail: '尚未配置 GPT 上游卡密（X-Card-Key），请先在管理后台「系统设置」填写'
      };
    }

    const url = `${target.baseUrl}${pathname}`;
    const headers = { Accept: 'application/json' };
    if (target.cardKey) headers['X-Card-Key'] = target.cardKey;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: ctrl.signal
      });
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 500) }; }
      if (!resp.ok || (data && data.ok === false)) {
        const code = String(data?.code || data?.error || `HTTP_${resp.status}`).trim();
        return {
          ok: false,
          status: resp.status,
          error: code,
          detail: gptErrorDetail(data, `GPT 上游接口返回 ${resp.status}`),
          data
        };
      }
      return { ok: true, status: resp.status, data };
    } catch (err) {
      const isTimeout = err?.name === 'AbortError';
      return {
        ok: false,
        status: 0,
        error: isTimeout ? 'GPT_UPSTREAM_TIMEOUT' : 'GPT_UPSTREAM_UNREACHABLE',
        detail: isTimeout ? '连接 GPT 上游超时' : `无法连接 GPT 上游服务: ${err?.message || '网络异常'}`
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async inspectCard(override = {}) {
    const target = this._target(override);
    if (!target.ok) return { ok: false, error: target.error, detail: target.detail };
    if (!target.cardKey) {
      return { ok: false, error: 'GPT_CARD_KEY_MISSING', detail: '尚未配置 GPT 上游卡密' };
    }
    const r = await this._request('/api/card/inspect', {
      method: 'POST',
      body: { cardKey: target.cardKey },
      timeoutMs: 15000,
      override
    });
    if (!r.ok) return r;
    const card = r.data?.card || r.data || {};
    return {
      ok: true,
      card: {
        code: card.code ? `${String(card.code).slice(0, 6)}••••${String(card.code).slice(-4)}` : '',
        points: card.points ?? null,
        remainingPoints: card.remainingPoints ?? null,
        concurrency: card.concurrency ?? null,
        activeOrders: card.activeOrders ?? null,
        status: card.status || '',
        usable: card.usable !== false
      }
    };
  }

  async submitSubscribe({ planId, regionCode, currency, session, cardPayload }) {
    const target = this._target();
    if (!target.ok) return { ok: false, error: target.error, detail: target.detail };
    if (!target.cardKey) {
      return { ok: false, error: 'GPT_CARD_KEY_MISSING', detail: '尚未配置 GPT 上游卡密' };
    }
    const { expiry, expMonth, expYear } = parseCardExpToMonthYear(cardPayload?.exp);
    const body = {
      cardKey: target.cardKey,
      planId: String(planId || 'plus').trim().toLowerCase(),
      ...(regionCode ? { regionCode: String(regionCode).trim().toUpperCase() } : {}),
      ...(currency ? { currency: String(currency).trim().toUpperCase() } : {}),
      session,
      card: {
        number: String(cardPayload?.number || '').replace(/\D+/g, ''),
        expiry,
        expMonth,
        expYear,
        cvc: String(cardPayload?.cvv || cardPayload?.cvc || '').trim()
      }
    };
    const r = await this._request('/api/v1/subscribe', {
      method: 'POST',
      body,
      timeoutMs: 30000
    });
    if (!r.ok) return r;
    const taskId = extractGptOrderId(r.data);
    const order = unwrapGptOrderPayload(r.data);
    if (!taskId) {
      return {
        ok: false,
        status: r.status,
        error: 'GPT_ORDER_ID_MISSING',
        detail: 'GPT 上游已响应但未返回任务 ID',
        data: r.data
      };
    }
    return {
      ok: true,
      orderId: taskId,
      order,
      raw: r.data
    };
  }

  async getOrderStatus(taskId) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      timeoutMs: 20000
    });
    if (!r.ok) return r;
    return {
      ok: true,
      order: unwrapGptOrderPayload(r.data),
      raw: r.data
    };
  }
}
