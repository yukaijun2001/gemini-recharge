const $ = (id) => document.getElementById(id);
const CARD_PAYMENT_INSPECTION_URL = 'https://pay.google.com/';

const state = {
  scope: 'workspace',
  session: null,
  order: null,
  orderDeadline: 0,
  orderTerminal: false,
  orderTimer: null,
  countdownTimer: null,
  viewMode: 'generic',
  frameReady: false,
  busy: false,
  lastDoneToastAt: 0,
  surface: 'novnc',
  inspectMode: '',
  hadThreeDs: false,
  threeDs: null,
  threeDsTimer: null,
  threeDsPollBusy: false,
  threeDsBusy: false,
  threeDsShotVer: null,
  threeDsHasShot: false,
  canOperate3ds: false
};

function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function toast(message, kind = 'info') {
  const root = $('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    location.replace(`/admin?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new Error('登录状态已失效，请重新登录');
  }
  if (!response.ok) {
    throw new Error(data.message || data.error || `请求失败 (${response.status})`);
  }
  return data;
}

function isOrderScope(scope = state.scope) {
  return /^order:[A-Za-z0-9_-]{6,64}$/.test(scope);
}

function scopeOrderNo(scope = state.scope) {
  return isOrderScope(scope) ? scope.slice('order:'.length) : '';
}

function currentScope() {
  const scope = new URLSearchParams(location.search).get('scope') || 'workspace';
  if (scope === 'workspace' || /^order:[A-Za-z0-9_-]{6,64}$/.test(scope)) return scope;
  return 'workspace';
}

