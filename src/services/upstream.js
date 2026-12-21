/**
 * 上游主站开放 API 客户端（/api/v1/*，使用 Bearer API Key 鉴权）
 */
import { allowedUpstreamOrigins, inspectUpstreamUrl, loopbackAllowed, safeUpstreamRequest } from '../utils/safe-url.js';

const DEFAULT_UPSTREAM_URL = 'https://gemini.vpss.eu.cc';

function upstreamErrorDetail(data, status) {
  const detail = data?.detail || data?.message || (Array.isArray(data?.errors) ? data.errors.join(', ') : '');
  const text = String(detail || `上游返回 HTTP ${status}`).replace(/\s+/g, ' ').trim();
  return text.slice(0, 240);
}

const SAFE_TEST_ERRORS = new Set([
  'UPSTREAM_NOT_CONFIGURED',
  'UPSTREAM_URL_BLOCKED',
  'UPSTREAM_URL_INVALID',
  'UPSTREAM_REDIRECT_BLOCKED',
  'UPSTREAM_UNREACHABLE',
  'UPSTREAM_RESPONSE_TOO_LARGE',
  'UPSTREAM_TEST_FAILED'
]);

export function toPublicUpstreamTestResult(result) {
  if (!result?.ok) {
    const status = Number(result?.status) || 0;
    const rawError = result?.error || 'UPSTREAM_TEST_FAILED';
    const error = SAFE_TEST_ERRORS.has(rawError) ? rawError : (status ? `UPSTREAM_HTTP_${status}` : 'UPSTREAM_TEST_FAILED');
    const message = SAFE_TEST_ERRORS.has(rawError)
      ? (result?.message || '上游检测失败')
      : (status ? `上游返回 HTTP ${status}` : '上游检测失败');
    return { ok: false, error, status, message };
  }
  const user = result.user && typeof result.user === 'object'
    ? {
        id: result.user.id ?? null,
        username: result.user.username ?? null,
        credits: result.user.credits ?? null
      }
    : null;
  const plans = Array.isArray(result.plans)
    ? result.plans.slice(0, 50).map((plan) => ({
        id: plan?.id ?? null,
        label: plan?.label || plan?.name || '',
        storage: plan?.storage || ''
      }))
    : [];
  return {
    ok: true,
    baseUrl: result.baseUrl,
    user,
    credits: result.credits ?? null,
    creditCostPerOrder: result.creditCostPerOrder ?? null,
    refundOnFail: result.refundOnFail ?? null,
    plans,
    cloudLogin: result.cloudLogin && typeof result.cloudLogin === 'object'
      ? {
          authorized: Boolean(result.cloudLogin.authorized),
          enabled: Boolean(result.cloudLogin.enabled),
          onlineNodes: Number(result.cloudLogin.onlineNodes || 0),
          freeLoginSlots: Number(result.cloudLogin.freeLoginSlots || 0),
          expiresAt: result.cloudLogin.expiresAt || null,
          remainingDays: result.cloudLogin.remainingDays ?? null
        }
      : null
  };
}

export class UpstreamClient {
  constructor({ db }) {
    this.db = db;
  }

  _target(override = {}) {
    const raw = this.db.getRawSettings();
    const baseRaw = String(override.upstreamUrl || raw.upstreamUrl || DEFAULT_UPSTREAM_URL).trim();
    const allowLoopback = override.allowLoopbackUpstream !== undefined
      ? Boolean(override.allowLoopbackUpstream)
      : loopbackAllowed(raw);
    const allowlist = override.upstreamHostAllowlist !== undefined
      ? override.upstreamHostAllowlist
      : (raw.upstreamHostAllowlist || []);
    const allowedOrigins = allowedUpstreamOrigins(allowlist);
    if (!baseRaw) {
      return {
        checked: {
          ok: false,
          error: 'UPSTREAM_NOT_CONFIGURED',
          message: '尚未配置上游主站地址，请先在管理后台「环境与 2FA」页面填写'
        },
        apiKey: '',
        allowLoopback,
        allowedOrigins
      };
    }
    const checked = inspectUpstreamUrl(baseRaw, { allowLoopback, allowedOrigins });
    const saved = inspectUpstreamUrl(String(raw.upstreamUrl || '').trim(), { allowLoopback, allowedOrigins });
    const explicitKey = Object.prototype.hasOwnProperty.call(override, 'upstreamApiKey');
    let apiKey = '';
    if (explicitKey) {
      apiKey = String(override.upstreamApiKey || '');
    } else if (checked.ok && saved.ok && saved.origin === checked.origin) {
      apiKey = String(raw.upstreamApiKey || '');
    }
    return { checked, apiKey, allowLoopback, allowedOrigins };
  }

