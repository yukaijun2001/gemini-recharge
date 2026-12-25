const $ = (id) => document.getElementById(id);
const copyIconSvg = '<svg class="icon-svg icon-svg-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

const appState = {
  admin: null,
  temp2faToken: null,
  plans: [],
  countries: [],
  cards: [],
  selectedCardIds: new Set(),
  orders: [],
  selectedOrderIds: new Set(),
  users: [],
  settings: null,
  activeTab: 'overview',
  live: {
    source: null,
    status: 'idle',
    openedOnce: false,
    refreshTimer: null,
    fallbackTimer: null,
    authCheckTimer: null,
    pending: false,
    inFlight: false,
    silentErrors: false,
    dirtyForms: new Set()
  }
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(iso) {
  if (!iso) return '-';
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; }
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '-';
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

function calcOrderDuration(o) {
  if (Number.isFinite(Number(o?.durationMs))) return fmtDuration(o.durationMs);
  const start = o?.createdAt ? new Date(o.createdAt).getTime() : NaN;
  const end = ['SUCCESS', 'FAILED', 'CANCELLED'].includes(o?.status) && (o.finishedAt || o.updatedAt)
    ? new Date(o.finishedAt || o.updatedAt).getTime()
    : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '-';
  return fmtDuration(Math.max(0, end - start));
}

function cleanReason(raw) {
  return String(raw || '')
    .replace(/[（(]\s*不退(?:还)?次数\s*[）)]/g, '')
    .replace(/[，,。；;]?\s*(?:本次)?不退(?:还)?次数/g, '')
    .trim();
}

function toast(msg, kind = 'info') {
  if (kind === 'bad' && appState.live.silentErrors) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.includes('/auth/')) {
    showAuthScreen();
    throw new Error('登录状态已失效，请重新登录');
  }
  if (!res.ok) {
    throw new Error(data.message || data.detail || data.error || `请求失败 (${res.status})`);
  }
  return data;
}

let _modalOnClose = null;

function openModal(title, html, { wide = false, onClose = null } = {}) {
  if (typeof _modalOnClose === 'function') {
    const prev = _modalOnClose;
    _modalOnClose = null;
    try { prev(); } catch { /* ignore */ }
  }
  _modalOnClose = typeof onClose === 'function' ? onClose : null;
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = html;
  const dialog = $('modal-backdrop').querySelector('.modal-dialog');
  if (dialog) dialog.classList.toggle('modal-wide', Boolean(wide));
  $('modal-backdrop').classList.remove('hidden');
}

function closeModal() {
  if (typeof _modalOnClose === 'function') {
    const fn = _modalOnClose;
    _modalOnClose = null;
    try { fn(); } catch { /* ignore */ }
  }
  const dialog = $('modal-backdrop').querySelector('.modal-dialog');
  if (dialog) dialog.classList.remove('modal-wide');
  $('modal-backdrop').classList.add('hidden');
  $('modal-body').innerHTML = '';
  if (appState.live.pending) scheduleAdminLiveRefresh(300);
}

function statusPill(st) {
  const map = {
    unused: ['pill-ok', '未使用'],
    locked: ['pill-warn', '兑换中'],
    used: ['pill-info', '已使用'],
    disabled: ['pill-muted', '已禁用'],
    expired: ['pill-bad', '已过期'],
    active: ['pill-ok', '可用'],
    exhausted: ['pill-muted', '已耗尽'],
    declined: ['pill-bad', '拒付停用'],
    PENDING: ['pill-warn', '排队中'],
    SUBMITTING: ['pill-warn', '提交中'],
    RUNNING: ['pill-info', '执行中'],
    SUCCESS: ['pill-ok', '开通成功'],
    FAILED: ['pill-bad', '失败'],
    CANCELLED: ['pill-muted', '已取消']
  };
  const [cls, text] = map[st] || ['pill-muted', st];
  return `<span class="pill ${cls}">${esc(text)}</span>`;
}

// ---------- Auth ----------
function getSafeNextRedirect() {
  try {
    const raw = String(new URLSearchParams(location.search).get('next') || '').trim();
    if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return '';
    if (raw === '/admin' || raw.startsWith('/admin/')) return '';
    return raw;
  } catch {
    return '';
  }
}

function redirectToNextIfRequested() {
  const target = getSafeNextRedirect();
  if (!target) return false;
  location.replace(target);
  return true;
}

function showSetupScreen() {
  stopAdminLive();
  appState.live.dirtyForms.clear();
  $('admin-shell').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
  $('setup-form')?.classList.remove('hidden');
  $('login-form').classList.add('hidden');
  $('twofa-form').classList.add('hidden');
  $('auth-title').textContent = '首次部署初始化';
  $('auth-subtitle').textContent = '设置登录密码即可完成初始化，无需账号，无需编辑代码或 .env';
  appState.temp2faToken = null;
  setTimeout(() => $('setup-pass')?.focus(), 0);
}

function showAuthScreen() {
  stopAdminLive();
  appState.live.dirtyForms.clear();
  $('admin-shell').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
  $('setup-form')?.classList.add('hidden');
  $('login-form').classList.remove('hidden');
  $('twofa-form').classList.add('hidden');
  $('auth-title').textContent = '密码登录';
  $('auth-subtitle').textContent = '输入管理员密码或成员独立访问码即可登录，无需账号';
  appState.temp2faToken = null;
  setTimeout(() => $('login-pass')?.focus(), 0);
}

function showAdminShell(admin) {
  appState.live.dirtyForms.clear();
  appState.admin = admin;
  $('auth-screen').classList.add('hidden');
  $('admin-shell').classList.remove('hidden');
  renderAdminProfile(admin);
  switchTab('overview');
  checkPortalUpdate({ silent: true });
  startAdminLive();
}

function showAuthScreenForTarget() {
  showAuthScreen();
  const nextTarget = getSafeNextRedirect();
  if (nextTarget) {
    $('auth-subtitle').textContent = '输入管理员密码或成员独立访问码，登录后自动进入开通工作台';
  }
}

function renderAdminProfile(admin) {
  if (!admin) return;
  $('admin-name').textContent = admin.username;
  const badge = $('admin-2fa-badge');
  if (admin.totpEnabled) {
    badge.className = 'pill pill-ok';
    badge.textContent = '2FA 已开启';
  } else {
    badge.className = 'pill pill-warn';
    badge.textContent = '2FA 未开启';
  }
  if ($('twofa-status-text')) {
    $('twofa-status-text').textContent = admin.totpEnabled
      ? `状态：已开启 TOTP 双因素认证（剩余一次性恢复码：${admin.backupCodesRemaining} 个）`
      : '状态：未开启。建议立即绑定 Google Authenticator 提升后台与卡池安全性。';
    $('twofa-disabled-box').classList.toggle('hidden', admin.totpEnabled);
    $('twofa-enabled-box').classList.toggle('hidden', !admin.totpEnabled);
  }
  if ($('admin-sessions-info')) {
    const cnt = Number(admin.activeSessions || 1);
    const memberCnt = Number(admin.activeMemberSessions || 0);
    const hrs = Number(admin.sessionTtlHours || 12);
    $('admin-sessions-info').textContent = `管理员在线会话：${cnt} 个 · 成员在线：${memberCnt} 个 · 登录有效期 ${hrs} 小时`;
  }
}

$('setup-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = $('setup-pass').value;
  const confirmPass = $('setup-pass-confirm').value;
  if (password !== confirmPass) {
    toast('两次输入的登录密码不一致', 'bad');
    return;
  }
  const btn = $('btn-setup-init');
  btn.disabled = true;
  try {
    const initialSettings = {};
    const siteName = $('setup-site-name')?.value.trim();
    const siteUrl = $('setup-site-url')?.value.trim();
    const upstreamUrl = $('setup-upstream-url')?.value.trim();
    const upstreamApiKey = $('setup-upstream-key')?.value.trim();
    if (siteName) initialSettings.siteName = siteName;
    if (siteUrl) initialSettings.siteUrl = siteUrl;
    if (upstreamUrl) initialSettings.upstreamUrl = upstreamUrl;
    if (upstreamApiKey) initialSettings.upstreamApiKey = upstreamApiKey;

    const res = await api('/api/admin/setup/init', {
      method: 'POST',
      body: JSON.stringify({ password, settings: initialSettings })
    });
    if (res.settings?.configured?.upstream && redirectToNextIfRequested()) return;
    toast('初始化完成，已自动登录管理后台', 'ok');
    showAdminShell(res.admin);
    if (!res.settings?.configured?.upstream) {
      switchTab('settings');
    }
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
  }
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('btn-login');
  btn.disabled = true;
  try {
    const res = await api('/api/admin/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        password: $('login-pass').value
      })
    });
    if (res.require2fa) {
      appState.temp2faToken = res.tempToken;
      $('login-form').classList.add('hidden');
      $('twofa-form').classList.remove('hidden');
      $('auth-title').textContent = '2FA 双因素验证';
      $('auth-subtitle').textContent = '请输入验证器动态码完成二次验证';
      $('login-2fa-code').value = '';
      $('login-2fa-code').focus();
    } else if (res.role === 'member' || !res.admin) {
      toast(`欢迎回来，${res.user?.displayName || res.user?.name || '成员'}，正在进入开通工作台...`, 'ok');
      location.replace(res.redirectTo || '/gemini');
      return;
    } else {
      if (redirectToNextIfRequested()) return;
      toast('登录成功', 'ok');
      showAdminShell(res.admin);
    }
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
  }
});

$('twofa-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('btn-verify-2fa');
  btn.disabled = true;
  try {
    const res = await api('/api/admin/auth/verify-2fa', {
      method: 'POST',
      body: JSON.stringify({
        tempToken: appState.temp2faToken,
        code: $('login-2fa-code').value.trim()
      })
    });
    toast(res.usedBackup ? '已使用一次性恢复码登录' : '2FA 验证通过', 'ok');
    if (redirectToNextIfRequested()) return;
    showAdminShell(res.admin);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
  }
});

$('btn-back-login').addEventListener('click', showAuthScreen);
document.querySelectorAll('[data-admin-logout], #btn-logout').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await api('/api/admin/auth/logout', { method: 'POST' }).catch(() => {});
    showAuthScreen();
  });
});

// ---------- Tabs ----------
const TAB_LOADERS = {
  overview: loadOverview,
  plans: () => loadCountriesCache().then(loadPlans),
  orders: () => loadUsersCache().then(loadOrders),
  countries: loadCountries,
  cards: () => loadCountriesCache().then(loadCards),
  users: loadUsers,
  telegram: () => Promise.all([loadSettings(), loadTgLogs()]),
  settings: loadSettings
};

function switchTab(tab) {
  appState.activeTab = tab;
  clearAdminLiveRefreshTimer();
  appState.live.pending = false;
  document.querySelectorAll('.side-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${tab}`));
  TAB_LOADERS[tab]?.();
}

document.querySelectorAll('.side-item').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.addEventListener('click', (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) switchTab(goto.dataset.goto);
});

// ---------- Realtime Admin Sync ----------
const ADMIN_LIVE_LABELS = {
  idle: '未连接',
  connecting: '连接中',
  live: '实时同步中',
  reconnecting: '实时重连中',
  polling: '定时同步中',
  paused: '同步已暂停',
  offline: '网络已断开'
};

function adminLiveVisible() {
  return Boolean(appState.admin) && !$('admin-shell').classList.contains('hidden');
}

function markAdminFormDirty(formId) {
  appState.live.dirtyForms.add(formId);
}

function markAdminFormClean(formId) {
  appState.live.dirtyForms.delete(formId);
}

function hasUnsavedAdminSettings() {
  return appState.live.dirtyForms.size > 0;
}

function setAdminLiveStatus(status) {
  appState.live.status = status;
  const label = ADMIN_LIVE_LABELS[status] || ADMIN_LIVE_LABELS.idle;
  const visualClass = status === 'polling' ? 'is-connecting' : `is-${status}`;
  document.querySelectorAll('[data-admin-live-status]').forEach((el) => {
    el.classList.remove('is-idle', 'is-connecting', 'is-live', 'is-reconnecting', 'is-paused', 'is-offline');
    el.classList.add(visualClass);
    const text = el.querySelector('.admin-live-label');
    if (text) text.textContent = label;
    el.title = `后台数据${label}`;
    el.setAttribute('aria-label', `后台数据${label}`);
  });
}

function clearAdminLiveRefreshTimer() {
  if (appState.live.refreshTimer) {
    clearTimeout(appState.live.refreshTimer);
    appState.live.refreshTimer = null;
  }
}

function scheduleAdminLiveRefresh(delay = 260) {
  appState.live.pending = true;
  clearAdminLiveRefreshTimer();
  appState.live.refreshTimer = setTimeout(() => {
    appState.live.refreshTimer = null;
    refreshAdminLiveNow();
  }, Math.max(0, Number(delay) || 0));
}

async function refreshAdminLiveNow() {
  if (!adminLiveVisible()) return;
  if (document.hidden) {
    appState.live.pending = true;
    setAdminLiveStatus('paused');
    return;
  }
  if (!$('modal-backdrop').classList.contains('hidden') || appState.live.inFlight) {
    appState.live.pending = true;
    return;
  }

  const tab = appState.activeTab || 'overview';
  if ((tab === 'settings' || tab === 'telegram') && hasUnsavedAdminSettings()) {
    appState.live.pending = true;
    if (tab === 'telegram') {
      appState.live.inFlight = true;
      const previousSilent = appState.live.silentErrors;
      appState.live.silentErrors = true;
      try {
        await loadTgLogs();
      } finally {
        appState.live.silentErrors = previousSilent;
        appState.live.inFlight = false;
      }
    }
    return;
  }

  const loader = tab === 'telegram'
    ? () => Promise.all([loadSettings(), loadTgLogs()])
    : TAB_LOADERS[tab];
  if (typeof loader !== 'function') return;

  appState.live.inFlight = true;
  appState.live.pending = false;
  const previousSilent = appState.live.silentErrors;
  appState.live.silentErrors = true;
  try {
    await loader();
  } finally {
    appState.live.silentErrors = previousSilent;
    appState.live.inFlight = false;
    if (appState.live.pending && adminLiveVisible()) scheduleAdminLiveRefresh(80);
  }
}