function parseTime(value) {
  if (value == null || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    if (numeric > 1e11) return numeric;
    if (numeric > 1e9) return numeric * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function setStatus(text, cls = 'pill-warn') {
  const el = $('novnc-status');
  if (!el) return;
  el.textContent = text;
  el.className = `pill ${cls}`;
}

function setScreenStatus(text) {
  const el = $('novnc-screen-status');
  if (el) el.textContent = text;
}

function setConnectionHint(text) {
  const el = $('novnc-connection-hint');
  if (el) el.textContent = text;
}

function setCountdown(text, cls = '') {
  const el = $('novnc-countdown');
  if (!el) return;
  el.textContent = text;
  el.className = `novnc-countdown-pill${cls ? ` ${cls}` : ''}`;
}

function setTitle(text, desc) {
  if ($('novnc-title')) $('novnc-title').textContent = text;
  if (typeof desc === 'string' && $('novnc-desc')) $('novnc-desc').textContent = desc;
}

function setPrompt(text) {
  if ($('novnc-prompt-text')) $('novnc-prompt-text').textContent = text;
}

function setOrderMeta(order) {
  const el = $('novnc-order-meta');
  if (!el) return;
  if (!order) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  const parts = [];
  if (order.orderNo) parts.push(`订单：${order.orderNo}`);
  if (order.planName) parts.push(`套餐：${order.planName}`);
  if (order.email) parts.push(`账号：${order.email}`);
  el.textContent = parts.join(' · ');
  el.classList.toggle('hidden', parts.length === 0);
}

function syncControls() {
  const hasSession = Boolean(state.session?.id);
  const busy = state.busy;
  const is3ds = state.surface === '3ds';
  const canOperate = state.canOperate3ds;
  const awaiting3ds = state.viewMode === 'awaiting3ds';

  const setDisabled = (id, disabled) => {
    const el = $(id);
    if (el) el.disabled = Boolean(disabled);
  };

  if (is3ds) {
    setDisabled('btn-novnc-open', busy || !canOperate);
    setDisabled('btn-novnc-done', busy || !canOperate);
    setDisabled('btn-novnc-cancel', busy || !canOperate);
    setDisabled('btn-novnc-refresh', busy);
  } else {
    setDisabled('btn-novnc-open', busy);
    setDisabled('btn-novnc-done', busy);
    setDisabled('btn-novnc-cancel', busy);
    setDisabled('btn-novnc-refresh', busy || !hasSession);
    setDisabled('btn-novnc-restart', busy);
  }

  setDisabled('btn-novnc-close', busy || !hasSession);
  setDisabled('btn-novnc-fullscreen', busy || (is3ds ? false : !hasSession));
  setDisabled('btn-novnc-copy', busy);
  setDisabled('btn-novnc-send-text', busy || !hasSession);
  setDisabled('btn-novnc-navigate', busy || !hasSession);
  setDisabled('btn-novnc-3ds-submit-code', busy || !canOperate || !awaiting3ds);

  document.querySelectorAll('[data-remote-key]').forEach((button) => {
    button.disabled = busy || !hasSession;
  });

  const textInput = $('novnc-remote-text');
  if (textInput) textInput.disabled = busy || !hasSession;
  const urlInput = $('novnc-url-input');
  if (urlInput) urlInput.disabled = busy || !hasSession;
  const otpInput = $('novnc-3ds-otp');
  if (otpInput) otpInput.disabled = busy || !canOperate || !awaiting3ds;
}

function setBusy(value) {
  state.busy = Boolean(value);
  syncControls();
}

function showWelcome({ title, text, kind = '' }) {
  const welcome = $('novnc-welcome');
  const frame = $('novnc-frame');
  if (!welcome || !frame) return;
  if (state.surface === '3ds') {
    $('novnc-welcome-title').textContent = title;
    $('novnc-welcome-text').textContent = text;
    return;
  }
  welcome.classList.remove('hidden', 'is-error', 'is-closed');
  if (kind) welcome.classList.add(kind);
  $('novnc-welcome-title').textContent = title;
  $('novnc-welcome-text').textContent = text;
  frame.classList.add('hidden');
  frame.removeAttribute('src');
  state.frameReady = false;
  setScreenStatus('尚未连接');
}

function hideWelcome() {
  $('novnc-welcome')?.classList.add('hidden');
  if (state.surface !== '3ds') $('novnc-frame')?.classList.remove('hidden');
}

function applySurfaceVisibility() {
  const is3ds = state.surface === '3ds';
  const welcome = $('novnc-welcome');
  const frame = $('novnc-frame');
  const view = $('novnc-3ds-view');
  const img = $('novnc-3ds-img');
  const loading = $('novnc-3ds-loading');
  view?.classList.toggle('hidden', !is3ds);
  img?.classList.toggle('hidden', !(is3ds && state.threeDsHasShot));
  loading?.classList.toggle('hidden', !is3ds || state.threeDsHasShot);
  if (is3ds) {
    welcome?.classList.add('hidden');
    frame?.classList.add('hidden');
    return;
  }
  if (state.session) {
    welcome?.classList.add('hidden');
    frame?.classList.remove('hidden');
  } else {
    welcome?.classList.remove('hidden');
    frame?.classList.add('hidden');
  }
}

function updateSurfaceUi() {
  const is3ds = state.surface === '3ds';
  const canOperate = state.canOperate3ds;
  const hadThreeDs = state.hadThreeDs;
  const awaiting3ds = state.viewMode === 'awaiting3ds';

  $('novnc-shortcut-row')?.classList.toggle('hidden', is3ds);
  $('novnc-text-row')?.classList.toggle('hidden', is3ds);
  $('novnc-url-row')?.classList.toggle('hidden', is3ds);
  $('novnc-3ds-controls')?.classList.toggle('hidden', !is3ds || !canOperate || !awaiting3ds);
  $('novnc-3ds-readonly')?.classList.toggle('hidden', !is3ds || canOperate || !awaiting3ds);
  // 3DS 模式下这些按钮会直接驱动上游验证动作，仅在当前订单可操作且处于等待阶段时展示。
  const operatorOnly = is3ds && (!canOperate || !awaiting3ds);
  $('btn-novnc-open')?.classList.toggle('hidden', operatorOnly);
  $('btn-novnc-done')?.classList.toggle('hidden', operatorOnly);
  $('btn-novnc-cancel')?.classList.toggle('hidden', operatorOnly);
  $('btn-novnc-restart')?.classList.toggle('hidden', is3ds);
  $('btn-novnc-close')?.classList.toggle('hidden', is3ds);

  const screenTitle = $('novnc-screen-title');
  if (screenTitle) screenTitle.textContent = is3ds ? '3DS 验证实时画面' : '远程验证画面';
  const isPaymentInspection = state.inspectMode === 'card-payment' && !is3ds;
  const btnOpen = $('btn-novnc-open');
  if (btnOpen) btnOpen.textContent = is3ds
    ? '点击验证（打开银行页）'
    : (isPaymentInspection ? '聚焦远程浏览器' : '点击验证（聚焦验证画面）');
  const btnDone = $('btn-novnc-done');
  if (btnDone) btnDone.textContent = is3ds
    ? '已完成验证 · 继续订阅'
    : (isPaymentInspection ? '检查完成 · 返回订单页' : '我已完成验证 · 继续执行');
  const toggle = $('btn-novnc-surface');
  if (toggle) {
    toggle.classList.toggle('hidden', !hadThreeDs);
    toggle.textContent = is3ds ? '切换到独立浏览器' : '切换到 3DS 实时画面';
  }
  const safety = $('novnc-safety-text');
  if (safety) {
    safety.textContent = is3ds
      ? '画面由上游实时同步发卡行 3DS 验证页。你可以直接点击画面中的按钮/输入框，或在下方提交短信验证码；完成后点击「已完成验证 · 继续订阅」。如需独立浏览器，可点击工具栏的「切换到独立浏览器」。'
      : (isPaymentInspection
        ? '这是独立的 noVNC 浏览器，不会连接上游原订单画面，也不会自动同步你的 Google 登录态。请在远程浏览器中登录同一 Google 账号，查看 Google Pay 的付款资料、卡片和活动记录。'
        : '支持直接点击上方验证画面中的任意按钮或输入框；如发卡行通过手机 App 弹窗确认，在手机确认后点击「我已完成验证 · 继续执行」返回订单页。每个成员、每个订单的浏览器 Cookie 与画面互相隔离。');
  }

  applySurfaceVisibility();
  syncControls();
}

function setSurface(next) {
  if (state.surface === next) return;
  state.surface = next;
  updateSurfaceUi();
}

function ensureNovncSession() {
  if (state.session?.id) return;
  if (state.busy) return;
  createSession();
}

function tidyFrame() {
  try {
    const frame = $('novnc-frame');
    const doc = frame?.contentDocument;
    if (!doc || !doc.head) return;
    if (!doc.getElementById('novnc-embed-tidy')) {
      const style = doc.createElement('style');
      style.id = 'novnc-embed-tidy';
      style.textContent = [
        '#noVNC_control_bar_anchor, #noVNC_status { display: none !important; }',
        '#noVNC_container { border-bottom-right-radius: 0 !important; }',
        'html, body { background: #0a0e16 !important; }'
      ].join('\n');
      doc.head.appendChild(style);
    }
  } catch {
    /* iframe 还未完成同源加载时忽略 */
  }
}

function focusFrame() {
  const frame = $('novnc-frame');
  if (!frame || frame.classList.contains('hidden') || !state.session) {
    toast('验证画面还没有准备好', 'bad');
    return false;
  }
  frame.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  try { frame.focus(); } catch { /* ignore */ }
  try { frame.contentWindow?.focus(); } catch { /* ignore */ }
  return true;
}

function updateScopeLabel() {
  const orderNo = scopeOrderNo();
  const label = orderNo ? `订单 ${orderNo}${state.inspectMode === 'card-payment' ? ' · 失败检查' : ''}` : '个人隔离浏览器';
  const el = $('novnc-scope-label');
  if (el) el.textContent = `${label} · 每个会话独立 Cookie 与显示画面`;
}

function openSession(session) {
  state.session = session;
  state.frameReady = false;
  hideWelcome();
  applySurfaceVisibility();
  const frame = $('novnc-frame');
  frame.src = session.viewerPath;
  setScreenStatus('正在连接 noVNC…');
  setConnectionHint('正在准备远程画面');
  setStatus('正在连接远程画面…', 'pill-warn');
  syncControls();
  window.setTimeout(() => {
    if (state.session?.id === session.id && state.frameReady) return;
    if (state.session?.id !== session.id) return;
    setScreenStatus('等待验证画面加载…');
  }, 10_000);
}

async function createSession({ restart = false } = {}) {
  if (state.busy) return;
  setBusy(true);
  try {
    if (restart && state.session?.id) {
      await api(`/api/public/novnc/session/${encodeURIComponent(state.session.id)}`, { method: 'DELETE' }).catch(() => {});
      state.session = null;
    }
    setStatus('正在创建隔离浏览器…', 'pill-warn');
    setConnectionHint('正在启动独立的 Chromium 会话');
    showWelcome({
      title: restart ? '正在重启隔离浏览器' : '正在准备你的隔离浏览器',
      text: '首次打开需要几秒启动 Chromium。每个人、每个订单都会使用独立的会话、Cookie 和显示画面。'
    });
    const data = await api('/api/public/novnc/session', {
      method: 'POST',
      body: JSON.stringify({
        scope: state.scope,
        ...(state.inspectMode ? { inspect: state.inspectMode } : {})
      })
    });
    openSession(data.session);
    if (state.inspectMode === 'card-payment' && data.session?.id) {
      try {
        await api(`/api/public/novnc/session/${encodeURIComponent(data.session.id)}/navigate`, {
          method: 'POST',
          body: JSON.stringify({ url: CARD_PAYMENT_INSPECTION_URL })
        });
      } catch {
        toast('浏览器已启动，但自动打开 Google Pay 失败，请在远程地址栏手动输入 pay.google.com', 'bad');
      }
    }
    if (restart) toast('隔离浏览器已重启，旧登录态已清除', 'ok');
  } catch (error) {
    state.session = null;
    setStatus('启动失败', 'pill-bad');
    setConnectionHint('远程浏览器启动失败');
    setScreenStatus('启动失败');
    if (state.viewMode === 'generic' || state.viewMode === 'awaiting3ds') {
      setCountdown('会话启动失败', 'is-bad');
    }
    showWelcome({
      title: '隔离浏览器暂时不可用',
      text: error.message || '请确认 noVNC 容器已正常启动后重试。',
      kind: 'is-error'
    });
    applySurfaceVisibility();
    toast(error.message || '创建隔离浏览器失败', 'bad');
  } finally {
    setBusy(false);
  }
}

function refreshFrame() {
  if (!state.session?.id) {
    toast('当前没有正在运行的验证浏览器', 'bad');
    return;
  }
  state.frameReady = false;
  const frame = $('novnc-frame');
  frame.classList.remove('hidden');
  frame.src = state.session.viewerPath;
  setScreenStatus('正在重新连接画面…');
  setConnectionHint('正在刷新远程画面');
  setStatus('正在刷新画面…', 'pill-warn');
}

async function destroyCurrentSession() {
  if (!state.session?.id) return;
  const id = state.session.id;
  state.session = null;
  await api(`/api/public/novnc/session/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  applySurfaceVisibility();
  syncControls();
}

async function closeSessionAndStay() {
  if (state.busy) return;
  if (!state.session?.id) return;
  if (!confirm('关闭后，这个远程浏览器里的登录态、Cookie 和未提交页面都会清除。确定关闭？')) return;
  setBusy(true);
  try {
    await destroyCurrentSession();
    setStatus('会话已关闭', 'pill-muted');
    setConnectionHint('远程浏览器已关闭');
    setScreenStatus('会话已关闭');
    if (state.viewMode === 'generic' || state.viewMode === 'awaiting3ds') {
      setCountdown('会话已关闭', '');
    }
    showWelcome({
      title: '隔离浏览器已关闭',
      text: '该会话的 Cookie、缓存和未提交页面已经清除。点击「重启浏览器」可创建一个全新的隔离会话。',
      kind: 'is-closed'
    });
  } catch (error) {
    toast(error.message || '关闭会话失败', 'bad');
  } finally {
    setBusy(false);
  }
}

async function leaveVerification({ cancel = false } = {}) {
  if (state.busy) return;
  const text = cancel
    ? '确认关闭验证窗口并返回工作台？此操作只会关闭当前远程浏览器会话，不会取消订单。'
    : '已完成人工验证？将返回工作台查看订单的后续状态；当前远程浏览器会保留一段时间，稍后自动清理。';
  if (!confirm(text)) return;
  if (cancel) {
    setBusy(true);
    try {
      await destroyCurrentSession();
    } finally {
      setBusy(false);
    }
  }
  location.href = '/gemini';
}

async function refreshOrder() {
  if (!isOrderScope() || state.orderTerminal) return;
  const orderNo = scopeOrderNo();
  try {
    const response = await fetch(`/api/public/orders/lookup?q=${encodeURIComponent(orderNo)}`, {
      credentials: 'same-origin',
      cache: 'no-store'
    });
    if (response.status === 401) {
      location.replace(`/admin?next=${encodeURIComponent(location.pathname + location.search)}`);
      return;
    }
    if (response.status === 404) {
      if (!state.orderMissingNotified) {
        state.orderMissingNotified = true;
        setOrderMeta(null);
        setPrompt('未找到该订单或当前账号无权查看，仍可使用下方的独立隔离浏览器');
      }
      state.orderTerminal = true;
      stopOrderPolling();
      return;
    }
    if (!response.ok) return;
    const data = await response.json();
    if (data.order) {
      state.order = data.order;
      applyOrderView(data.order);
    }
  } catch {
    /* 网络抖动时等待下一次轮询 */
  }
}

function stopOrderPolling() {
  if (state.orderTimer) {
    clearInterval(state.orderTimer);
    state.orderTimer = null;
  }
}

function stopThreeDsPolling() {
  if (state.threeDsTimer) {
    clearInterval(state.threeDsTimer);
    state.threeDsTimer = null;
  }
}

function startThreeDsPolling() {
  if (state.threeDsTimer) return;
  refreshThreeDs(true);
  state.threeDsTimer = setInterval(() => refreshThreeDs(false), 2000);
}

function renderThreeDsButtons(buttons) {
  const wrap = $('novnc-3ds-buttons');
  if (!wrap) return;
  const list = Array.isArray(buttons) ? buttons.filter(Boolean).slice(0, 8) : [];
  const labels = list
    .map((item) => (typeof item === 'string' ? item : (item?.label || item?.text || '')))
    .map((label) => String(label || '').trim())
    .filter(Boolean);
  if (!labels.length || !state.canOperate3ds) {
    wrap.classList.add('hidden');
    wrap.innerHTML = '';
    return;
  }
  wrap.innerHTML = '<span class="novnc-shortcut-label">页面按钮：</span>' + labels.map((label) => (
    `<button class="novnc-chip" type="button" data-tds-btn="${escHtml(label)}">${escHtml(label)}</button>`
  )).join('');
  wrap.classList.remove('hidden');
}

async function loadThreeDsShot(force = false) {
  try {
    const r = await api(`/api/public/orders/${encodeURIComponent(scopeOrderNo())}/3ds/screenshot?format=base64`);
    if (r.dataUrl) {
      const img = $('novnc-3ds-img');
      if (img) img.src = r.dataUrl;
      state.threeDsHasShot = true;
      if (r.screenshotVersion != null) state.threeDsShotVer = r.screenshotVersion;
      setScreenStatus(`3DS 实时画面 · 更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
    } else if (force) {
      toast('暂未获取到 3DS 验证画面，请稍候重试', 'bad');
    }
  } catch (error) {
    if (force) toast(error.message || '获取 3DS 验证画面失败', 'bad');
  } finally {
    applySurfaceVisibility();
  }
}

async function refreshThreeDs(forceShot = false) {
  if (!isOrderScope() || state.threeDsPollBusy) return;
  const orderNo = scopeOrderNo();
  state.threeDsPollBusy = true;
  try {
    const r = await api(`/api/public/orders/${encodeURIComponent(orderNo)}/3ds`);
    state.canOperate3ds = Boolean(r.canOperate);
    state.threeDs = r.threeDs || null;
    if (r.order) {
      state.order = r.order;
      applyOrderView(r.order);
    }
    if (state.viewMode !== 'awaiting3ds') {
      stopThreeDsPolling();
      renderThreeDsButtons([]);
      updateSurfaceUi();
      return;
    }
    const td = state.threeDs || {};
    state.orderDeadline = parseTime(td.expiresAt || state.order?.threeDsExpiresAt) || state.orderDeadline;
    const promptText = td.prompt || td.message
      || state.order?.threeDsNotice
      || '发卡行要求进行 3DS 安全验证，请点击「点击验证」或在画面中完成验证。';
    setPrompt(promptText + (td.lastActionStatus ? `（最近操作：${td.lastActionStatus}）` : ''));
    renderThreeDsButtons(td.buttons);
    updateCountdown();
    const shotVer = td.screenshotVersion ?? null;
    if (forceShot || (td.hasScreenshot && (shotVer === null || shotVer !== state.threeDsShotVer))) {
      await loadThreeDsShot(forceShot);
    }
    setStatus(state.canOperate3ds ? '3DS 实时画面 · 等待操作' : '3DS 实时画面 · 无操作权限', 'pill-warn');
    setConnectionHint(state.canOperate3ds ? '可直接点击画面或输入验证码' : '当前登录账号无权操作该订单');
    updateSurfaceUi();
  } catch (error) {
    console.error('[novnc] refreshThreeDs failed:', error);
    if (forceShot) toast(error.message || '获取 3DS 验证状态失败', 'bad');
  } finally {
    state.threeDsPollBusy = false;
  }
}

async function sendThreeDsAction(payload, okMsg) {
  if (state.threeDsBusy || state.busy) return;
  if (!state.canOperate3ds) {
    toast('当前登录账号无权操作该订单的 3DS 验证', 'bad');
    return;
  }
  state.threeDsBusy = true;
  setBusy(true);
  try {
    const r = await api(`/api/public/orders/${encodeURIComponent(scopeOrderNo())}/3ds/action`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (r.order) {
      state.order = r.order;
      applyOrderView(r.order);
    }
    if (r.threeDs) state.threeDs = r.threeDs;
    if (okMsg) toast(okMsg, 'ok');
    setTimeout(() => { refreshThreeDs(false); }, 900);
  } catch (error) {
    toast(error.message || '3DS 操作失败', 'bad');
  } finally {
    state.threeDsBusy = false;
    setBusy(false);
  }
}

function handleThreeDsScreenClick(ev) {
  const img = $('novnc-3ds-img');
  const wrap = $('novnc-3ds-wrap');
  if (!img || !wrap || !state.threeDsHasShot) return;
  if (!state.canOperate3ds) {
    toast('当前登录账号无权操作该订单的 3DS 验证', 'bad');
    return;
  }
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
  const wrapRect = wrap.getBoundingClientRect();
  const dot = document.createElement('span');
  dot.className = 'novnc-3ds-dot';
  dot.style.left = `${Math.round(ev.clientX - wrapRect.left)}px`;
  dot.style.top = `${Math.round(ev.clientY - wrapRect.top)}px`;
  wrap.appendChild(dot);
  setTimeout(() => dot.remove(), 800);
  sendThreeDsAction({ action: 'click_point', x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) }, '已发送页面点击坐标');
}

function applyOrderView(order) {
  setOrderMeta(order);
  const status = String(order.status || '').toUpperCase();
  const stageLabel = order.stageLabel || '';

  if (status === 'SUCCESS') {
    state.viewMode = 'success';
    state.orderTerminal = true;
    stopOrderPolling();
    stopThreeDsPolling();
    setTitle('发卡行 3DS 验证已完成', '订阅已成功激活。你可以返回工作台查看订单详情。');
    setPrompt('验证已通过，订单已成功完成。');
    setCountdown('验证已通过 · 订阅已激活', 'is-ok');
    setConnectionHint('验证已通过 · 订阅已激活');
    setStatus('验证已通过 · 订阅已激活', 'pill-ok');
    if (state.surface === 'novnc') setScreenStatus('验证已通过');
    updateSurfaceUi();
    return;
  }

  if (status === 'FAILED' || status === 'CANCELLED') {
    state.viewMode = 'failed';
    state.orderTerminal = true;
    stopOrderPolling();
    stopThreeDsPolling();
    if (status === 'FAILED' && state.inspectMode === 'card-payment') {
      setTitle('查看卡片验证失败详情', '下方是独立 noVNC 浏览器并已前往 Google Pay。请登录同一 Google 账号，查看付款资料、银行卡和活动记录；此浏览器不会连接上游原订单画面。');
      setPrompt(order.errorMessage || stageLabel || '卡片验证失败');
      setCountdown('订单失败 · 可检查账号', 'is-bad');
      setConnectionHint('独立 noVNC 浏览器 · 请手动登录 Google 账号');
      setStatus('失败检查浏览器', 'pill-bad');
      if (state.surface === 'novnc') setScreenStatus('订单失败 · 独立检查浏览器');
      updateSurfaceUi();
      return;
    }
    setTitle('订单未能完成', '订单已结束。你仍然可以使用下方隔离浏览器手动处理验证，或返回工作台查看订单详情。');
    setPrompt(order.errorMessage || stageLabel || '订单已结束');
    setCountdown('订单已结束', 'is-bad');
    setConnectionHint('订单已结束');
    setStatus('订单已结束', 'pill-bad');
    if (state.surface === 'novnc') setScreenStatus('订单已结束');
    updateSurfaceUi();
    return;
  }

  if (order.awaiting3ds) {
    state.viewMode = 'awaiting3ds';
    state.hadThreeDs = true;
    state.orderDeadline = parseTime(order.threeDsExpiresAt);
    if (state.surface !== '3ds') {
      state.surface = '3ds';
      state.threeDsHasShot = false;
      state.threeDsShotVer = null;
      setStatus('正在同步 3DS 验证画面…', 'pill-warn');
      setConnectionHint('实时同步上游 3DS 验证画面');
    }
    setTitle(
      '发卡行触发 3DS 安全验证',
      '发卡行触发 3DS 安全验证，下方已实时同步上游验证页面；你可以直接点击画面或输入验证码完成验证。'
    );
    setPrompt(order.threeDsNotice || stageLabel || '请在弹出的验证页面中完成发卡行 3DS 验证。');
    if (state.orderDeadline) updateCountdown();
    else setCountdown('等待点击验证');
    updateSurfaceUi();
    startThreeDsPolling();
    return;
  }

  state.viewMode = 'other';
  state.orderDeadline = 0;
  stopThreeDsPolling();
  if (state.surface === '3ds') {
    state.surface = 'novnc';
    state.threeDs = null;
    updateSurfaceUi();
    ensureNovncSession();
  }
  if (order.awaitingLogin) {
    setTitle('等待云端免插件登录', '订单正在等待云端登录完成。你也可以在下方隔离浏览器中手动登录该账号。');
    setPrompt('请在云端登录窗口或下方远程画面中完成 Google 登录。');
  } else if (order.awaitingRegionConfirm) {
    setTitle('支付锁区等待审批', '当前订单正在等待管理员确认是否按锁定地区继续付款，你可以在下方浏览器中查看账号页面。');
    setPrompt(stageLabel || '等待管理员审批锁定地区。');
  } else {
    setTitle('人工验证窗口', '当前订单未处于 3DS 验证阶段。你仍可在此隔离浏览器中手动处理登录、人机验证或付款验证。');
    setPrompt(stageLabel || '等待你在远程画面内完成操作。');
  }
  setCountdown(status === 'RUNNING' ? '订单执行中' : '隔离浏览器运行中', 'is-ok');
  setConnectionHint('远程验证浏览器可用');
  updateSurfaceUi();
}

function updateCountdown() {
  if (state.viewMode !== 'awaiting3ds' || !state.orderDeadline) return;
  const left = Math.max(0, Math.ceil((state.orderDeadline - Date.now()) / 1000));
  if (left <= 0) {
    setCountdown('等待点击验证 · 已超时', 'is-bad');
  } else {
    setCountdown(`等待点击验证 · 剩余 ${left}s`, left <= 30 ? 'is-bad' : '');
  }
}

async function sendRemoteKey(key) {
  if (!state.session?.id) return toast('远程浏览器尚未准备好', 'bad');
  try {
    await api(`/api/public/novnc/session/${encodeURIComponent(state.session.id)}/input`, {
      method: 'POST',
      body: JSON.stringify({ key })
    });
    focusFrame();
  } catch (error) {
    toast(error.message || '发送快捷按键失败', 'bad');
  }
}

async function sendRemoteText() {
  const input = $('novnc-remote-text');
  if (!input) return;
  const text = input.value;
  if (!text) return toast('请先输入要发送的验证码或文本', 'bad');
  if (!state.session?.id) return toast('远程浏览器尚未准备好', 'bad');
  try {
    await api(`/api/public/novnc/session/${encodeURIComponent(state.session.id)}/input`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    input.value = '';
    toast('已发送到远程浏览器的当前焦点', 'ok');
    focusFrame();
  } catch (error) {
    toast(error.message || '发送文本失败', 'bad');
  }
}

const THEME_ORDER = ['auto', 'light', 'dark'];

function resolveTheme(preference) {
  if (preference === 'dark' || preference === 'light') return preference;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(preference) {
  const resolved = resolveTheme(preference);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.classList.toggle('dark', resolved === 'dark');
  document.documentElement.classList.toggle('light', resolved !== 'dark');
  localStorage.setItem('portal_theme', preference);
  const button = $('btn-novnc-theme');
  if (button) {
    button.title = `主题：${preference === 'auto' ? '自动' : preference === 'dark' ? '深色' : '浅色'}`;
    button.setAttribute('aria-label', button.title);
  }
}

function cycleTheme() {
  const current = localStorage.getItem('portal_theme') || 'auto';
  const next = THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length];
  applyTheme(next);
  toast(`主题已切换为${next === 'auto' ? '自动' : next === 'dark' ? '深色' : '浅色'}`, 'ok');
}

$('novnc-frame').addEventListener('load', () => {
  if (!state.session) return;
  tidyFrame();
  state.frameReady = true;
  if (state.surface === '3ds') {
    applySurfaceVisibility();
    return;
  }
  setScreenStatus('画面已连接');
  setConnectionHint('点击画面后可直接操作远程浏览器');
  if (state.viewMode === 'success' || state.viewMode === 'failed') return;
  if (state.viewMode === 'generic') setCountdown('隔离浏览器已就绪', 'is-ok');
  setStatus('隔离浏览器已就绪', 'pill-ok');
});

$('btn-novnc-open').addEventListener('click', () => {
  if (state.surface === '3ds') {
    sendThreeDsAction({ action: 'click_continue' }, '已触发点击验证');
    return;
  }
  if (!state.session?.id) {
    ensureNovncSession();
    return;
  }
  if (focusFrame()) {
    toast('已聚焦验证画面，请按画面提示完成验证', 'ok');
  }
});

$('btn-novnc-done').addEventListener('click', () => {
  if (state.surface === '3ds') {
    sendThreeDsAction({ action: 'continue' }, '已通知继续完成订阅');
    return;
  }
  leaveVerification({ cancel: false });
});

$('btn-novnc-cancel').addEventListener('click', () => {
  if (state.surface === '3ds') {
    if (!state.canOperate3ds) {
      toast('当前登录账号无权操作该订单的 3DS 验证', 'bad');
      return;
    }
    if (!confirm('确认取消本次 3DS 验证？取消后该订单将结束。')) return;
    sendThreeDsAction({ action: 'cancel' }, '已取消 3DS 验证');
    return;
  }
  leaveVerification({ cancel: true });
});

$('btn-novnc-refresh').addEventListener('click', () => {
  if (state.surface === '3ds') {
    toast('正在刷新 3DS 验证画面', 'ok');
    refreshThreeDs(true);
    return;
  }
  refreshFrame();
});
$('btn-novnc-close').addEventListener('click', closeSessionAndStay);

$('btn-novnc-restart').addEventListener('click', () => {
  const message = state.session?.id
    ? '重启会关闭当前远程浏览器并清除它的登录态，确定继续？'
    : '确定创建一个新的隔离浏览器会话？';
  if (!confirm(message)) return;
  createSession({ restart: true });
});

$('btn-novnc-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('入口链接已复制；其他成员打开后会创建自己的隔离会话', 'ok');
  } catch {
    toast('复制失败，请直接从浏览器地址栏复制', 'bad');
  }
});