  async _request(path, { method = 'GET', body = null, timeoutMs = 25000, maxResponseBytes = undefined, override = {} } = {}) {
    const { checked, apiKey, allowLoopback, allowedOrigins } = this._target(override);
    if (!checked.ok) {
      return { ok: false, status: 0, error: checked.error, message: checked.message, detail: checked.message };
    }
    const headers = { Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      headers['X-API-Key'] = apiKey;
    }
    const res = await safeUpstreamRequest(checked.origin, path, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : null,
      timeoutMs,
      maxResponseBytes,
      allowLoopback,
      allowedOrigins
    });
    if (!res.ok && res.text == null) {
      return {
        ok: false,
        status: res.status || 0,
        error: res.error || 'UPSTREAM_UNREACHABLE',
        message: res.message || '无法连接上游',
        detail: res.message || '无法连接上游'
      };
    }
    const text = res.text || '';
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text.slice(0, 300) };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: data?.error || res.error || `HTTP_${res.status}`,
        message: res.message || upstreamErrorDetail(data, res.status),
        detail: res.message || upstreamErrorDetail(data, res.status),
        data
      };
    }
    return { ok: true, status: res.status, data };
  }

  async testConnection(override = {}) {
    const { checked } = this._target(override);
    if (!checked.ok) {
      return { ok: false, status: 0, error: checked.error, message: checked.message, detail: checked.message };
    }
    const me = await this._request('/api/v1/me', { override, timeoutMs: 10000 });
    if (!me.ok) return me;
    const plansRes = await this._request('/api/v1/plans', { override, timeoutMs: 10000 });
    const cloudRes = await this._request('/api/v1/cloud-login/status', { override, timeoutMs: 10000 }).catch(() => ({ ok: false }));
    return {
      ok: true,
      baseUrl: checked.origin,
      user: me.data?.user || null,
      credits: me.data?.user?.credits ?? null,
      creditCostPerOrder: me.data?.creditCostPerOrder ?? 1,
      refundOnFail: me.data?.refundOnFail ?? true,
      plans: plansRes.ok ? (plansRes.data?.plans || []) : [],
      cloudLogin: cloudRes?.ok ? cloudRes.data : null
    };
  }

  async fetchPlans() {
    const r = await this._request('/api/v1/plans');
    if (!r.ok) return r;
    return { ok: true, plans: r.data?.plans || [] };
  }

  async getCloudLoginStatus() {
    const r = await this._request('/api/v1/cloud-login/status', { timeoutMs: 8000 });
    if (!r.ok) return r;
    return { ok: true, status: r.data };
  }

  resolveCloudLoginWsTarget(wsPath) {
    const cleanPath = String(wsPath || '').trim();
    if (!/^\/ws\/orders\/[A-Za-z0-9_-]{8,64}\/cloud-login\?token=[A-Za-z0-9_%-]{16,160}$/.test(cleanPath)) {
      return { ok: false, error: 'INVALID_WS_PATH' };
    }
    const { checked } = this._target();
    if (!checked.ok) return { ok: false, error: checked.error };
    try {
      const targetUrl = new URL(cleanPath, checked.origin);
      if (targetUrl.origin !== checked.origin) return { ok: false, error: 'ORIGIN_MISMATCH' };
      return { ok: true, targetUrl };
    } catch {
      return { ok: false, error: 'INVALID_URL' };
    }
  }

  async createSessionSlot() {
    const r = await this._request('/api/v1/sessions/slot', { method: 'POST' });
    if (!r.ok) return r;
    return {
      ok: true,
      sessionId: r.data.sessionId,
      sessionToken: r.data.sessionToken,
      pushUrl: r.data.pushUrl,
      expiresAt: r.data.expiresAt
    };
  }

  async pushSessionCookies({ sessionId, sessionToken, email, cookies, userAgent }) {
    const r = await this._request(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'POST',
      body: {
        sessionToken,
        email,
        cookies,
        ...(userAgent ? { userAgent } : {})
      }
    });
    if (!r.ok) return r;
    return { ok: true, session: r.data.session };
  }

  async getSessionStatus({ sessionId, sessionToken }) {
    const r = await this._request(`/api/v1/sessions/${encodeURIComponent(sessionId)}?sessionToken=${encodeURIComponent(sessionToken)}`);
    if (!r.ok) return r;
    return { ok: true, session: r.data.session };
  }

  async createOrder({
    planId,
    countryCode,
    allowedRegions,
    regionLockPolicy,
    regionConfirmTimeoutSec,
    orderMode,
    useExistingCard,
    cardLast4,
    authMode,
    preferredNodeId,
    sessionId,
    sessionToken,
    cardPayload,
    proxy
  }) {
    const isCloudLogin = authMode === 'cloud_login';
    const body = {
      plan: planId,
      region: countryCode,
      ...(orderMode ? { orderMode } : {}),
      ...(useExistingCard ? { useExistingCard: true } : {}),
      ...(cardLast4 ? { cardLast4: String(cardLast4).trim() } : {}),
      ...(Array.isArray(allowedRegions) && allowedRegions.length ? { allowedRegions } : {}),
      ...(regionLockPolicy ? { regionLockPolicy } : {}),
      ...(regionConfirmTimeoutSec ? { regionConfirmTimeoutSec } : {}),
      ...(isCloudLogin ? { authMode: 'cloud_login' } : { sessionId, sessionToken }),
      ...(isCloudLogin && preferredNodeId ? { preferredNodeId } : {}),
      ...(cardPayload ? { card: cardPayload } : {}),
      ...(proxy ? { proxy } : {})
    };
    const r = await this._request('/api/v1/orders', { method: 'POST', body, timeoutMs: 30000 });
    if (!r.ok) return r;
    return {
      ok: true,
      orderId: r.data?.order?.id,
      orderToken: r.data?.token || null,
      order: r.data?.order,
      cloudLogin: r.data?.cloudLogin || null,
      remainingCredits: r.data?.credits ?? null
    };
  }

  async getOrderStatus(upstreamOrderId) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}`);
    if (!r.ok) return r;
    return { ok: true, order: r.data?.order };
  }

  async cancelOrder(upstreamOrderId) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/cancel`, { method: 'POST' });
    if (!r.ok) return r;
    return { ok: true, order: r.data?.order };
  }

  async getOrderThreeDs(upstreamOrderId) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/3ds`);
    if (!r.ok) return r;
    return {
      ok: true,
      orderId: r.data?.orderId || upstreamOrderId,
      status: r.data?.status || null,
      threeDs: r.data?.threeDs || null
    };
  }

  async getOrderThreeDsScreenshot(upstreamOrderId) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/3ds/screenshot?format=base64`, {
      timeoutMs: 20000,
      maxResponseBytes: 4 * 1024 * 1024
    });
    if (!r.ok) return r;
    return {
      ok: true,
      mimeType: r.data?.mimeType || 'image/png',
      screenshotVersion: r.data?.screenshotVersion ?? null,
      dataUrl: r.data?.dataUrl || ''
    };
  }

  async fetchUpdateBundle() {
    const r = await this._request('/api/v1/cdk-portal/update-bundle', {
      timeoutMs: 45000,
      maxResponseBytes: 15 * 1024 * 1024
    });
    if (!r.ok) return r;
    return { ok: true, bundle: r.data };
  }

  async sendHeartbeat(payload) {
    const r = await this._request('/api/v1/cdk-portal/heartbeat', {
      method: 'POST',
      body: payload,
      timeoutMs: 10000
    });
    if (!r.ok) return r;
    return { ok: true, data: r.data };
  }

  async submitOrderThreeDsAction(upstreamOrderId, payload = {}) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/3ds/action`, {
      method: 'POST',
      body: payload,
      timeoutMs: 25000
    });
    if (!r.ok) return r;
    return {
      ok: true,
      action: r.data?.action || null,
      threeDs: r.data?.threeDs || null
    };
  }

  async getOrderRegionConfirm(upstreamOrderId) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/region-confirm`);
    if (!r.ok) return r;
    return {
      ok: true,
      orderId: r.data?.orderId || upstreamOrderId,
      status: r.data?.status || null,
      lockedRegion: r.data?.lockedRegion || r.data?.regionConfirm?.lockedRegion || null,
      regionConfirm: r.data?.regionConfirm || null
    };
  }

  async submitOrderRegionConfirm(upstreamOrderId, payload = {}) {
    const r = await this._request(`/api/v1/orders/${encodeURIComponent(upstreamOrderId)}/region-confirm`, {
      method: 'POST',
      body: payload,
      timeoutMs: 25000
    });
    if (!r.ok) return r;
    return {
      ok: true,
      action: r.data?.action || null,
      confirmRegion: r.data?.confirmRegion || null,
      lockedRegion: r.data?.lockedRegion || null,
      regionConfirm: r.data?.regionConfirm || null
    };
  }
}