function checkAdminLiveAuth() {
  if (appState.live.authCheckTimer) return;
  appState.live.authCheckTimer = setTimeout(async () => {
    appState.live.authCheckTimer = null;
    if (!adminLiveVisible() || document.hidden || navigator.onLine === false) return;
    try {
      const res = await fetch('/api/admin/auth/me', {
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if (res.status === 401) {
        stopAdminLive();
        showAuthScreen();
        return;
      }
      if (!res.ok) return;
      const me = await res.json();
      if (me.role !== 'admin' || !me.admin) {
        stopAdminLive();
        location.replace('/gemini');
      }
    } catch { /* network failures are surfaced by the live status pill */ }
  }, 1200);
}

function startAdminLive() {
  if (!adminLiveVisible()) return;
  stopAdminLive();
  const live = appState.live;
  live.openedOnce = false;
  live.pending = false;
  live.inFlight = false;
  setAdminLiveStatus(navigator.onLine === false ? 'offline' : 'connecting');

  live.fallbackTimer = setInterval(() => {
    if (!adminLiveVisible()) return;
    if (document.hidden) {
      setAdminLiveStatus('paused');
      return;
    }
    scheduleAdminLiveRefresh(0);
  }, 15_000);

  if (typeof EventSource !== 'function') {
    setAdminLiveStatus('polling');
    return;
  }

  const source = new EventSource('/api/admin/events', { withCredentials: true });
  live.source = source;
  source.onopen = () => {
    if (live.source !== source) return;
    const reconnected = live.openedOnce;
    live.openedOnce = true;
    setAdminLiveStatus(document.hidden ? 'paused' : 'live');
    if (reconnected && !document.hidden) scheduleAdminLiveRefresh(100);
  };
  source.onmessage = (event) => {
    if (live.source !== source) return;
    let payload = null;
    try { payload = JSON.parse(event.data || '{}'); } catch { /* ignore malformed event */ }
    if (payload?.type === 'ready') {
      setAdminLiveStatus(document.hidden ? 'paused' : 'live');
      return;
    }
    if (payload?.type !== 'changed') return;
    if (document.hidden) {
      live.pending = true;
      setAdminLiveStatus('paused');
      return;
    }
    setAdminLiveStatus('live');
    scheduleAdminLiveRefresh(260);
  };
  source.onerror = () => {
    if (live.source !== source) return;
    if (document.hidden) {
      setAdminLiveStatus('paused');
      return;
    }
    setAdminLiveStatus(navigator.onLine === false ? 'offline' : 'reconnecting');
    checkAdminLiveAuth();
  };
}

function stopAdminLive() {
  const live = appState.live;
  clearAdminLiveRefreshTimer();
  if (live.fallbackTimer) {
    clearInterval(live.fallbackTimer);
    live.fallbackTimer = null;
  }
  if (live.authCheckTimer) {
    clearTimeout(live.authCheckTimer);
    live.authCheckTimer = null;
  }
  if (live.source) {
    live.source.close();
    live.source = null;
  }
  live.pending = false;
  live.inFlight = false;
  live.openedOnce = false;
  setAdminLiveStatus('idle');
}

document.addEventListener('visibilitychange', () => {
  if (!adminLiveVisible()) return;
  if (document.hidden) {
    appState.live.pending = true;
    setAdminLiveStatus('paused');
    return;
  }
  const readyState = appState.live.source?.readyState;
  if (!appState.live.source || readyState === 2) startAdminLive();
  else if (readyState === 1) setAdminLiveStatus('live');
  else setAdminLiveStatus(appState.live.status === 'polling' ? 'polling' : 'reconnecting');
  scheduleAdminLiveRefresh(50);
});

window.addEventListener('online', () => {
  if (!adminLiveVisible()) return;
  if (document.hidden) {
    setAdminLiveStatus('paused');
  } else {
    const readyState = appState.live.source?.readyState;
    if (!appState.live.source || readyState === 2) startAdminLive();
    else if (readyState === 1) setAdminLiveStatus('live');
    else setAdminLiveStatus(appState.live.status === 'polling' ? 'polling' : 'reconnecting');
  }
  scheduleAdminLiveRefresh(50);
});
window.addEventListener('offline', () => {
  if (adminLiveVisible()) setAdminLiveStatus('offline');
});
window.addEventListener('beforeunload', () => stopAdminLive());

for (const formId of ['settings-form', 'tg-form']) {
  const form = $(formId);
  if (!form) continue;
  const markDirty = (event) => {
    if (event.target?.type === 'file') return;
    markAdminFormDirty(formId);
  };
  form.addEventListener('input', markDirty);
  form.addEventListener('change', markDirty);
}

async function loadPlansCache() {
  const res = await api('/api/admin/plans');
  appState.plans = res.plans || [];
}

async function loadCountriesCache() {
  const res = await api('/api/admin/countries');
  appState.countries = res.countries || [];
}

async function loadUsersCache() {
  try {
    const res = await api('/api/admin/users');
    appState.users = res.users || [];
    renderOrderOwnerFilterOptions();
  } catch { /* ignore */ }
}

function renderOrderOwnerFilterOptions() {
  const sel = $('ord-filter-owner');
  if (!sel) return;
  const current = sel.value || '';
  const opts = [
    '<option value="">全部成员</option>',
    '<option value="admin">超级管理员</option>',
    ...(appState.users || []).map((u) => (
      `<option value="${esc(u.id)}">${esc(u.name)}${u.enabled ? '' : '（已停用）'}</option>`
    ))
  ];
  sel.innerHTML = opts.join('');
  sel.value = current;
}

// ---------- 1. Overview ----------
async function loadOverview() {
  try {
    const res = await api('/api/admin/overview');
    renderAdminProfile(res.admin);
    const guide = $('setup-guide-banner');
    if (guide) {
      const summary = res.setupSummary || {};
      if (!summary.upstreamConfigured) {
        const missing = [];
        if (!summary.hasUpstreamUrl) missing.push('Gemini 上游主站地址');
        if (!summary.hasUpstreamApiKey) missing.push('上游 API Key');
        guide.style.display = 'block';
        guide.innerHTML = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <strong>尚未完成上游环境配置</strong>
              <div class="muted" style="margin-top:4px;">缺少：${esc(missing.join('、') || '上游配置')}。所有业务与运行环境参数均可直接在前端界面配置并实时生效。</div>
            </div>
            <button class="btn btn-primary btn-sm" type="button" data-goto="settings">前往配置环境</button>
          </div>
        `;
      } else {
        guide.style.display = 'none';
        guide.innerHTML = '';
      }
    }
    const s = res.stats;
    $('overview-stats').innerHTML = [
      { label: '今日 / 累计订单', val: `${s.ordersToday} / ${s.ordersTotal}`, sub: `进行中 ${s.ordersRunning} · 成功率 ${s.successRate}%` },
      s.membersTotal > 0
        ? { label: '多成员隔离', val: `${s.membersEnabled} / ${s.membersTotal} 人`, sub: `成员在线 ${s.activeMemberSessions || 0} · 管理员在线 ${s.activeAdminSessions || 1}` }
        : { label: '多成员隔离', val: '单人直用', sub: '可在「成员与配额」分发独立访问码' },
      { label: '卡池可用卡（一卡一用）', val: `${s.cardStats.active} 张`, sub: `已禁用 ${s.cardStats.disabled} · 拒付 ${s.cardStats.declined}` },
      { label: '启用套餐 / 国家地区', val: `${s.activePlans} / ${s.activeCountries}`, sub: `成功订单 ${s.ordersSuccess} · 失败 ${s.ordersFailed}` }
    ].map((item) => `
      <div class="stat-box">
        <div class="stat-label">${esc(item.label)}</div>
        <div class="stat-val">${esc(item.val)}</div>
        <div class="stat-sub">${esc(item.sub)}</div>
      </div>
    `).join('');

    const orders = res.recentOrders || [];
    $('overview-orders-body').innerHTML = orders.length
      ? orders.map((o) => `<tr>
          <td class="mono">${esc(o.orderNo)}</td>
          <td><span class="pill ${o.ownerRole === 'member' ? 'pill-info' : 'pill-muted'}">${esc(o.ownerName || 'admin')}</span></td>
          <td>${esc(o.planName)}</td>
          <td class="mono">${esc(o.email || '-')}</td>
          <td>${esc(o.countryCode)}${o.lockedRegion ? ` <span class="pill">锁区 ${esc(o.lockedRegion)}</span>` : ''}</td>
          <td class="mono">${esc(o.cardMasked || '-')}${(o.paymentAmount != null && o.paymentCurrency) ? `<div class="muted text-ok">实扣 ${esc(o.paymentAmount)} ${esc(o.paymentCurrency)}</div>` : ''}</td>
          <td>${
            o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM'
              ? `<span class="pill pill-warn">锁区卡单 · 待审批 (${esc(o.lockedRegion || '?')})</span>`
              : o.status === 'RUNNING' && o.stage === 'AWAITING_3DS'
                ? '<span class="pill pill-warn">等待 3DS 验证</span>'
                : statusPill(o.status)
          }${o.status === 'SUCCESS' && o.autoRenewCancelled ? ' <span class="pill pill-ok">已自动取消次月订阅</span>' : ''}</td>
          <td class="muted">${esc(fmtTime(o.createdAt))}</td>
        </tr>`).join('')
      : '<tr><td colspan="8" class="muted">暂无开通订单</td></tr>';
  } catch (err) {
    toast(err.message, 'bad');
  }
}

async function checkPortalUpdate({ silent = false } = {}) {
  const btn = $('btn-check-update');
  if (!silent && btn) {
    btn.disabled = true;
    btn.textContent = '检测中...';
  }
  try {
    const r = await api('/api/admin/update-check');
    if ($('portal-version-pill') && r.currentVersion) {
      $('portal-version-pill').textContent = `v${r.currentVersion}`;
    }
    const banner = $('update-banner');
    if (banner) {
      if (r.hasUpdate) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
              <span class="pill pill-warn">发现新版本 v${esc(r.latestVersion)}</span>
              <strong>${esc(r.title || '新版本可用')}</strong>
              <span class="muted" style="font-size:12px;">当前 v${esc(r.currentVersion)}${r.publishedAt ? ` · 发布于 ${esc(fmtTime(r.publishedAt))}` : ''}</span>
            </div>
            <pre style="margin:0;white-space:pre-wrap;font-family:inherit;font-size:12.5px;line-height:1.65;">${esc(r.changelog || '暂无更新说明')}</pre>
            ${r.downloadNote ? `<div class="muted" style="margin-top:6px;font-size:12px;">${esc(r.downloadNote)}</div>` : ''}
          </div>
          <div class="inline" style="gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary btn-sm" id="btn-apply-update" type="button" data-target-ver="${esc(r.latestVersion)}">一键在线更新到 v${esc(r.latestVersion)}</button>
            ${r.portalUrl ? `<a class="btn btn-ghost btn-sm" href="${esc(r.portalUrl)}" target="_blank" rel="noopener">官网下载包</a>` : ''}
          </div>
        </div>
        <div id="update-apply-progress" class="muted" style="display:none;margin-top:8px;font-size:12.5px;"></div>`;
      } else if (!silent) {
        banner.style.display = 'block';
        banner.innerHTML = `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <div>
            <span class="pill pill-ok">已是最新版本 v${esc(r.currentVersion)}</span>
            <strong style="margin-left:8px;">${esc(r.title || '')}</strong>
            ${r.changelog ? `<pre style="margin:8px 0 0;white-space:pre-wrap;font-family:inherit;font-size:12.5px;line-height:1.65;">${esc(r.changelog)}</pre>` : ''}
          </div>
          <button class="btn btn-ghost btn-sm" id="btn-apply-update" type="button" data-target-ver="${esc(r.latestVersion)}">重新同步最新版本</button>
        </div>
        <div id="update-apply-progress" class="muted" style="display:none;margin-top:8px;font-size:12.5px;"></div>`;
      }
      const applyBtn = $('btn-apply-update');
      if (applyBtn) {
        applyBtn.addEventListener('click', () => handleApplySelfUpdate(applyBtn));
      }
    }
    if (!silent) {
      toast(r.hasUpdate ? `发现新版本 v${r.latestVersion}` : `当前已是最新版本 v${r.currentVersion}`, 'ok');
    }
  } catch (err) {
    if (!silent) toast(err.message || '检测更新失败', 'bad');
  } finally {
    if (!silent && btn) {
      btn.disabled = false;
      btn.textContent = '检测更新';
    }
  }
}

async function handleApplySelfUpdate(btn) {
  const targetVer = btn?.dataset?.targetVer || '最新';
  if (!confirm(`确认立即一键在线更新至 v${targetVer}？\n\n更新过程会自动保留您的数据库、卡池和 .env 配置，并先备份旧版本文件；完成后服务将自动重启（约 3–8 秒）。`)) {
    return;
  }
  const progress = $('update-apply-progress');
  btn.disabled = true;
  const origText = btn.textContent;
  btn.textContent = '正在拉取更新包...';
  if (progress) {
    progress.style.display = 'block';
    progress.textContent = '⏳ 正在从主站拉取更新包并校验文件 SHA-256 完整性...';
  }
  try {
    const res = await api('/api/admin/update-apply', { method: 'POST', body: '{}' });
    toast(res.message || `已更新至 v${res.toVersion}`, 'ok');
    if (progress) {
      progress.textContent = res.restarting
        ? `✅ 已写入 v${res.toVersion}（共 ${res.fileCount} 个文件），服务正在自动重启，页面将在恢复后自动刷新...`
        : `✅ 已写入 v${res.toVersion}（共 ${res.fileCount} 个文件），请刷新页面或重启服务生效。`;
    }
    if (res.restarting) {
      btn.textContent = '等待服务重启...';
      const startedAt = Date.now();
      const waitReconnect = async () => {
        await new Promise((r) => setTimeout(r, 1800));
        while (Date.now() - startedAt < 45_000) {
          try {
            const h = await fetch(`/health?t=${Date.now()}`, { cache: 'no-store' });
            if (h.ok) {
              toast(`已升级至 v${res.toVersion}，正在刷新后台...`, 'ok');
              setTimeout(() => location.reload(), 600);
              return;
            }
          } catch { /* restarting */ }
          await new Promise((r) => setTimeout(r, 1500));
        }
        if (progress) progress.textContent = '⚠️ 等待重启超时，请手动刷新页面确认服务状态。';
        btn.disabled = false;
        btn.textContent = origText;
      };
      waitReconnect();
    } else {
      btn.disabled = false;
      btn.textContent = origText;
    }
  } catch (err) {
    toast(err.message || '一键更新失败', 'bad');
    if (progress) progress.textContent = `❌ 更新失败：${err.message || '未知错误'}`;
    btn.disabled = false;
    btn.textContent = origText;
  }
}

$('btn-check-update')?.addEventListener('click', () => checkPortalUpdate({ silent: false }));
$('btn-refresh-overview').addEventListener('click', loadOverview);
$('btn-test-upstream-quick').addEventListener('click', async () => {
  const box = $('upstream-quick-result');
  box.style.display = 'block';
  box.innerHTML = '<span class="muted">正在检测上游 API 连通性...</span>';
  try {
    const r = await api('/api/admin/settings/test-upstream', { method: 'POST', body: '{}' });
    box.innerHTML = `<span class="pill pill-ok">上游连通正常</span> <strong>${esc(r.baseUrl)}</strong>`
      + (r.credits !== undefined && r.credits !== null ? ` · 上游剩余次数：<strong>${esc(r.credits)}</strong>` : '')
      + ` · 可用套餐数：<strong>${(r.plans || []).length}</strong>`;
    toast('上游 API 连接正常', 'ok');
  } catch (err) {
    box.innerHTML = `<span class="pill pill-bad">连接失败</span> ${esc(err.message)}`;
    toast(err.message, 'bad');
  }
});

// ---------- 3. Plans ----------
function formatPlanModeSummary(p) {
  if ((p.serviceType || 'gemini') === 'gpt') {
    return `<span class="pill pill-ok">ChatGPT</span>${p.defaultCurrency ? ` <span class="muted">${esc(p.defaultCurrency)}</span>` : ''}`;
  }
  const modeMap = { new: '新购', upgrade_annual: '升级年付', upgrade_ultra: '升级Ultra' };
  const bindMap = { pool_card: '卡池绑卡', existing_card: '已有卡', auto: '已有卡/未绑卡自选' };
  const m = modeMap[p.orderMode || 'new'] || '新购';
  const bm = bindMap[p.cardBindMode || 'pool_card'] || '卡池绑卡';
  return `<span class="pill pill-info">Gemini · ${esc(m)}</span> <span class="muted">${esc(bm)}</span>`;
}

async function loadPlans() {
  try {
    await loadPlansCache();
    $('plans-body').innerHTML = appState.plans.map((p) => `<tr>
      <td>${esc(p.sortOrder)}</td>
      <td>
        <div><strong>${esc(p.name)}</strong> ${p.badge ? `<span class="pill pill-info">${esc(p.badge)}</span>` : ''}</div>
        <div style="margin-top:4px;font-size:12px;">${formatPlanModeSummary(p)}</div>
      </td>
      <td class="mono">${esc(p.upstreamPlanId)}</td>
      <td>${esc(p.storage || '-')} / ${esc(p.displayPrice || '-')}</td>
      <td>${esc(p.defaultCountry)} · ${p.allowUserCountry ? '允许自选' : '锁定地区'}</td>
      <td class="mono">${esc(p.cardGroupTag || '不限分组')}</td>
      <td>${p.enabled ? '<span class="pill pill-ok">启用</span>' : '<span class="pill pill-muted">停用</span>'}</td>
      <td class="inline">
        <button class="btn btn-ghost btn-xs" data-plan-edit="${esc(p.id)}">编辑</button>
        <button class="btn btn-danger btn-xs" data-plan-del="${esc(p.id)}">删除</button>
      </td>
    </tr>`).join('');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function openPlanModal(existing = null) {
  const p = existing || {
    serviceType: 'gemini', orderMode: 'new', cardBindMode: 'pool_card',
    name: '', upstreamPlanId: 'GEMINI_PRO', badge: '', storage: '5 TB 云存储',
    displayPrice: '月付订阅', description: '', defaultCountry: 'JP', defaultCurrency: '',
    allowUserCountry: true, cardGroupTag: '', enabled: true, sortOrder: 100
  };
  const svc = p.serviceType || 'gemini';
  const orderMode = p.orderMode || 'new';
  const cardBindMode = p.cardBindMode || (orderMode === 'new' ? 'pool_card' : 'auto');
  const countryOpts = appState.countries.map((c) => `<option value="${esc(c.code)}" ${c.code === p.defaultCountry ? 'selected' : ''}>${esc(c.flag || '')} ${esc(c.name)} (${esc(c.code)})</option>`).join('');
  openModal(existing ? '编辑套餐' : '新增套餐', `
    <form id="plan-form" class="form-grid">
      <label>业务类型
        <select name="serviceType" id="pf-service-type" class="input">
          <option value="gemini" ${svc === 'gemini' ? 'selected' : ''}>Google AI (Gemini)</option>
          <option value="gpt" ${svc === 'gpt' ? 'selected' : ''}>ChatGPT (XY GPT 上游)</option>
        </select>
      </label>
      <label>套餐名称<input name="name" class="input" value="${esc(p.name)}" required></label>
      <label>上游 Plan ID
        <input name="upstreamPlanId" id="pf-upstream-id" class="input mono" value="${esc(p.upstreamPlanId)}" placeholder="${svc === 'gpt' ? 'plus / pro5 / pro20' : 'GEMINI_PLUS / GEMINI_PRO / GEMINI_PRO_ANNUAL / GEMINI_ULTRA_5X'}" required>
      </label>
      <label id="pf-order-mode-wrap" class="${svc === 'gpt' ? 'hidden' : ''}">办理模式（Gemini）
        <select name="orderMode" class="input">
          <option value="new" ${orderMode === 'new' ? 'selected' : ''}>新购开通 (new)</option>
          <option value="upgrade_annual" ${orderMode === 'upgrade_annual' ? 'selected' : ''}>同套餐升级年付 (upgrade_annual)</option>
          <option value="upgrade_ultra" ${orderMode === 'upgrade_ultra' ? 'selected' : ''}>升级 Ultra 套餐 (upgrade_ultra)</option>
        </select>
      </label>
      <label id="pf-card-bind-wrap" class="${svc === 'gpt' ? 'hidden' : ''}">升级/绑卡方式（Gemini）
        <select name="cardBindMode" class="input">
          <option value="pool_card" ${cardBindMode === 'pool_card' ? 'selected' : ''}>未绑卡 · 从卡池自动绑卡</option>
          <option value="existing_card" ${cardBindMode === 'existing_card' ? 'selected' : ''}>已有卡 · 复用账号已绑卡并记录尾号</option>
          <option value="auto" ${cardBindMode === 'auto' ? 'selected' : ''}>兼容已有卡/未绑卡（前台由用户选择）</option>
        </select>
      </label>
      <label id="pf-currency-wrap" class="${svc === 'gpt' ? '' : 'hidden'}">结算币种（GPT 可选，留空跟随国家）
        <input name="defaultCurrency" class="input mono" value="${esc(p.defaultCurrency || '')}" placeholder="如 PHP / USD / TRY">
      </label>
      <label>角标（可选）<input name="badge" class="input" value="${esc(p.badge)}" placeholder="热门 / 升级年付 / GPT 热门"></label>
      <label>容量 / 权益说明<input name="storage" class="input" value="${esc(p.storage)}"></label>
      <label>展示价格文案<input name="displayPrice" class="input" value="${esc(p.displayPrice)}"></label>
      <label>默认开通国家<select name="defaultCountry" class="input">${countryOpts}</select></label>
      <label>指定卡池分组（留空表示全部可用卡）<input name="cardGroupTag" class="input mono" value="${esc(p.cardGroupTag)}" placeholder="例如 ultra-pool"></label>
      <label>排序值（越小越靠前）<input name="sortOrder" class="input" type="number" value="${esc(p.sortOrder)}"></label>
      <label class="span-2">套餐描述<textarea name="description" class="input" rows="3">${esc(p.description)}</textarea></label>
      <label class="check-line"><input type="checkbox" name="allowUserCountry" ${p.allowUserCountry ? 'checked' : ''}> 允许用户在前台切换国家地区</label>
      <label class="check-line"><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''}> 启用该套餐</label>
      <div class="span-2"><button class="btn btn-primary full" type="submit">保存套餐</button></div>
    </form>
  `);
  $('pf-service-type')?.addEventListener('change', (ev) => {
    const isGpt = ev.target.value === 'gpt';
    $('pf-order-mode-wrap')?.classList.toggle('hidden', isGpt);
    $('pf-card-bind-wrap')?.classList.toggle('hidden', isGpt);
    $('pf-currency-wrap')?.classList.toggle('hidden', !isGpt);
    const upInput = $('pf-upstream-id');
    if (upInput) {
      upInput.placeholder = isGpt ? 'plus / pro5 / pro20' : 'GEMINI_PLUS / GEMINI_PRO / GEMINI_PRO_ANNUAL / GEMINI_ULTRA_5X';
    }
  });
  $('plan-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      serviceType: fd.get('serviceType'),
      orderMode: fd.get('orderMode'),
      cardBindMode: fd.get('cardBindMode'),
      defaultCurrency: fd.get('defaultCurrency'),
      name: fd.get('name'),
      upstreamPlanId: fd.get('upstreamPlanId'),
      badge: fd.get('badge'),
      storage: fd.get('storage'),
      displayPrice: fd.get('displayPrice'),
      defaultCountry: fd.get('defaultCountry'),
      cardGroupTag: fd.get('cardGroupTag'),
      sortOrder: Number(fd.get('sortOrder')),
      description: fd.get('description'),
      allowUserCountry: fd.get('allowUserCountry') === 'on',
      enabled: fd.get('enabled') === 'on'
    };
    try {
      if (existing) {
        await api(`/api/admin/plans/${encodeURIComponent(existing.id)}`, { method: 'PUT', body: JSON.stringify(payload) });
      } else {
        await api('/api/admin/plans', { method: 'POST', body: JSON.stringify(payload) });
      }
      closeModal();
      toast('套餐已保存', 'ok');
      loadPlans();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
}

$('btn-open-plan-modal').addEventListener('click', () => openPlanModal(null));
$('btn-sync-plans').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/plans/sync-upstream', { method: 'POST', body: '{}' });
    toast(`同步完成：上游共 ${r.upstreamPlans.length} 个套餐，新增 ${r.added.length} 个`, 'ok');
    loadPlans();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

// ---------- 4. Orders ----------
function isOrderDeletable(order) {
  return Boolean(order) && !['PENDING', 'RUNNING', 'SUBMITTING'].includes(order.status);
}

function renderOrdersSelection() {
  const selected = appState.selectedOrderIds;
  const deletableOrders = appState.orders.filter(isOrderDeletable);
  const deletableIds = new Set(deletableOrders.map((order) => order.id));
  appState.selectedOrderIds = new Set([...selected].filter((id) => deletableIds.has(id)));

  document.querySelectorAll('#orders-body [data-order-select]').forEach((checkbox) => {
    const isSelected = appState.selectedOrderIds.has(checkbox.dataset.orderSelect);
    checkbox.checked = isSelected;
    checkbox.closest('tr')?.classList.toggle('is-selected', isSelected);
  });

  const total = deletableOrders.length;
  const selectedCount = appState.selectedOrderIds.size;
  const selectAll = $('order-select-all');
  if (selectAll) {
    selectAll.disabled = total === 0;
    selectAll.checked = total > 0 && selectedCount === total;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < total;
  }
  $('order-selected-count').textContent = String(selectedCount);
  $('btn-batch-delete-orders').disabled = selectedCount === 0;
}

async function loadOrders() {
  try {
    const qs = new URLSearchParams({
      ownerId: $('ord-filter-owner')?.value || '',
      status: $('ord-filter-status').value,
      country: $('ord-filter-country').value.trim(),
      q: $('ord-filter-q').value.trim()
    });
    const res = await api(`/api/admin/orders?${qs}`);
    appState.orders = res.orders || [];
    const deletableIds = new Set(appState.orders.filter(isOrderDeletable).map((order) => order.id));
    appState.selectedOrderIds = new Set([...appState.selectedOrderIds].filter((id) => deletableIds.has(id)));
    $('orders-body').innerHTML = appState.orders.length
      ? appState.orders.map((o) => {
        const canDelete = isOrderDeletable(o);
        const isSelected = appState.selectedOrderIds.has(o.id);
        const isGpt = (o.serviceType || 'gemini') === 'gpt';
        const modeMap = { new: '新购', upgrade_annual: '升级年付', upgrade_ultra: '升级Ultra' };
        const modeLabel = isGpt
          ? '<span class="pill pill-ok">GPT</span>'
          : `<span class="pill pill-info">${esc(modeMap[o.orderMode || 'new'] || '新购')}${o.useExistingCard ? ' · 已有卡' : ''}</span>`;
        const boundLast4 = o.boundCardLast4 || (String(o.cardMasked || '').match(/(\d{4})\b/)?.[1] || '');
        return `<tr class="${isSelected ? 'is-selected' : ''}">
          <td class="order-select-cell"><input class="order-select-checkbox" type="checkbox" data-order-select="${esc(o.id)}" aria-label="选择订单 ${esc(o.orderNo)}" ${canDelete ? '' : 'disabled title="进行中的订单不可删除"'} ${isSelected ? 'checked' : ''}></td>
          <td class="mono"><strong>${esc(o.orderNo)}</strong></td>
          <td><span class="pill ${o.ownerRole === 'member' ? 'pill-info' : 'pill-muted'}">${esc(o.ownerName || 'admin')}</span></td>
          <td><div>${esc(o.planName)}</div><div style="margin-top:3px;">${modeLabel}</div></td>
          <td class="mono">${esc(o.email || '-')}</td>
          <td>${esc(o.countryCode)}${o.currency ? `<span class="muted">/${esc(o.currency)}</span>` : ''}${o.lockedRegion ? ` <span class="pill">锁区 ${esc(o.lockedRegion)}</span>` : ''}</td>
          <td class="mono">
            <div>${esc(o.cardMasked || '-')}</div>
            ${boundLast4 ? `<div style="margin-top:2px;"><span class="pill pill-warn">绑定尾号 ${esc(boundLast4)}</span></div>` : ''}
            ${o.adminCardNote ? `<div class="muted" style="font-size:11px;margin-top:2px;">备注：${esc(o.adminCardNote)}</div>` : ''}
            ${(o.paymentAmount != null && o.paymentCurrency) ? `<div class="muted text-ok">实扣 ${esc(o.paymentAmount)} ${esc(o.paymentCurrency)}</div>` : ''}
          </td>
          <td class="wrap-cell">
            <div>${
              o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM'
                ? `<span class="pill pill-warn">锁区卡单 · 待审批 (${esc(o.lockedRegion || '?')})</span>`
                : o.status === 'RUNNING' && o.stage === 'AWAITING_3DS'
                  ? '<span class="pill pill-warn">等待 3DS 验证</span>'
                  : statusPill(o.status)
            }${o.status === 'SUCCESS' && o.autoRenewCancelled ? ' <span class="pill pill-ok">已自动取消次月订阅</span>' : ''} <span class="muted">${esc(o.stageLabel || '')}</span></div>
            ${o.status === 'FAILED' && o.errorMessage ? `<div class="text-bad" style="font-size:12px;margin-top:3px;">${esc(cleanReason(o.errorMessage))}</div>` : ''}
          </td>
          <td class="muted"><div>${esc(fmtTime(o.createdAt))}</div><div>用时 <strong>${esc(calcOrderDuration(o))}</strong></div></td>
          <td class="inline">
            ${o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM' ? `<button class="btn btn-primary btn-xs" data-ord-region-confirm="${esc(o.id)}">锁区审批 (${esc(o.lockedRegion || '?')})</button>` : ''}
            ${o.status === 'RUNNING' && o.stage === 'AWAITING_3DS' ? `<button class="btn btn-primary btn-xs" data-ord-3ds="${esc(o.id)}">人工 3DS 验证</button>` : ''}
            <button class="btn btn-ghost btn-xs" data-ord-detail="${esc(o.id)}">详情</button>
            ${['RUNNING', 'SUBMITTING'].includes(o.status) ? `<button class="btn btn-secondary btn-xs" data-ord-sync="${esc(o.id)}">同步</button><button class="btn btn-danger btn-xs" data-ord-cancel="${esc(o.id)}">取消</button>` : ''}
            ${canDelete ? `<button class="btn btn-danger btn-xs" data-ord-del="${esc(o.id)}" title="一键删除该订单记录">一键删除</button>` : ''}
          </td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="10" class="muted">暂无开通订单</td></tr>';
    renderOrdersSelection();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

$('btn-load-orders').addEventListener('click', loadOrders);
$('btn-filter-orders').addEventListener('click', loadOrders);
$('ord-filter-owner')?.addEventListener('change', loadOrders);

$('btn-batch-delete-orders').addEventListener('click', async () => {
  const ids = [...appState.selectedOrderIds];
  if (!ids.length) return;
  if (!confirm(`确认批量删除选中的 ${ids.length} 笔订单？删除后订单记录将无法恢复。`)) return;

  const btn = $('btn-batch-delete-orders');
  btn.disabled = true;
  try {
    const r = await api('/api/admin/orders/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids })
    });
    appState.selectedOrderIds.clear();
    if (r.deletedCount > 0) {
      const missingHint = r.missingIds?.length ? `，另有 ${r.missingIds.length} 笔已不存在` : '';
      toast(`已批量删除 ${r.deletedCount} 笔订单${missingHint}`, 'ok');
    } else {
      toast('选中的订单已不存在，列表已刷新', 'info');
    }
    await loadOrders();
  } catch (err) {
    toast(err.message, 'bad');
    renderOrdersSelection();
  }
});

function openRegionConfirmModal(orderId) {
  const cached = appState.orders.find((x) => x.id === orderId) || { id: orderId, orderNo: orderId };
  let closed = false;
  let pollTimer = null;
  let currentLocked = cached.lockedRegion || cached.regionConfirm?.lockedRegion || '';

  const stop = () => {
    closed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  openModal(`锁区卡单审批 · ${cached.orderNo || orderId}`, `
    <div class="three-ds-meta" style="margin-bottom:10px;">
      <div><strong>订单：</strong><span class="mono">${esc(cached.orderNo || orderId)}</span> · <strong>账号：</strong><span class="mono">${esc(cached.email || '-')}</span> · <strong>卡片：</strong><span class="mono">${esc(cached.cardMasked || '-')}</span></div>
      <div id="rc-countdown" class="mono muted">同步状态中...</div>
    </div>
    <div id="rc-banner" class="three-ds-prompt" style="margin-bottom:12px;">正在读取上游支付锁区详情...</div>
    <div class="form-grid" style="margin-bottom:14px;">
      <div><span class="muted">原下单地区</span><div id="rc-order-region" class="mono"><strong>${esc(cached.countryCode || '-')}</strong></div></div>
      <div><span class="muted">账号支付锁区（只能该区提交）</span><div id="rc-locked-region" class="mono"><strong style="color:var(--warn,#d97706);">${esc(currentLocked || '读取中')}</strong></div></div>
      <div><span class="muted">目标套餐</span><div>${esc(cached.planName || '-')} (${esc(cached.upstreamPlanId || '-')})</div></div>
      <div><span class="muted">使用模式</span><div>个人直用</div></div>
    </div>
    <div class="muted" style="font-size:12px;margin-bottom:12px;">提示：该 Google 账号的支付资料已锁定在上方国家，Google 仅允许按锁定地区继续提交订阅付款，无法切换其他地区。如同意按锁定地区继续扣款请点击「继续执行」；如不同意请点击「拒绝并取消订单」。</div>
    <div class="inline" style="gap:10px;flex-wrap:wrap;">
      <button id="rc-btn-continue" class="btn btn-primary" type="button">✅ 按锁定地区 (${esc(currentLocked || '锁定区')}) 继续执行付款</button>
      <button id="rc-btn-cancel" class="btn btn-danger" type="button">❌ 拒绝并取消订单</button>
    </div>
  `, { onClose: stop });

  const bannerEl = $('rc-banner');
  const countdownEl = $('rc-countdown');
  const lockedEl = $('rc-locked-region');
  const btnContinue = $('rc-btn-continue');
  const btnCancel = $('rc-btn-cancel');

  const refreshState = async () => {
    if (closed) return;
    try {
      const r = await api(`/api/admin/orders/${encodeURIComponent(orderId)}/region-confirm`);
      if (closed) return;
      const ord = r.order || {};
      const rc = r.regionConfirm || null;
      currentLocked = r.lockedRegion || rc?.lockedRegion || ord.lockedRegion || currentLocked;
      if (lockedEl) lockedEl.innerHTML = `<strong style="color:var(--warn,#d97706);">${esc(currentLocked || '-')}</strong>`;
      if (btnContinue) btnContinue.textContent = `✅ 按锁定地区 (${currentLocked || '锁定区'}) 继续执行付款`;

      if (ord.status === 'SUCCESS') {
        bannerEl.textContent = '✅ 订单已按锁定地区成功完成付款与订阅激活！';
        countdownEl.textContent = '已完成';
        if (btnContinue) btnContinue.disabled = true;
        if (btnCancel) btnCancel.disabled = true;
        stop();
        loadOrders();
        return;
      }
      if (ord.status === 'FAILED' || ord.status === 'CANCELLED') {
        bannerEl.textContent = `❌ 订单已结束：${cleanReason(ord.errorMessage || ord.stageLabel || ord.status)}`;
        countdownEl.textContent = '已结束';
        if (btnContinue) btnContinue.disabled = true;
        if (btnCancel) btnCancel.disabled = true;
        stop();
        loadOrders();
        return;
      }
      if (String(r.upstreamStatus || '').toUpperCase() !== 'AWAITING_REGION_CONFIRM' && ord.stage !== 'AWAITING_REGION_CONFIRM') {
        bannerEl.textContent = `⏳ 锁区审批已处理，当前正在继续执行：${ord.stageLabel || r.upstreamStatus || '处理中'}`;
        countdownEl.textContent = '继续执行中';
        if (btnContinue) btnContinue.disabled = true;
        if (btnCancel) btnCancel.disabled = true;
        loadOrders();
        return;
      }
      bannerEl.textContent = rc?.message || `账号支付资料锁定在 ${currentLocked}，只能按锁定地区 ${currentLocked} 继续提交订阅付款。`;
      if (rc?.expiresAt) {
        const remainSec = Math.max(0, Math.round((new Date(rc.expiresAt).getTime() - Date.now()) / 1000));
        countdownEl.textContent = remainSec > 0 ? `剩余审批时间：${remainSec} 秒` : '即将超时';
      } else {
        countdownEl.textContent = '等待管理员审批';
      }
    } catch (err) {
      if (!closed) bannerEl.textContent = `获取锁区状态失败：${err.message}`;
    }
  };

  const submitDecision = async (action) => {
    if (closed) return;
    if (action === 'cancel' && !confirm(`确认拒绝锁区（${currentLocked || '其他区'}）订单并取消？取消后不扣款。`)) return;
    btnContinue.disabled = true;
    btnCancel.disabled = true;
    try {
      await api(`/api/admin/orders/${encodeURIComponent(orderId)}/region-confirm`, {
        method: 'POST',
        body: JSON.stringify(action === 'continue' ? { action: 'continue', confirmRegion: currentLocked } : { action: 'cancel' })
      });
      toast(action === 'continue' ? `已确认按锁定地区 ${currentLocked} 继续付款` : '已发送取消指令', 'ok');
      setTimeout(() => { if (!closed) refreshState(); }, 900);
      loadOrders();
    } catch (err) {
      toast(err.message || '审批提交失败', 'bad');
      btnContinue.disabled = false;
      btnCancel.disabled = false;
    }
  };

  btnContinue.addEventListener('click', () => submitDecision('continue'));
  btnCancel.addEventListener('click', () => submitDecision('cancel'));

  refreshState();
  pollTimer = setInterval(refreshState, 2500);
}

function openThreeDsModal(orderId) {
  const cached = appState.orders.find((x) => x.id === orderId) || { id: orderId, orderNo: orderId };
  let closed = false;
  let pollTimer = null;
  let lastShotVer = null;
  let busyAction = false;
  const novncScope = encodeURIComponent(`order:${cached.orderNo || orderId}`);

  const stop = () => {
    closed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  openModal(`人工 3DS 安全验证 · ${cached.orderNo || orderId}`, `
    <div class="three-ds-meta">
      <div><strong>订单：</strong><span class="mono">${esc(cached.orderNo || orderId)}</span> · <strong>账号：</strong><span class="mono">${esc(cached.email || '-')}</span> · <strong>卡片：</strong><span class="mono">${esc(cached.cardMasked || '-')}</span></div>
      <div id="tds-countdown" class="mono muted">同步状态中...</div>
    </div>
    <div id="tds-prompt" class="three-ds-prompt">正在加载上游发卡行 3DS 验证页面...</div>
    <div id="tds-screen-wrap" class="three-ds-screen-wrap">
      <span id="tds-screen-empty" class="muted" style="color:#cbd5e1;font-size:13px;">正在获取实时画面...</span>
      <img id="tds-screen-img" class="three-ds-screen-img hidden" alt="3DS 验证页面实时画面">
    </div>
    <div class="muted" style="font-size:12px;margin-bottom:10px;">提示：可直接点击上方截图中的按钮或输入框，或使用下方快捷按钮与验证码输入框完成发卡行 3DS 验证。</div>
    <div class="three-ds-controls">
      <div id="tds-detected-btns" class="three-ds-actions"></div>
      <div class="three-ds-code-row">
        <input id="tds-otp-input" class="input mono" type="text" placeholder="输入发卡行短信 / App 验证码（OTP）" autocomplete="one-time-code">
        <button id="tds-btn-submit-code" class="btn btn-primary" type="button">提交验证码</button>
      </div>
      <div class="three-ds-actions">
        <button id="tds-btn-click-continue" class="btn btn-primary btn-sm" type="button">点击验证（打开银行页）</button>
        <button id="tds-btn-continue" class="btn btn-secondary btn-sm" type="button">已完成验证 · 继续订阅</button>
        <a class="btn btn-secondary btn-sm" href="/novnc?scope=${novncScope}" target="_blank" rel="noopener">打开人工验证工作台</a>
        <button id="tds-btn-refresh" class="btn btn-ghost btn-sm" type="button">刷新画面</button>
        <button id="tds-btn-cancel" class="btn btn-danger btn-sm" type="button">取消验证</button>
      </div>
    </div>
  `, { wide: true, onClose: stop });

  const imgEl = $('tds-screen-img');
  const emptyEl = $('tds-screen-empty');
  const promptEl = $('tds-prompt');
  const countdownEl = $('tds-countdown');
  const detectedBtnsEl = $('tds-detected-btns');
  const otpInput = $('tds-otp-input');
  const screenWrap = $('tds-screen-wrap');

  const loadScreenshot = async (force = false) => {
    if (closed) return;
    try {
      const r = await api(`/api/admin/orders/${encodeURIComponent(orderId)}/3ds/screenshot?format=base64`);
      if (closed) return;
      if (r.dataUrl) {
        imgEl.src = r.dataUrl;
        imgEl.classList.remove('hidden');
        emptyEl.classList.add('hidden');
        if (r.screenshotVersion != null) lastShotVer = r.screenshotVersion;
      } else if (force) {
        emptyEl.textContent = '暂未获取到验证画面，请稍候点击刷新';
      }
    } catch (err) {
      if (!closed && force) {
        emptyEl.textContent = err.message || '获取画面失败';
      }
    }
  };

  const sendAction = async (payload, okMsg) => {
    if (closed || busyAction) return;
    busyAction = true;
    try {
      await api(`/api/admin/orders/${encodeURIComponent(orderId)}/3ds/action`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      if (okMsg) toast(okMsg, 'ok');
      setTimeout(() => {
        if (!closed) {
          refreshState(true);
        }
      }, 900);
    } catch (err) {
      toast(err.message || '操作失败', 'bad');
    } finally {
      busyAction = false;
    }
  };

  const refreshState = async (forceShot = false) => {
    if (closed) return;
    try {
      const r = await api(`/api/admin/orders/${encodeURIComponent(orderId)}/3ds`);
      if (closed) return;
      const ord = r.order || {};
      const td = r.threeDs || null;

      if (ord.status === 'SUCCESS') {
        promptEl.textContent = '✅ 3DS 验证已通过，订阅已成功激活！';
        countdownEl.textContent = '已完成';
        stop();
        loadOrders();
        toast('订阅已成功激活！', 'ok');
        return;
      }
      if (ord.status === 'FAILED' || ord.status === 'CANCELLED') {
        promptEl.textContent = `❌ 订单已结束：${cleanReason(ord.errorMessage || ord.stageLabel || ord.status)}`;
        countdownEl.textContent = '已结束';
        stop();
        loadOrders();
        return;
      }
      if (String(r.upstreamStatus || '').toUpperCase() !== 'AWAITING_3DS' && ord.stage !== 'AWAITING_3DS') {
        promptEl.textContent = `⏳ 3DS 验证阶段已结束，当前正在继续执行：${ord.stageLabel || r.upstreamStatus || '处理中'}`;
        countdownEl.textContent = '继续执行中';
        loadOrders();
        return;
      }

      const promptText = td?.prompt || td?.message || '发卡行要求进行 3DS 安全验证，请点击「点击验证」或在画面中完成验证。';
      promptEl.textContent = promptText + (td?.lastActionStatus ? `（最近操作：${td.lastActionStatus}）` : '');

      if (td?.expiresAt) {
        const remainSec = Math.max(0, Math.round((new Date(td.expiresAt).getTime() - Date.now()) / 1000));
        countdownEl.textContent = remainSec > 0 ? `剩余超时：${remainSec} 秒` : '即将超时';
      } else {
        countdownEl.textContent = '等待验证中';
      }

      const btns = Array.isArray(td?.buttons) ? td.buttons.filter(Boolean).slice(0, 8) : [];
      detectedBtnsEl.innerHTML = btns.length
        ? `<span class="muted" style="font-size:12px;align-self:center;">页面按钮：</span>` + btns.map((b) => {
            const label = typeof b === 'string' ? b : (b.label || b.text || '');
            return label ? `<button class="btn btn-ghost btn-xs" type="button" data-tds-btn="${esc(label)}">${esc(label)}</button>` : '';
          }).join('')
        : '';

      const shotVer = td?.screenshotVersion ?? null;
      if (forceShot || (td?.hasScreenshot && (shotVer === null || shotVer !== lastShotVer))) {
        await loadScreenshot(forceShot);
      }
    } catch (err) {
      if (!closed) {
        promptEl.textContent = `获取 3DS 状态失败：${err.message}`;
      }
    }
  };

  imgEl.addEventListener('click', (ev) => {
    const rect = imgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    const dot = document.createElement('span');
    dot.className = 'three-ds-click-dot';
    dot.style.left = `${ev.clientX - screenWrap.getBoundingClientRect().left}px`;
    dot.style.top = `${ev.clientY - screenWrap.getBoundingClientRect().top}px`;
    screenWrap.appendChild(dot);
    setTimeout(() => dot.remove(), 750);
    sendAction({ action: 'click_point', x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) }, '已发送页面点击坐标');
  });

  detectedBtnsEl.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-tds-btn]');
    if (!b) return;
    sendAction({ action: 'click_button', label: b.dataset.tdsBtn }, `已点击按钮「${b.dataset.tdsBtn}」`);
  });

  $('tds-btn-click-continue').addEventListener('click', () => sendAction({ action: 'click_continue' }, '已触发点击验证'));
  $('tds-btn-submit-code').addEventListener('click', () => {
    const code = otpInput.value.trim();
    if (!code) return toast('请先输入验证码', 'bad');
    sendAction({ action: 'submit_code', code }, '已提交 3DS 验证码');
    otpInput.value = '';
  });
  otpInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      $('tds-btn-submit-code').click();
    }
  });
  $('tds-btn-continue').addEventListener('click', () => sendAction({ action: 'continue' }, '已通知继续完成订阅'));
  $('tds-btn-refresh').addEventListener('click', () => sendAction({ action: 'refresh' }, '正在刷新验证画面'));
  $('tds-btn-cancel').addEventListener('click', () => {
    if (!confirm('确认取消本次 3DS 验证？取消后该订单将结束。')) return;
    sendAction({ action: 'cancel' }, '已取消 3DS 验证');
  });

  refreshState(true);
  pollTimer = setInterval(() => refreshState(false), 2000);
}

// ---------- 5. Countries ----------
async function loadCountries() {
  try {
    await loadCountriesCache();
    $('countries-body').innerHTML = appState.countries.map((c) => `<tr>
      <td>${esc(c.sortOrder)}</td>
      <td class="mono"><strong>${esc(c.flag || '')} ${esc(c.code)}</strong></td>
      <td>${esc(c.name)} <span class="muted">${esc(c.enName || '')}</span></td>
      <td class="mono">${esc(c.currency || '-')}</td>
      <td class="mono muted">${esc(c.proxy ? c.proxy.replace(/\/\/[^@]+@/, '//***@') : '使用全局默认/直连')}</td>
      <td><strong>${esc(c.availableCards || 0)}</strong> 张 / <strong>${esc(c.remainingUses || 0)}</strong> 次</td>
      <td>${c.enabled ? '<span class="pill pill-ok">启用</span>' : '<span class="pill pill-muted">停用</span>'}</td>
      <td class="inline">
        <button class="btn btn-ghost btn-xs" data-country-edit="${esc(c.code)}">编辑</button>
        <button class="btn btn-danger btn-xs" data-country-del="${esc(c.code)}">删除</button>
      </td>
    </tr>`).join('');
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function openCountryModal(existing = null) {
  const c = existing || { code: '', name: '', enName: '', flag: '🌐', currency: 'USD', proxy: '', enabled: true, sortOrder: 100, note: '' };
  openModal(existing ? `编辑国家：${c.code}` : '新增国家地区', `
    <form id="country-form" class="form-grid">
      <label>国家二字码 (ISO)<input name="code" class="input mono" value="${esc(c.code)}" maxlength="2" ${existing ? 'readonly' : ''} placeholder="JP / US / TR" required></label>
      <label>中文名称<input name="name" class="input" value="${esc(c.name)}" required></label>
      <label>英文名称<input name="enName" class="input" value="${esc(c.enName)}"></label>
      <label>国旗 Emoji<input name="flag" class="input" value="${esc(c.flag)}"></label>
      <label>币种<input name="currency" class="input mono" value="${esc(c.currency)}"></label>
      <label>排序值<input name="sortOrder" class="input" type="number" value="${esc(c.sortOrder)}"></label>
      <label class="span-2">专属出口代理（传入上游 API proxy 字段，可选）<input name="proxy" class="input mono" value="${esc(c.proxy)}" placeholder="http://user:pass@ip:port 或 socks5://..."></label>
      <label class="span-2">备注<input name="note" class="input" value="${esc(c.note)}"></label>
      <label class="span-2 check-line"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> 启用该国家地区</label>
      <div class="span-2"><button class="btn btn-primary full" type="submit">保存国家地区</button></div>
    </form>
  `);
  $('country-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      code: fd.get('code'),
      name: fd.get('name'),
      enName: fd.get('enName'),
      flag: fd.get('flag'),
      currency: fd.get('currency'),
      proxy: fd.get('proxy'),
      sortOrder: Number(fd.get('sortOrder')),
      note: fd.get('note'),
      enabled: fd.get('enabled') === 'on'
    };
    try {
      await api('/api/admin/countries', { method: 'POST', body: JSON.stringify(payload) });
      closeModal();
      toast('国家地区已保存', 'ok');
      loadCountries();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
}
$('btn-open-country-modal').addEventListener('click', () => openCountryModal(null));

// ---------- 6. Card Pool ----------
function renderCardsSelection() {
  const selected = appState.selectedCardIds;
  document.querySelectorAll('#cards-body [data-card-select]').forEach((checkbox) => {
    const isSelected = selected.has(checkbox.dataset.cardSelect);
    checkbox.checked = isSelected;
    checkbox.closest('tr')?.classList.toggle('is-selected', isSelected);
  });

  const total = appState.cards.length;
  const selectedCount = selected.size;
  const selectAll = $('card-select-all');
  if (selectAll) {
    selectAll.disabled = total === 0;
    selectAll.checked = total > 0 && selectedCount === total;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < total;
  }

  $('card-selected-count').textContent = String(selectedCount);
  $('btn-batch-delete-cards').disabled = selectedCount === 0;
}

async function loadCards() {
  try {
    const qs = new URLSearchParams({
      status: $('card-filter-status').value,
      country: $('card-filter-country').value.trim(),
      groupTag: $('card-filter-group').value.trim(),
      q: $('card-filter-q').value.trim()
    });
    const res = await api(`/api/admin/cards?${qs}`);
    appState.cards = res.cards || [];
    const visibleIds = new Set(appState.cards.map((card) => card.id));
    appState.selectedCardIds = new Set([...appState.selectedCardIds].filter((id) => visibleIds.has(id)));
    const st = res.stats || {};
    $('cards-stats').innerHTML = [
      { label: '卡池总数', val: st.total || 0 },
      { label: '可用卡数（一卡一用）', val: st.active || 0 },
      { label: '已用 1 次 / 已禁用', val: `${st.usedDisabled || 0} / ${st.disabled || 0}` },
      { label: '拒付停用', val: st.declined || 0 }
    ].map((x) => `<div class="stat-box"><div class="stat-label">${esc(x.label)}</div><div class="stat-val">${esc(x.val)}</div></div>`).join('');

    $('cards-body').innerHTML = appState.cards.length
      ? appState.cards.map((c) => {
          const usedDisabledHint = c.status === 'disabled' && Number(c.usedCount || 0) >= 1
            ? `已用 ${c.usedCount} 次自动禁用${c.note ? ` · ${c.note}` : ''}`
            : (c.note || '');
          const billingCountry = c.billingCountry === 'US' ? 'United States' : (c.billingCountry || 'United States');
          const billingLocation = `${c.city || ''}${c.region ? `${c.city ? ', ' : ''}${c.region}` : ''}${c.postal ? ` ${c.postal}` : ''}`.trim();
          const statusActionBtn = c.status === 'active'
            ? `<button class="btn btn-ghost btn-xs" data-card-status="${esc(c.id)}" data-next="disabled">禁用</button>`
            : (Number(c.usedCount || 0) >= 1
              ? `<button class="btn btn-secondary btn-xs" data-card-reset="${esc(c.id)}">重置并启用</button>`
              : `<button class="btn btn-secondary btn-xs" data-card-status="${esc(c.id)}" data-next="active">启用</button>`);
          const isSelected = appState.selectedCardIds.has(c.id);
          return `<tr class="${isSelected ? 'is-selected' : ''}">
          <td class="card-select-cell"><input class="card-select-checkbox" type="checkbox" data-card-select="${esc(c.id)}" aria-label="选择卡片 ${esc(c.brand.toUpperCase())} ${esc(c.bin)}••••${esc(c.last4)}" ${isSelected ? 'checked' : ''}></td>
          <td class="mono"><button class="card-copy-btn" type="button" data-card-copy="${esc(c.id)}" data-copy-field="number" title="点击复制完整卡号" aria-label="复制 ${esc(c.brand.toUpperCase())} ${esc(c.bin)}••••${esc(c.last4)} 完整卡号"><strong>${esc(c.brand.toUpperCase())} ${esc(c.bin)}••••${esc(c.last4)}</strong>${copyIconSvg}</button></td>
          <td class="mono"><button class="card-copy-btn" type="button" data-card-copy="${esc(c.id)}" data-copy-field="exp" title="点击复制有效期" aria-label="复制有效期 ${esc(c.exp)}"><strong>${esc(c.exp)}</strong>${copyIconSvg}</button></td>
          <td class="mono"><button class="card-copy-btn" type="button" data-card-copy="${esc(c.id)}" data-copy-field="cvv" title="点击复制 CVV" aria-label="复制 CVV"><strong>CVV</strong>${copyIconSvg}</button></td>
          <td class="mono">${esc(c.country)}</td>
          <td class="wrap-cell billing-address-cell">
            <strong>${esc(c.address1 || '')}</strong>
            <div class="muted">${esc(billingLocation)} · ${esc(billingCountry)}</div>
          </td>
          <td class="mono">${esc(c.groupTag)}</td>
          <td><strong>${esc(c.usedCount)}</strong> / 1${c.inUseCount ? ` <span class="muted">(占用${c.inUseCount})</span>` : ''}</td>
          <td>${esc(c.cooldownSec || 0)}</td>
          <td class="wrap-cell">${statusPill(c.status)} <span class="muted">${esc(c.lastError || usedDisabledHint)}</span></td>
          <td class="inline">
            ${statusActionBtn}
            <button class="btn btn-danger btn-xs" data-card-del="${esc(c.id)}">删</button>
          </td>
        </tr>`;
        }).join('')
      : '<tr><td colspan="11" class="muted">卡池为空，请点击右上角添加单张卡或批量导入</td></tr>';
    renderCardsSelection();
  } catch (err) {
    toast(err.message, 'bad');
  }
}

$('btn-load-cards').addEventListener('click', loadCards);

$('btn-batch-delete-cards').addEventListener('click', async () => {
  const ids = [...appState.selectedCardIds];
  if (!ids.length) return;
  if (!confirm(`确认永久删除选中的 ${ids.length} 张卡片？删除后卡号、CVV 等信息将无法恢复。`)) return;

  const btn = $('btn-batch-delete-cards');
  btn.disabled = true;
  try {
    const res = await api('/api/admin/cards/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids })
    });
    appState.selectedCardIds.clear();
    if (res.deletedCount > 0) {
      const missingHint = res.missingIds?.length ? `，另有 ${res.missingIds.length} 张已不存在` : '';
      toast(`已永久删除 ${res.deletedCount} 张卡片${missingHint}`, 'ok');
    } else {
      toast('选中的卡片已不存在，列表已刷新', 'info');
    }
    await loadCards();
  } catch (err) {
    toast(err.message, 'bad');
    renderCardsSelection();
  }
});

$('btn-open-card-modal').addEventListener('click', () => {
  const cOpts = '<option value="ANY">ANY（全国家通用）</option>'
    + appState.countries.map((c) => `<option value="${esc(c.code)}">${esc(c.flag || '')} ${esc(c.name)} (${esc(c.code)})</option>`).join('');
  openModal('添加单张支付卡（加密入库）', `
    <form id="card-single-form" class="form-grid">
      <label class="span-2">卡号（自动 Luhn + 卡组织校验）<input name="number" class="input mono" placeholder="4111111111111111" required></label>
      <label>有效期 (MM/YY)<input name="exp" class="input mono" placeholder="08/29" required></label>
      <label>CVV<input name="cvv" class="input mono" placeholder="123" required></label>
      <label>适用国家<select name="country" class="input">${cOpts}</select></label>
      <label>卡池分组标签<input name="groupTag" class="input mono" value="default" placeholder="default / ultra-pool"></label>
      <label>可用次数（一卡一用）<input name="maxUses" class="input" type="number" min="1" max="1" value="1" readonly></label>
      <label>单卡冷却时间(秒)<input name="cooldownSec" class="input" type="number" min="0" value="0"></label>
      <label>持卡人姓名（留空自动生成）<input name="holder" class="input" placeholder="LI BAI"></label>
      <div class="span-2 twofa-banner">每张卡必须固定绑定 Dover, Delaware 免税账单地址；留空会自动分配，填写非免税白名单地址时保存后也会自动换绑。</div>
      <label>邮编（留空自动绑定）<input name="postal" class="input" placeholder="19904 / 19901"></label>
      <label class="span-2">账单街道地址（可选，非免税白名单会自动校正）<input name="address1" class="input" placeholder="696 South West Street 或 824 Maryland Avenue"></label>
      <label>城市（可选）<input name="city" class="input" placeholder="Dover"></label>
      <label>州/省（可选）<input name="region" class="input" placeholder="DE"></label>
      <label class="span-2">备注<input name="note" class="input"></label>
      <div class="span-2"><button class="btn btn-primary full" type="submit">加密入库</button></div>
    </form>
  `);
  $('card-single-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    payload.maxUses = 1;
    payload.cooldownSec = Number(payload.cooldownSec);
    try {
      await api('/api/admin/cards', { method: 'POST', body: JSON.stringify(payload) });
      closeModal();
      toast('卡片已加密加入卡池', 'ok');
      loadCards();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
});

$('btn-open-card-batch').addEventListener('click', () => {
  const cOpts = '<option value="ANY">ANY（全国家通用）</option>'
    + appState.countries.map((c) => `<option value="${esc(c.code)}">${esc(c.flag || '')} ${esc(c.name)} (${esc(c.code)})</option>`).join('');
  openModal('批量导入卡池', `
    <form id="card-batch-form" class="form-grid">
      <label>默认适用国家<select name="country" class="input">${cOpts}</select></label>
      <label>默认分组标签<input name="groupTag" class="input mono" value="default"></label>
      <label>可用次数（一卡一用）<input name="maxUses" class="input" type="number" min="1" max="1" value="1" readonly></label>
      <label>默认冷却秒数<input name="cooldownSec" class="input" type="number" min="0" value="0"></label>
      <div class="span-2 sheet-upload-box" id="card-sheet-dropzone">
        <input id="card-sheet-input" type="file" accept=".xlsx,.csv,.tsv,.txt" class="hidden">
        <div class="sheet-upload-row">
          <button class="btn btn-secondary btn-sm" id="btn-pick-card-sheet" type="button">上传表格 (.xlsx / .csv)</button>
          <span class="muted" id="card-sheet-status">支持拖拽或选择 Excel (.xlsx) / CSV 表格，仅自动提取「卡号、有效期、安全码」</span>
        </div>
      </div>
      <label class="span-2">每行一张卡（支持空格分隔 <code>卡号 MM/YY CVV</code>、<code>卡号|MM/YY|CVV</code> 或上传上方表格自动提取；固定一卡一用，使用 1 次自动禁用）
        <textarea id="card-batch-text" name="text" class="input mono" rows="8" placeholder="5583252337582861 10/29 890"></textarea>
      </label>
      <div class="span-2"><button class="btn btn-primary full" type="submit">校验并批量入库</button></div>
    </form>
  `);

  async function handleCardSheetFile(file) {
    if (!file) return;
    const statusEl = $('card-sheet-status');
    const pickBtn = $('btn-pick-card-sheet');
    if (file.size > 10 * 1024 * 1024) {
      toast('表格文件不能超过 10MB', 'bad');
      return;
    }
    if (pickBtn) pickBtn.disabled = true;
    if (statusEl) statusEl.textContent = `正在解析 ${file.name}…`;
    try {
      const res = await fetch('/api/admin/cards/parse-sheet', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Sheet-Filename': encodeURIComponent(file.name)
        },
        body: file
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        closeModal();
        showAuthScreen();
        throw new Error('登录状态已失效，请重新登录');
      }
      if (!res.ok) {
        throw new Error(data.message || data.error || `解析失败 (${res.status})`);
      }
      const ta = $('card-batch-text');
      if (ta) ta.value = (data.lines || []).join('\n');
      const cols = data.detectedColumns || {};
      const colSummary = [cols.number, cols.exp, cols.cvv].filter(Boolean).join(' / ');
      const errHint = data.errorCount ? `，异常跳过 ${data.errorCount} 行` : '';
      if (statusEl) {
        statusEl.textContent = `已解析 ${data.filename || file.name} · 匹配列【${colSummary}】· 提取有效卡 ${data.validCount} 张${errHint}`;
      }
      toast(`表格解析完成：提取 ${data.validCount} 张有效卡${errHint}`, data.validCount > 0 ? 'ok' : 'bad');
    } catch (err) {
      if (statusEl) statusEl.textContent = `解析失败：${err.message}`;
      toast(err.message, 'bad');
    } finally {
      if (pickBtn) pickBtn.disabled = false;
      if ($('card-sheet-input')) $('card-sheet-input').value = '';
    }
  }

  $('btn-pick-card-sheet')?.addEventListener('click', () => {
    $('card-sheet-input')?.click();
  });
  $('card-sheet-input')?.addEventListener('change', (e) => {
    handleCardSheetFile(e.target?.files?.[0]);
  });
  const dropzone = $('card-sheet-dropzone');
  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      handleCardSheetFile(e.dataTransfer?.files?.[0]);
    });
  }

  $('card-batch-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const rawText = String(fd.get('text') || '').trim();
    if (!rawText) {
      toast('请先上传表格或粘贴卡密信息', 'bad');
      return;
    }
    try {
      const r = await api('/api/admin/cards/batch', {
        method: 'POST',
        body: JSON.stringify({
          text: rawText,
          defaults: {
            country: fd.get('country'),
            groupTag: fd.get('groupTag'),
            maxUses: 1,
            cooldownSec: Number(fd.get('cooldownSec'))
          }
        })
      });
      closeModal();
      toast(`导入完成：成功 ${r.addedCount} 张，重复跳过 ${r.skippedCount} 张，格式错误 ${r.parseErrorCount} 行`, 'ok');
      loadCards();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
});

// ---------- 7 & 8. Settings, TG & 2FA ----------
function setVal(id, val) {
  const el = $(id);
  if (el) el.value = val;
}
function setPlaceholder(id, val) {
  const el = $(id);
  if (el) el.placeholder = val;
}
function setChecked(id, val) {
  const el = $(id);
  if (el) el.checked = Boolean(val);
}

function renderRuntimeEnv(runtime) {
  const grid = $('runtime-env-grid');
  if (!grid) return;
  if (!runtime) {
    grid.innerHTML = '<div class="muted">暂无容器引导信息</div>';
    return;
  }
  const items = [
    ['监听地址 (HOST:PORT)', `${runtime.host || '0.0.0.0'}:${runtime.port || 10007}`],
    ['时区 (TZ)', runtime.tz || '-'],
    ['数据目录 (DATA_DIR)', runtime.dataDir || '-'],
    ['业务配置存储', runtime.configStorage || '-'],
    ['加密主密钥来源', runtime.masterKeySource || '-'],
    ['Node 运行时', runtime.nodeVersion || '-']
  ];
  grid.innerHTML = items.map(([k, v]) => `
    <div class="runtime-env-item">
      <div class="runtime-env-key">${esc(k)}</div>
      <div class="runtime-env-val mono">${esc(v)}</div>
    </div>
  `).join('');
}

function renderSettingsStatusPills(settings) {
  const wrap = $('settings-status-pills');
  if (!wrap) return;
  const c = settings.configured || {};
  wrap.innerHTML = [
    c.upstream ? '<span class="pill pill-ok">Gemini 上游已配置</span>' : '<span class="pill pill-warn">Gemini 上游未配置</span>',
    c.gpt ? '<span class="pill pill-ok">GPT 上游已配置</span>' : '<span class="pill pill-muted">GPT 未配置</span>',
    c.telegram ? '<span class="pill pill-ok">TG 通知已启用</span>' : '<span class="pill pill-muted">TG 未启用</span>'
  ].join('');
}

async function loadSettings() {
  try {
    const [{ settings, runtime }, { admin }] = await Promise.all([
      api('/api/admin/settings'),
      api('/api/admin/auth/me')
    ]);
    appState.settings = settings;
    renderAdminProfile(admin);
    renderSettingsStatusPills(settings);
    renderRuntimeEnv(runtime);

    // Settings form
    setVal('set-upstream-mode', settings.upstreamMode || 'platform_v1');
    setVal('set-upstream-url', settings.upstreamUrl || settings.defaultUpstreamUrl || '');
    setPlaceholder('set-upstream-url', settings.defaultUpstreamUrl || 'https://your-upstream.example');
    setVal('set-upstream-key', '');
    setPlaceholder('set-upstream-key', settings.hasUpstreamApiKey ? `已配置 (${settings.upstreamApiKeyMasked})，留空不修改` : 'gp_live_...');
    $('btn-clear-upstream-key')?.classList.toggle('hidden', !settings.hasUpstreamApiKey);
    setVal('set-gpt-upstream-url', settings.gptUpstreamUrl || settings.defaultGptUpstreamUrl || '');
    setPlaceholder('set-gpt-upstream-url', settings.defaultGptUpstreamUrl || 'https://your-gpt-upstream.example');
    setVal('set-gpt-card-key', '');
    setPlaceholder('set-gpt-card-key', settings.hasGptCardKey ? `已配置 (${settings.gptCardKeyMasked})，留空不修改` : 'XY-XXXXX-XXXXX');
    $('btn-clear-gpt-key')?.classList.toggle('hidden', !settings.hasGptCardKey);
    setVal('set-default-proxy', settings.defaultProxy || '');
    setVal('set-allowed-regions', Array.isArray(settings.allowedRegions) ? settings.allowedRegions.join(',') : '');
    setVal('set-card-strategy', settings.cardStrategy || 'least_used');
    setVal('set-poll-ms', settings.pollIntervalMs || 3000);
    setVal('set-timeout-sec', settings.orderTimeoutSec || 360);
    setVal('set-order-max-concurrent', settings.orderMaxConcurrent ?? 1);
    setVal('set-queue-gap-min', settings.orderQueueGapMinSec ?? 8);
    setVal('set-queue-gap-max', settings.orderQueueGapMaxSec ?? 20);
    setVal('set-low-card', settings.lowCardThreshold ?? 3);
    setVal('set-max-email-failures', settings.maxEmailFailures ?? 5);
    setVal('set-session-ttl-hours', settings.adminSessionTtlHours ?? 12);
    setChecked('set-extension-only-auth', settings.extensionOnlyAuth !== false);
    setChecked('set-cloud-login-enabled', Boolean(settings.cloudLoginEnabled));
    setChecked('set-pause-region-lock', settings.pauseOnRegionLock !== false);
    setChecked('set-auto-decline', settings.autoDeclineCardOnPaymentDeclined);
    setVal('set-site-name', settings.siteName || '');
    setVal('set-site-sub', settings.siteSubtitle || '');
    setVal('set-announcement', settings.announcement || '');
    setVal('set-support', settings.supportContact || '');
    setVal('set-site-url', settings.siteUrl || '');
    setVal('set-ext-url', settings.extensionDownloadUrl || '');
    setPlaceholder('set-ext-url', settings.defaultExtensionDownloadUrl || 'https://gemini.vpss.eu.cc/app');
    renderLocalExtensionStatus(settings.localExtensionFile || null);
    setChecked('set-maintenance', settings.maintenanceMode);
    setVal('set-maintenance-msg', settings.maintenanceMessage || '');
    setVal('set-trust-proxy', settings.trustProxy || 'loopback, linklocal, uniquelocal');
    setVal('set-upstream-allowlist', Array.isArray(settings.upstreamHostAllowlist) ? settings.upstreamHostAllowlist.join(', ') : '');
    setVal('set-gpt-allowlist', Array.isArray(settings.gptUpstreamHostAllowlist) ? settings.gptUpstreamHostAllowlist.join(', ') : '');
    setVal('set-tg-allowlist', Array.isArray(settings.tgApiBaseAllowlist) ? settings.tgApiBaseAllowlist.join(', ') : '');
    setChecked('set-portal-heartbeat', settings.portalHeartbeatEnabled !== false);
    setChecked('set-allow-loopback', Boolean(settings.allowLoopbackUpstream));

    // TG form
    setChecked('tg-enabled', settings.tgEnabled);
    setVal('tg-token', '');
    setPlaceholder('tg-token', settings.hasTgBotToken ? `已配置 (${settings.tgBotTokenMasked})，留空不修改` : '123456789:AAH...');
    $('btn-clear-tg-token')?.classList.toggle('hidden', !settings.hasTgBotToken);
    setVal('tg-chat-id', settings.tgChatId || '');
    setVal('tg-thread-id', settings.tgThreadId || '');
    setVal('tg-api-base', settings.tgApiBase || 'https://api.telegram.org');
    const ev = settings.tgEvents || {};
    setChecked('tg-ev-created', ev.orderCreated !== false);
    setChecked('tg-ev-success', ev.orderSuccess !== false);
    setChecked('tg-ev-failed', ev.orderFailed !== false);
    setChecked('tg-ev-3ds', ev.orderThreeDs !== false);
    setChecked('tg-ev-region-lock', ev.orderRegionLock !== false);
    setChecked('tg-ev-lowcard', ev.lowCard !== false);
    setChecked('tg-ev-login', ev.adminLogin !== false);
  } catch (err) {
    toast(err.message, 'bad');
  }
}

// ---------- 6B. Members & Quota Isolation ----------
function generateRandomAccessCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(10);
  (window.crypto || crypto).getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return `MEM-${out.slice(0, 5)}-${out.slice(5, 10)}`;
}

function fallbackCopyText(text) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;';
  document.body.appendChild(textarea);

  const selection = document.getSelection?.();
  const ranges = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) ranges.push(selection.getRangeAt(i));
  }

  textarea.focus({ preventScroll: true });
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  textarea.remove();

  if (selection) {
    selection.removeAllRanges();
    ranges.forEach((range) => selection.addRange(range));
  }
  return copied;
}

async function copyTextWithToast(text, label = '内容') {
  if (!text) return false;
  let copied = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (!copied) copied = fallbackCopyText(text);
  toast(copied ? `${label}已复制到剪贴板` : '复制失败，请手动选中复制', copied ? 'ok' : 'bad');
  return copied;
}

function showAccessCodeModal({ name, accessCode, quotaTotal = 0, quotaDaily = 0, isReset = false }) {
  const quotaDesc = [
    quotaTotal > 0 ? `累计上限 ${quotaTotal} 次` : '累计不限',
    quotaDaily > 0 ? `每日上限 ${quotaDaily} 次` : '每日不限'
  ].join(' · ');
  const shareText = `访问地址：${location.origin}/gemini\n独立访问码：${accessCode}\n说明：无需账号，打开页面直接输入访问码即可使用`;
  openModal(isReset ? `访问码已重置 · ${name}` : `成员创建成功 · ${name}`, `
    <div class="twofa-banner" style="margin-bottom:14px;">
      独立访问码仅在此展示一次（后台仅加密保存哈希与后 4 位尾号），请立即复制发送给 <strong>${esc(name)}</strong>。
    </div>
    <div class="form-stack">
      <label>成员独立访问码（免输账号直接登录）
        <div class="input-with-action">
          <input id="created-access-code" class="input mono" type="text" value="${esc(accessCode)}" readonly>
          <button class="btn btn-primary btn-sm" id="btn-copy-created-code" type="button">复制访问码</button>
        </div>
      </label>
      <div class="muted" style="font-size:12.5px;">配额策略：${esc(quotaDesc)} · 仅可查看本人订单，不可进入管理后台</div>
      <div class="inline" style="margin-top:6px;">
        <button class="btn btn-secondary btn-sm" id="btn-copy-share-msg" type="button">复制完整登录说明（含网址）</button>
        <button class="btn btn-ghost btn-sm" id="btn-close-created-code" type="button">完成关闭</button>
      </div>
    </div>
  `);
  $('btn-copy-created-code')?.addEventListener('click', () => copyTextWithToast(accessCode, '独立访问码'));
  $('btn-copy-share-msg')?.addEventListener('click', () => copyTextWithToast(shareText, '完整登录说明'));
  $('btn-close-created-code')?.addEventListener('click', closeModal);
}

async function loadUsers() {
  try {
    const res = await api('/api/admin/users');
    appState.users = res.users || [];
    renderOrderOwnerFilterOptions();
    const st = res.stats || {};
    const cs = res.cardStats || {};
    $('users-stats').innerHTML = [
      { label: '成员总数 / 启用中', val: `${st.total || 0} / ${st.enabled || 0}` },
      { label: '成员在线会话', val: st.activeSessions || 0 },
      { label: '成员累计成功开通', val: `${st.totalSuccess || 0} 次` },
      { label: '共享主卡池可用', val: `${cs.active || 0} 张` }
    ].map((x) => `<div class="stat-box"><div class="stat-label">${esc(x.label)}</div><div class="stat-val">${esc(x.val)}</div></div>`).join('');

    $('users-body').innerHTML = appState.users.length
      ? appState.users.map((u) => {
          const usage = u.usage || {};
          const totalText = u.quotaTotal > 0
            ? `<strong>${esc(usage.consumedTotal || 0)}</strong> / ${esc(u.quotaTotal)}${u.remainingTotal === 0 ? ' <span class="pill pill-bad">已满</span>' : ''}`
            : `<strong>${esc(usage.successTotal || 0)}</strong> / 不限`;
          const dailyText = u.quotaDaily > 0
            ? `<strong>${esc(usage.consumedToday || 0)}</strong> / ${esc(u.quotaDaily)}${u.remainingDaily === 0 ? ' <span class="pill pill-warn">今日已满</span>' : ''}`
            : `<strong>${esc(usage.successToday || 0)}</strong> / 不限`;
          const poolText = u.cardGroupTag
            ? `<span class="pill pill-info mono">专属: ${esc(u.cardGroupTag)}</span> <span class="muted">(${esc(u.exclusiveCardsAvailable ?? 0)}张)</span>`
            : '<span class="pill pill-muted">共用主卡池</span>';
          return `<tr>
            <td>
              <div><strong>${esc(u.name)}</strong></div>
              ${u.note ? `<div class="muted" style="font-size:12px;margin-top:2px;">${esc(u.note)}</div>` : ''}
            </td>
            <td class="mono">${esc(u.accessCodeHint || '••••')}</td>
            <td>${u.enabled ? '<span class="pill pill-ok">启用中</span>' : '<span class="pill pill-bad">已停用</span>'}</td>
            <td>${totalText}${usage.activeNow ? ` <span class="muted">(进行中${usage.activeNow})</span>` : ''}</td>
            <td>${dailyText}</td>
            <td>${poolText}</td>
            <td class="muted">
              <div>${u.activeSessions > 0 ? `<span class="pill pill-ok">在线 ${u.activeSessions}</span>` : '离线'}</div>
              <div style="font-size:11.5px;margin-top:2px;">${u.lastLoginAt ? esc(fmtTime(u.lastLoginAt)) : '从未登录'}</div>
            </td>
            <td class="inline">
              <button class="btn btn-ghost btn-xs" data-user-edit="${esc(u.id)}">编辑配额</button>
              <button class="btn btn-secondary btn-xs" data-user-reset-pass="${esc(u.id)}">重置访问码</button>
              <button class="btn btn-ghost btn-xs" data-user-toggle="${esc(u.id)}" data-next="${u.enabled ? '0' : '1'}">${u.enabled ? '停用' : '启用'}</button>
              ${u.activeSessions > 0 ? `<button class="btn btn-ghost btn-xs" data-user-kick="${esc(u.id)}">踢下线</button>` : ''}
              <button class="btn btn-danger btn-xs" data-user-del="${esc(u.id)}">删</button>
            </td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="8" class="muted">暂无普通成员。点击右上角「+ 新增成员」即可分发独立访问码（免输账号、共享卡池、独立配额与订单隔离）</td></tr>';
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function openUserModal(existing) {
  const isEdit = Boolean(existing);
  const defaultCode = isEdit ? '' : generateRandomAccessCode();
  openModal(isEdit ? `编辑成员与配额 · ${existing.name}` : '新增成员（分发独立访问码）', `
    <form id="user-form" class="form-grid">
      <label class="span-2">成员备注名称（仅用于识别与订单归属，成员登录时无需输入）
        <input name="name" class="input" maxlength="40" required value="${esc(existing?.name || '')}" placeholder="如：张三 / 团队成员A">
      </label>
      ${isEdit ? '' : `
        <label class="span-2">独立访问码 / 登录密码（至少 6 位，全局唯一，成员在登录页直接输入此码登录）
          <div class="input-with-action">
            <input id="uf-password" name="password" class="input mono" minlength="6" maxlength="128" required value="${esc(defaultCode)}" placeholder="至少 6 位，推荐随机生成">
            <button class="btn btn-secondary btn-sm" id="btn-gen-user-code" type="button">随机生成</button>
            <button class="btn btn-ghost btn-sm" id="btn-copy-user-code" type="button">复制</button>
          </div>
        </label>
      `}
      <label>累计开通次数上限（0 = 不限）
        <input name="quotaTotal" class="input" type="number" min="0" max="100000" value="${esc(isEdit ? (existing.quotaTotal ?? 0) : 10)}">
      </label>
      <label>每日开通次数上限（0 = 不限）
        <input name="quotaDaily" class="input" type="number" min="0" max="10000" value="${esc(isEdit ? (existing.quotaDaily ?? 0) : 0)}">
      </label>
      <label class="span-2">备注（可选）
        <input name="note" class="input" maxlength="200" value="${esc(existing?.note || '')}" placeholder="如：仅限本周测试 / 朋友自用">
      </label>
      <details class="span-2 setup-optional"${existing?.cardGroupTag ? ' open' : ''}>
        <summary>高级可选：专属卡池分组（默认留空 = 共用老板主卡池）</summary>
        <div class="form-stack setup-optional-body">
          <label>指定专属卡池分组标签（留空则共用公共卡池）
            <input name="cardGroupTag" class="input mono" maxlength="40" value="${esc(existing?.cardGroupTag || '')}" placeholder="留空表示共用主卡池；填写如 vip-alice 则仅消耗该分组卡片">
          </label>
        </div>
      </details>
      <label class="span-2 check-line"><input type="checkbox" name="enabled" ${!isEdit || existing.enabled ? 'checked' : ''}> 启用该成员访问码</label>
      <div class="span-2"><button class="btn btn-primary full" type="submit">${isEdit ? '保存成员配置' : '创建成员并生成访问码'}</button></div>
    </form>
  `);
  $('btn-gen-user-code')?.addEventListener('click', () => {
    const inp = $('uf-password');
    if (inp) inp.value = generateRandomAccessCode();
  });
  $('btn-copy-user-code')?.addEventListener('click', () => {
    copyTextWithToast($('uf-password')?.value.trim(), '独立访问码');
  });
  $('user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      name: String(fd.get('name') || '').trim(),
      quotaTotal: Math.max(0, Number(fd.get('quotaTotal') || 0)),
      quotaDaily: Math.max(0, Number(fd.get('quotaDaily') || 0)),
      cardGroupTag: String(fd.get('cardGroupTag') || '').trim(),
      note: String(fd.get('note') || '').trim(),
      enabled: fd.get('enabled') === 'on'
    };
    try {
      if (isEdit) {
        await api(`/api/admin/users/${encodeURIComponent(existing.id)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload)
        });
        closeModal();
        toast('成员配额与配置已更新', 'ok');
        loadUsers();
      } else {
        const accessCode = String(fd.get('password') || '').trim();
        await api('/api/admin/users', {
          method: 'POST',
          body: JSON.stringify({ ...payload, password: accessCode })
        });
        loadUsers();
        showAccessCodeModal({
          name: payload.name,
          accessCode,
          quotaTotal: payload.quotaTotal,
          quotaDaily: payload.quotaDaily,
          isReset: false
        });
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
}

function openResetUserPasswordModal(user) {
  const freshCode = generateRandomAccessCode();
  openModal(`重置独立访问码 · ${user.name}`, `
    <form id="user-reset-pass-form" class="form-stack">
      <div class="twofa-banner">重置后该成员已登录的旧设备会立即下线，必须使用新的访问码重新登录。</div>
      <label>新的独立访问码 / 登录密码（至少 6 位）
        <div class="input-with-action">
          <input id="urf-password" name="password" class="input mono" minlength="6" maxlength="128" required value="${esc(freshCode)}">
          <button class="btn btn-secondary btn-sm" id="btn-gen-reset-code" type="button">随机生成</button>
        </div>
      </label>
      <button class="btn btn-primary full" type="submit">确认重置并踢出旧会话</button>
    </form>
  `);
  $('btn-gen-reset-code')?.addEventListener('click', () => {
    const inp = $('urf-password');
    if (inp) inp.value = generateRandomAccessCode();
  });
  $('user-reset-pass-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const newCode = ($('urf-password')?.value || '').trim();
    try {
      await api(`/api/admin/users/${encodeURIComponent(user.id)}/password`, {
        method: 'POST',
        body: JSON.stringify({ password: newCode })
      });
      loadUsers();
      showAccessCodeModal({
        name: user.name,
        accessCode: newCode,
        quotaTotal: user.quotaTotal,
        quotaDaily: user.quotaDaily,
        isReset: true
      });
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
}

$('btn-load-users')?.addEventListener('click', loadUsers);
$('btn-open-user-modal')?.addEventListener('click', () => openUserModal(null));

async function loadTgLogs() {
  try {
    const res = await api('/api/admin/tg-logs');
    const logs = res.logs || [];
    $('tg-logs-body').innerHTML = logs.length
      ? logs.map((l) => `<tr>
          <td class="muted">${esc(fmtTime(l.at))}</td>
          <td class="mono">${esc(l.event)}</td>
          <td class="mono">${esc(l.targets)}</td>
          <td>${l.ok ? '<span class="pill pill-ok">成功</span>' : '<span class="pill pill-bad">失败</span>'}</td>
          <td class="wrap-cell muted">${esc(l.error || l.preview || '-')}</td>
        </tr>`).join('')
      : '<tr><td colspan="5" class="muted">暂无推送记录</td></tr>';
  } catch (err) {
    toast(err.message, 'bad');
  }
}

$('tg-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        tgEnabled: $('tg-enabled').checked,
        tgBotToken: $('tg-token').value.trim() || undefined,
        tgChatId: $('tg-chat-id').value.trim(),
        tgThreadId: $('tg-thread-id').value.trim(),
        tgApiBase: $('tg-api-base').value.trim(),
        tgEvents: {
          orderCreated: $('tg-ev-created').checked,
          orderSuccess: $('tg-ev-success').checked,
          orderFailed: $('tg-ev-failed').checked,
          orderThreeDs: $('tg-ev-3ds')?.checked !== false,
          orderRegionLock: $('tg-ev-region-lock')?.checked !== false,
          lowCard: $('tg-ev-lowcard').checked,
          adminLogin: $('tg-ev-login').checked
        }
      })
    });
    markAdminFormClean('tg-form');
    toast('Telegram 通知配置已保存', 'ok');
    loadSettings();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-test-tg').addEventListener('click', async () => {
  try {
    await api('/api/admin/settings/test-tg', {
      method: 'POST',
      body: JSON.stringify({
        tgBotToken: $('tg-token').value.trim() || undefined,
        tgChatId: $('tg-chat-id').value.trim(),
        tgThreadId: $('tg-thread-id').value.trim(),
        tgApiBase: $('tg-api-base').value.trim()
      })
    });
    toast('测试消息发送成功！请检查 Telegram', 'ok');
    loadTgLogs();
  } catch (err) {
    toast(err.message, 'bad');
    loadTgLogs();
  }
});
$('btn-load-tg-logs').addEventListener('click', loadTgLogs);

$('btn-clear-tg-token')?.addEventListener('click', async () => {
  if (!confirm('确认清空已保存的 Telegram Bot Token？')) return;
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ clearTgBotToken: true })
    });
    markAdminFormClean('tg-form');
    toast('已清空 Telegram Bot Token', 'ok');
    loadSettings();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        upstreamMode: $('set-upstream-mode')?.value || 'platform_v1',
        upstreamUrl: $('set-upstream-url').value.trim(),
        upstreamApiKey: $('set-upstream-key').value.trim() || undefined,
        gptUpstreamUrl: $('set-gpt-upstream-url') ? $('set-gpt-upstream-url').value.trim() : undefined,
        gptCardKey: $('set-gpt-card-key')?.value.trim() || undefined,
        defaultProxy: $('set-default-proxy').value.trim(),
        allowedRegions: $('set-allowed-regions').value.trim(),
        extensionOnlyAuth: $('set-extension-only-auth')?.checked !== false,
        cloudLoginEnabled: Boolean($('set-cloud-login-enabled')?.checked),
        pauseOnRegionLock: $('set-pause-region-lock')?.checked !== false,
        cardStrategy: $('set-card-strategy').value,
        pollIntervalMs: Number($('set-poll-ms').value),
        orderTimeoutSec: Number($('set-timeout-sec').value),
        orderMaxConcurrent: Number($('set-order-max-concurrent').value),
        orderQueueGapMinSec: Number($('set-queue-gap-min').value),
        orderQueueGapMaxSec: Number($('set-queue-gap-max').value),
        lowCardThreshold: Number($('set-low-card').value),
        maxEmailFailures: Number($('set-max-email-failures')?.value ?? 5),
        adminSessionTtlHours: Number($('set-session-ttl-hours')?.value ?? 12),
        autoDeclineCardOnPaymentDeclined: $('set-auto-decline').checked,
        siteName: $('set-site-name').value.trim(),
        siteSubtitle: $('set-site-sub').value.trim(),
        announcement: $('set-announcement').value.trim(),
        supportContact: $('set-support').value.trim(),
        siteUrl: $('set-site-url').value.trim(),
        extensionDownloadUrl: $('set-ext-url').value.trim(),
        maintenanceMode: $('set-maintenance').checked,
        maintenanceMessage: $('set-maintenance-msg').value.trim(),
        trustProxy: $('set-trust-proxy')?.value.trim() || 'loopback, linklocal, uniquelocal',
        upstreamHostAllowlist: $('set-upstream-allowlist') ? $('set-upstream-allowlist').value.trim() : undefined,
        gptUpstreamHostAllowlist: $('set-gpt-allowlist') ? $('set-gpt-allowlist').value.trim() : undefined,
        tgApiBaseAllowlist: $('set-tg-allowlist') ? $('set-tg-allowlist').value.trim() : undefined,
        portalHeartbeatEnabled: $('set-portal-heartbeat')?.checked !== false,
        allowLoopbackUpstream: Boolean($('set-allow-loopback')?.checked)
      })
    });
    markAdminFormClean('settings-form');
    toast('环境配置已保存并生效', 'ok');
    loadSettings();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-clear-upstream-key')?.addEventListener('click', async () => {
  if (!confirm('确认清空已保存的 Gemini 上游 API Key？')) return;
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ clearUpstreamApiKey: true })
    });
    markAdminFormClean('settings-form');
    toast('已清空 Gemini 上游 API Key', 'ok');
    loadSettings();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-clear-gpt-key')?.addEventListener('click', async () => {
  if (!confirm('确认清空已保存的 GPT 上游卡密？')) return;
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ clearGptCardKey: true })
    });
    markAdminFormClean('settings-form');
    toast('已清空 GPT 上游卡密', 'ok');
    loadSettings();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

function renderLocalExtensionStatus(file) {
  const statusEl = $('ext-file-status');
  const dlBtn = $('btn-download-local-ext');
  const delBtn = $('btn-delete-ext-file');
  if (file && file.filename) {
    const kb = Math.max(1, Math.round(Number(file.size || 0) / 1024));
    const sizeText = kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${kb} KB`;
    if (statusEl) {
      statusEl.textContent = `已托管：${file.filename}（${sizeText}，上传于 ${fmtTime(file.uploadedAt)}）· 下载时自动注入当前站点域名/IP 与端口，解压重新加载即可识别`;
    }
    if (dlBtn) {
      dlBtn.setAttribute('download', file.filename);
      dlBtn.classList.remove('hidden');
    }
    delBtn?.classList.remove('hidden');
  } else {
    if (statusEl) {
      statusEl.textContent = '未上传本地托管包（上传上游原版 .zip 后，下载时将自动适配本站域名/IP 并解决「未检测到插件」）';
    }
    dlBtn?.classList.add('hidden');
    delBtn?.classList.add('hidden');
  }
}

$('btn-upload-ext-file')?.addEventListener('click', () => {
  $('ext-file-input')?.click();
});

$('ext-file-input')?.addEventListener('change', async (e) => {
  const input = e.target;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    if (!file.name.toLowerCase().endsWith('.zip')) {
      toast('请上传 .zip 格式的浏览器插件压缩包', 'bad');
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      toast('插件压缩包不能超过 25MB', 'bad');
      return;
    }
    const btn = $('btn-upload-ext-file');
    if (btn) btn.disabled = true;
    const res = await fetch('/api/admin/settings/extension-file', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/zip',
        'X-Extension-Filename': encodeURIComponent(file.name)
      },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showAuthScreen();
      throw new Error('登录状态已失效，请重新登录');
    }
    if (!res.ok) {
      throw new Error(data.message || data.detail || data.error || `上传失败 (${res.status})`);
    }
    toast(`插件包 ${data.file?.filename || file.name} 上传成功`, 'ok');
    renderLocalExtensionStatus(data.file || null);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    if ($('btn-upload-ext-file')) $('btn-upload-ext-file').disabled = false;
    input.value = '';
  }
});

$('btn-delete-ext-file')?.addEventListener('click', async () => {
  if (!confirm('确认移除本站托管的插件压缩包？移除后将自动回退到上方外部下载地址。')) return;
  try {
    await api('/api/admin/settings/extension-file', { method: 'DELETE' });
    toast('已移除本站托管插件包', 'ok');
    renderLocalExtensionStatus(null);
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-test-upstream').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/settings/test-upstream', {
      method: 'POST',
      body: JSON.stringify({
        upstreamUrl: $('set-upstream-url').value.trim(),
        upstreamApiKey: $('set-upstream-key').value.trim() || undefined,
        allowLoopbackUpstream: Boolean($('set-allow-loopback')?.checked),
        upstreamHostAllowlist: $('set-upstream-allowlist') ? $('set-upstream-allowlist').value.trim() : undefined
      })
    });
    const cl = r.cloudLogin;
    const cloudHint = cl
      ? (cl.authorized
        ? ` · 云端免插件已授权（在线节点 ${cl.onlineNodes}${cl.remainingDays != null ? `，剩余 ${cl.remainingDays} 天` : ''}）`
        : ' · 云端免插件未授权或已到期')
      : '';
    toast(`Gemini 上游连通成功！可用套餐 ${(r.plans || []).length} 个${r.credits != null ? `，余额 ${r.credits} 次` : ''}${cloudHint}`, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-test-gpt-upstream')?.addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/settings/test-gpt-upstream', {
      method: 'POST',
      body: JSON.stringify({
        gptUpstreamUrl: $('set-gpt-upstream-url')?.value.trim() || undefined,
        gptCardKey: $('set-gpt-card-key')?.value.trim() || undefined,
        allowLoopbackUpstream: Boolean($('set-allow-loopback')?.checked),
        gptUpstreamHostAllowlist: $('set-gpt-allowlist') ? $('set-gpt-allowlist').value.trim() : undefined
      })
    });
    const c = r.card || {};
    toast(`GPT 卡密有效！剩余点数 ${c.remainingPoints ?? '-'}/${c.points ?? '-'} · 并发上限 ${c.concurrency ?? '-'} · 活跃订单 ${c.activeOrders ?? 0}`, 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});

// 2FA & Password
$('btn-start-2fa').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/auth/2fa/setup', { method: 'POST', body: '{}' });
    $('twofa-qr').innerHTML = r.qrSvg;
    $('twofa-secret').textContent = r.secret;
    $('twofa-setup-box').classList.remove('hidden');
  } catch (err) {
    toast(err.message, 'bad');
  }
});

function showBackupCodes(codes) {
  $('backup-codes-list').innerHTML = (codes || []).map((c) => `<span>${esc(c)}</span>`).join('');
  $('backup-codes-box').classList.remove('hidden');
}

$('btn-confirm-2fa').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/auth/2fa/confirm', {
      method: 'POST',
      body: JSON.stringify({ code: $('twofa-confirm-code').value.trim() })
    });
    $('twofa-setup-box').classList.add('hidden');
    renderAdminProfile(r.profile);
    showBackupCodes(r.backupCodes);
    toast('2FA 双因素认证已启用！请妥善保存恢复码', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-regen-backup').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/auth/2fa/backup-codes', {
      method: 'POST',
      body: JSON.stringify({ code: $('twofa-regen-code').value.trim() })
    });
    renderAdminProfile(r.profile);
    showBackupCodes(r.backupCodes);
    toast('已重新生成 8 个一次性恢复码', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-disable-2fa').addEventListener('click', async () => {
  if (!confirm('确认关闭 2FA 双因素认证？')) return;
  try {
    const r = await api('/api/admin/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({
        password: $('twofa-disable-pass').value,
        code: $('twofa-disable-code').value.trim()
      })
    });
    $('backup-codes-box').classList.add('hidden');
    renderAdminProfile(r.profile);
    toast('2FA 已关闭', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('password-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/admin/auth/password', {
      method: 'POST',
      body: JSON.stringify({
        oldPassword: $('pwd-old').value,
        newPassword: $('pwd-new').value
      })
    });
    $('pwd-old').value = '';
    $('pwd-new').value = '';
    if (r.reloginRequired) {
      toast('登录密码已更新，所有已登录设备已强制下线，请重新登录', 'ok');
      showAuthScreen();
    } else {
      renderAdminProfile(r.profile);
      toast('登录密码已更新', 'ok');
    }
  } catch (err) {
    toast(err.message, 'bad');
  }
});

$('btn-logout-all')?.addEventListener('click', async () => {
  if (!confirm('确认强制踢出所有已登录的管理员设备（包括当前浏览器）？')) return;
  try {
    await api('/api/admin/auth/logout-all', { method: 'POST', body: '{}' });
    toast('已强制所有设备下线，请重新登录', 'ok');
    showAuthScreen();
  } catch (err) {
    toast(err.message, 'bad');
  }
});

// ---------- Global Delegated Table Actions ----------
$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', (e) => { if (e.target === $('modal-backdrop')) closeModal(); });

document.addEventListener('change', (e) => {
  const cardSelectAll = e.target.closest('#card-select-all');
  if (cardSelectAll) {
    appState.selectedCardIds.clear();
    if (cardSelectAll.checked) {
      appState.cards.forEach((card) => appState.selectedCardIds.add(card.id));
    }
    renderCardsSelection();
    return;
  }

  const orderSelectAll = e.target.closest('#order-select-all');
  if (orderSelectAll) {
    appState.selectedOrderIds.clear();
    if (orderSelectAll.checked) {
      appState.orders.filter(isOrderDeletable).forEach((order) => appState.selectedOrderIds.add(order.id));
    }
    renderOrdersSelection();
    return;
  }

  const orderCheckbox = e.target.closest('[data-order-select]');
  if (orderCheckbox) {
    const id = orderCheckbox.dataset.orderSelect;
    if (orderCheckbox.checked) appState.selectedOrderIds.add(id);
    else appState.selectedOrderIds.delete(id);
    renderOrdersSelection();
    return;
  }

  const cardCheckbox = e.target.closest('[data-card-select]');
  if (!cardCheckbox) return;
  const id = cardCheckbox.dataset.cardSelect;
  if (cardCheckbox.checked) appState.selectedCardIds.add(id);
  else appState.selectedCardIds.delete(id);
  renderCardsSelection();
});

document.addEventListener('click', async (e) => {
  const planEdit = e.target.closest('[data-plan-edit]');
  if (planEdit) {
    const p = appState.plans.find((x) => x.id === planEdit.dataset.planEdit);
    if (p) openPlanModal(p);
    return;
  }

  const planDel = e.target.closest('[data-plan-del]');
  if (planDel) {
    if (!confirm('确认删除该套餐？')) return;
    try {
      await api(`/api/admin/plans/${encodeURIComponent(planDel.dataset.planDel)}`, { method: 'DELETE' });
      toast('套餐已删除', 'ok');
      loadPlans();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const countryEdit = e.target.closest('[data-country-edit]');
  if (countryEdit) {
    const c = appState.countries.find((x) => x.code === countryEdit.dataset.countryEdit);
    if (c) openCountryModal(c);
    return;
  }

  const countryDel = e.target.closest('[data-country-del]');
  if (countryDel) {
    if (!confirm('确认删除该国家地区？')) return;
    try {
      await api(`/api/admin/countries/${encodeURIComponent(countryDel.dataset.countryDel)}`, { method: 'DELETE' });
      toast('国家地区已删除', 'ok');
      loadCountries();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const cardCopy = e.target.closest('[data-card-copy]');
  if (cardCopy) {
    const id = cardCopy.dataset.cardCopy;
    const field = cardCopy.dataset.copyField;
    const fieldLabels = { number: '完整卡号', exp: '有效期', cvv: 'CVV' };
    const fieldLabel = fieldLabels[field];
    if (!fieldLabel) return;
    const originalTitle = cardCopy.title;
    cardCopy.disabled = true;
    cardCopy.setAttribute('aria-busy', 'true');
    cardCopy.title = `正在读取${fieldLabel}…`;
    try {
      const res = await api(`/api/admin/cards/${encodeURIComponent(id)}/reveal?field=${encodeURIComponent(field)}`);
      if (!res.value) {
        throw new Error(`${fieldLabel}为空，无法复制`);
      }
      await copyTextWithToast(res.value, fieldLabel);
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      cardCopy.disabled = false;
      cardCopy.removeAttribute('aria-busy');
      cardCopy.title = originalTitle;
    }
    return;
  }

  const cardStatus = e.target.closest('[data-card-status]');
  if (cardStatus) {
    try {
      await api(`/api/admin/cards/${encodeURIComponent(cardStatus.dataset.cardStatus)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: cardStatus.dataset.next })
      });
      toast('卡片状态已更新', 'ok');
      loadCards();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const cardReset = e.target.closest('[data-card-reset]');
  if (cardReset) {
    try {
      await api(`/api/admin/cards/${encodeURIComponent(cardReset.dataset.cardReset)}`, {
        method: 'PATCH',
        body: JSON.stringify({ resetUsage: true })
      });
      toast('卡片使用次数已重置为 0 并恢复可用', 'ok');
      loadCards();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const cardDel = e.target.closest('[data-card-del]');
  if (cardDel) {
    if (!confirm('确认从卡池永久删除该卡片？')) return;
    try {
      await api(`/api/admin/cards/${encodeURIComponent(cardDel.dataset.cardDel)}`, { method: 'DELETE' });
      toast('卡片已删除', 'ok');
      loadCards();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const ordRegion = e.target.closest('[data-ord-region-confirm]');
  if (ordRegion) {
    openRegionConfirmModal(ordRegion.dataset.ordRegionConfirm);
    return;
  }

  const ord3ds = e.target.closest('[data-ord-3ds]');
  if (ord3ds) {
    openThreeDsModal(ord3ds.dataset.ord3ds);
    return;
  }

  const ordDetail = e.target.closest('[data-ord-detail]');
  if (ordDetail) {
    const o = appState.orders.find((x) => x.id === ordDetail.dataset.ordDetail);
    if (!o) return;
    const isGpt = (o.serviceType || 'gemini') === 'gpt';
    const modeMap = { new: '新购开通', upgrade_annual: '同套餐升级年付', upgrade_ultra: '升级 Ultra' };
    const modeText = isGpt ? 'ChatGPT 订阅' : `${modeMap[o.orderMode || 'new'] || '新购开通'} · ${o.useExistingCard ? '账号已有卡' : '卡池新绑卡'}`;
    const boundLast4 = o.boundCardLast4 || (String(o.cardMasked || '').match(/(\d{4})\b/)?.[1] || '');
    const evHtml = (o.events || []).map((ev) => `<div style="margin-bottom:6px;"><span class="muted">${esc(fmtTime(ev.at))}</span> <code>${esc(ev.stage)}</code> ${esc(ev.detail)}</div>`).join('');
    openModal(`订单详情 · ${o.orderNo}`, `
      ${o.status === 'RUNNING' && o.stage === 'AWAITING_REGION_CONFIRM' ? `
        <div class="three-ds-prompt" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
          <span>该订单遇到支付锁区（锁定地区：<strong>${esc(o.lockedRegion || '未知')}</strong>），已卡单等待管理员审批是否继续付款</span>
          <button class="btn btn-primary btn-xs" type="button" data-ord-region-confirm="${esc(o.id)}">立即审批锁区</button>
        </div>
      ` : ''}
      ${o.status === 'RUNNING' && o.stage === 'AWAITING_3DS' ? `
        <div class="three-ds-prompt" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <span>该订单正在等待发卡行 3DS 人工验证</span>
          <button class="btn btn-primary btn-xs" type="button" data-ord-3ds="${esc(o.id)}">立即人工 3DS 验证</button>
        </div>
      ` : ''}
      ${o.status === 'FAILED' && o.inspectionKind === 'card-payment' ? `
        <div class="three-ds-prompt" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
          <span>该订单在卡片验证阶段失败，可打开独立 noVNC 浏览器并登录该 Google 账号检查 Google Pay 付款资料与活动记录（不会连接上游原订单画面）。</span>
          <a class="btn btn-primary btn-xs" href="/novnc?scope=${encodeURIComponent(`order:${o.orderNo}`)}&inspect=card-payment" target="_blank" rel="noopener">打开 noVNC 浏览器检查</a>
        </div>
      ` : ''}
      <div class="form-grid" style="margin-bottom:14px;">
        <div><span class="muted">下单成员</span><div><strong>${esc(o.ownerName || 'admin')}</strong> <span class="pill ${o.ownerRole === 'member' ? 'pill-info' : 'pill-muted'}">${o.ownerRole === 'member' ? '普通成员' : '超级管理员'}</span></div></div>
        <div><span class="muted">套餐 / 模式</span><div>${esc(o.planName)} (${esc(o.upstreamPlanId)}) · <strong>${esc(modeText)}</strong></div></div>
        <div><span class="muted">${isGpt ? 'ChatGPT 账号' : 'Google 账号'}</span><div class="mono">${esc(o.email || '-')}</div></div>
        <div><span class="muted">地区 / 代理</span><div class="mono">${esc(o.countryCode)}${o.currency ? `/${esc(o.currency)}` : ''}${o.lockedRegion ? `（锁区 ${esc(o.lockedRegion)}）` : ''} · ${esc(o.proxyUsed || '无')}</div></div>
        <div><span class="muted">使用卡片 / 实扣</span><div class="mono">${esc(o.cardMasked || '-')}${(o.paymentAmount != null && o.paymentCurrency) ? ` · 实扣 ${esc(o.paymentAmount)} ${esc(o.paymentCurrency)}` : ''}${o.status === 'SUCCESS' && o.autoRenewCancelled ? ' · 已自动取消次月订阅' : ''}</div></div>
        <div><span class="muted">账号绑定卡尾号（供人工打款）</span><div class="mono"><strong>${boundLast4 ? `•••• ${esc(boundLast4)}` : '暂未识别'}</strong></div></div>
        <div><span class="muted">上游订单 ID</span><div class="mono">${esc(o.upstreamOrderId || '-')}</div></div>
        <div><span class="muted">错误详情</span><div class="text-bad">${esc(o.errorMessage || '无')}</div></div>
      </div>
      <form id="ord-bound-card-form" class="form-grid" style="margin-bottom:14px;padding:12px;border:1px solid var(--line);border-radius:10px;">
        <label>补充/校正绑定卡尾号（4 位数字，供往卡里打款核对）
          <input name="boundCardLast4" class="input mono" maxlength="4" pattern="\\d{4}" placeholder="如 5508" value="${esc(boundLast4)}">
        </label>
        <label>人工打款 / 卡务备注
          <input name="adminCardNote" class="input" placeholder="如：已打款 25 USD，可重试扣款" value="${esc(o.adminCardNote || '')}">
        </label>
        <div class="span-2 inline">
          <button class="btn btn-secondary btn-sm" type="submit">保存尾号与打款备注</button>
        </div>
      </form>
      <div class="divider"></div>
      <div class="sub-label">执行时间线</div>
      <div style="font-size:12px;">${evHtml || '暂无'}</div>
    `);
    $('ord-bound-card-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      try {
        await api(`/api/admin/orders/${encodeURIComponent(o.id)}/bound-card`, {
          method: 'PATCH',
          body: JSON.stringify({
            boundCardLast4: String(fd.get('boundCardLast4') || '').trim(),
            adminCardNote: String(fd.get('adminCardNote') || '').trim()
          })
        });
        toast('绑定卡尾号与备注已保存', 'ok');
        closeModal();
        loadOrders();
      } catch (err) {
        toast(err.message, 'bad');
      }
    });
    return;
  }

  const ordSync = e.target.closest('[data-ord-sync]');
  if (ordSync) {
    try {
      await api(`/api/admin/orders/${encodeURIComponent(ordSync.dataset.ordSync)}/sync`, { method: 'POST', body: '{}' });
      toast('已同步上游最新状态', 'ok');
      loadOrders();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const ordCancel = e.target.closest('[data-ord-cancel]');
  if (ordCancel) {
    if (!confirm('确认取消该订单？')) return;
    try {
      await api(`/api/admin/orders/${encodeURIComponent(ordCancel.dataset.ordCancel)}/cancel`, { method: 'POST', body: '{}' });
      toast('订单已取消', 'ok');
      loadOrders();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const ordDel = e.target.closest('[data-ord-del]');
  if (ordDel) {
    if (ordDel.disabled) return;
    ordDel.disabled = true;
    ordDel.textContent = '删除中…';
    try {
      const r = await api(`/api/admin/orders/${encodeURIComponent(ordDel.dataset.ordDel)}`, { method: 'DELETE' });
      appState.orders = appState.orders.filter((o) => o.id !== ordDel.dataset.ordDel);
      toast(r.deletedOrderNo ? `订单 ${r.deletedOrderNo} 已删除` : '订单已删除', 'ok');
      await loadOrders();
    } catch (err) {
      ordDel.disabled = false;
      ordDel.textContent = '一键删除';
      toast(err.message, 'bad');
    }
    return;
  }

  const userEdit = e.target.closest('[data-user-edit]');
  if (userEdit) {
    const u = appState.users.find((x) => x.id === userEdit.dataset.userEdit);
    if (u) openUserModal(u);
    return;
  }

  const userReset = e.target.closest('[data-user-reset-pass]');
  if (userReset) {
    const u = appState.users.find((x) => x.id === userReset.dataset.userResetPass);
    if (u) openResetUserPasswordModal(u);
    return;
  }

  const userToggle = e.target.closest('[data-user-toggle]');
  if (userToggle) {
    const nextEnabled = userToggle.dataset.next === '1';
    try {
      await api(`/api/admin/users/${encodeURIComponent(userToggle.dataset.userToggle)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled })
      });
      toast(nextEnabled ? '成员访问码已启用' : '成员访问码已停用并踢出在线会话', 'ok');
      loadUsers();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const userKick = e.target.closest('[data-user-kick]');
  if (userKick) {
    try {
      const r = await api(`/api/admin/users/${encodeURIComponent(userKick.dataset.userKick)}/logout`, {
        method: 'POST',
        body: '{}'
      });
      toast(`已踢出该成员 ${r.revokedCount || 0} 个在线会话`, 'ok');
      loadUsers();
    } catch (err) { toast(err.message, 'bad'); }
    return;
  }

  const userDel = e.target.closest('[data-user-del]');
  if (userDel) {
    const u = appState.users.find((x) => x.id === userDel.dataset.userDel);
    if (!confirm(`确认删除成员「${u?.name || ''}」？其历史订单记录会保留，但访问码将立即失效。`)) return;
    try {
      await api(`/api/admin/users/${encodeURIComponent(userDel.dataset.userDel)}`, { method: 'DELETE' });
      toast('成员已删除', 'ok');
      loadUsers();
    } catch (err) { toast(err.message, 'bad'); }
  }
});

// ---------- Auto / Light / Dark Theme ----------
const THEME_MODES = ['auto', 'light', 'dark'];
const THEME_LABELS = { auto: '自动', light: '浅色', dark: '深色' };
const ADMIN_THEME_SVGS = {
  auto: '<svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18"/><path d="M12 3a9 9 0 0 1 0 18" fill="currentColor" stroke="none" opacity="0.28"/></svg>',
  light: '<svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  dark: '<svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
};
const systemDarkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function applyAdminTheme(mode) {
  const safe = THEME_MODES.includes(mode) ? mode : 'auto';
  const resolved = safe === 'auto' ? (systemDarkQuery.matches ? 'dark' : 'light') : safe;
  document.documentElement.dataset.theme = resolved;
  const label = THEME_LABELS[safe];
  if ($('admin-theme-toggle')) $('admin-theme-toggle').textContent = label;
  if ($('auth-theme-toggle')) $('auth-theme-toggle').textContent = `主题：${label}`;
  if ($('mobile-admin-theme-toggle')) {
    $('mobile-admin-theme-toggle').innerHTML = ADMIN_THEME_SVGS[safe];
    $('mobile-admin-theme-toggle').title = `主题：${label}（点击切换）`;
  }
}

function cycleAdminTheme() {
  const cur = localStorage.getItem('portal_admin_theme') || 'auto';
  const next = THEME_MODES[(THEME_MODES.indexOf(cur) + 1) % THEME_MODES.length];
  localStorage.setItem('portal_admin_theme', next);
  applyAdminTheme(next);
}

systemDarkQuery.addEventListener?.('change', () => {
  if ((localStorage.getItem('portal_admin_theme') || 'auto') === 'auto') {
    applyAdminTheme('auto');
  }
});
document.querySelectorAll('[data-admin-theme-toggle]').forEach((btn) => {
  btn.addEventListener('click', cycleAdminTheme);
});
$('auth-theme-toggle')?.addEventListener('click', cycleAdminTheme);
applyAdminTheme(localStorage.getItem('portal_admin_theme') || 'auto');

// Init session check
(async () => {
  try {
    const setup = await api('/api/admin/setup/status');
    if (setup && setup.initialized === false) {
      showSetupScreen();
      return;
    }
    const res = await api('/api/admin/auth/me');
    if (res.role === 'member' || !res.admin) {
      location.replace('/gemini');
      return;
    }
    if (redirectToNextIfRequested()) return;
    showAdminShell(res.admin);
  } catch {
    showAuthScreenForTarget();
  }
})();