$('btn-novnc-fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $('novnc-stage').requestFullscreen();
  } catch {
    toast('当前浏览器不允许进入全屏，请按 F11', 'bad');
  }
});

document.querySelectorAll('[data-remote-key]').forEach((button) => {
  button.addEventListener('click', () => sendRemoteKey(button.dataset.remoteKey));
});

$('btn-novnc-send-text').addEventListener('click', sendRemoteText);
$('novnc-remote-text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    sendRemoteText();
  }
});

async function navigateRemote() {
  const input = $('novnc-url-input');
  if (!input) return;
  const raw = input.value.trim();
  if (!raw) return toast('请输入要打开的网址', 'bad');
  if (!state.session?.id) return toast('远程浏览器尚未准备好', 'bad');
  let url = raw;
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    await api(`/api/public/novnc/session/${encodeURIComponent(state.session.id)}/navigate`, {
      method: 'POST',
      body: JSON.stringify({ url })
    });
    input.value = '';
    toast('已让远程浏览器打开该网址', 'ok');
    focusFrame();
  } catch (error) {
    toast(error.message || '打开网址失败', 'bad');
  }
}

$('btn-novnc-navigate').addEventListener('click', navigateRemote);
$('novnc-url-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    navigateRemote();
  }
});

$('btn-novnc-surface').addEventListener('click', () => {
  if (state.surface === '3ds') {
    setSurface('novnc');
    ensureNovncSession();
    if (state.session?.id && state.frameReady) {
      setStatus('独立浏览器已就绪', 'pill-ok');
      setConnectionHint('点击画面后可直接操作远程浏览器');
      setScreenStatus('画面已连接');
    }
    toast('已切换到独立隔离浏览器', 'ok');
    return;
  }
  if (!state.hadThreeDs) return;
  setSurface('3ds');
  setStatus('正在同步 3DS 验证画面…', 'pill-warn');
  setConnectionHint('实时同步上游 3DS 验证画面');
  refreshThreeDs(true);
});

$('novnc-3ds-img').addEventListener('click', handleThreeDsScreenClick);

$('novnc-3ds-buttons').addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-tds-btn]');
  if (!btn) return;
  const label = btn.dataset.tdsBtn || '';
  sendThreeDsAction({ action: 'click_button', label }, `已点击按钮「${label}」`);
});

$('btn-novnc-3ds-submit-code').addEventListener('click', () => {
  const input = $('novnc-3ds-otp');
  if (!input) return;
  const code = input.value.trim();
  if (!code) return toast('请先输入验证码', 'bad');
  input.value = '';
  sendThreeDsAction({ action: 'submit_code', code }, '已提交 3DS 验证码');
});

$('novnc-3ds-otp').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    $('btn-novnc-3ds-submit-code').click();
  }
});

$('btn-novnc-theme').addEventListener('click', cycleTheme);
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if ((localStorage.getItem('portal_theme') || 'auto') === 'auto') applyTheme('auto');
});

(async () => {
  state.scope = currentScope();
  state.inspectMode = new URLSearchParams(location.search).get('inspect') === 'card-payment' ? 'card-payment' : '';
  updateScopeLabel();
  applyTheme(localStorage.getItem('portal_theme') || 'auto');
  setCountdown('正在准备验证窗口…');
  setTitle('正在准备人工验证窗口', '正在读取订单状态并连接验证画面。');
  updateSurfaceUi();

  state.countdownTimer = setInterval(updateCountdown, 1000);

  if (isOrderScope()) {
    await refreshOrder();
    state.orderTimer = setInterval(refreshOrder, 8000);
    if (state.surface === 'novnc') ensureNovncSession();
  } else {
    state.viewMode = 'generic';
    setTitle('人工验证窗口', '请在下方隔离浏览器中完成登录、人机验证或付款验证。每个成员、每个订单的浏览器 Cookie 与画面互相隔离。');
    setPrompt('等待你在远程画面内操作；完成后返回工作台查看结果。');
    setCountdown('正在准备隔离浏览器…');
    updateSurfaceUi();
    ensureNovncSession();
  }
})();
