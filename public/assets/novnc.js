const $ = (id) => document.getElementById(id);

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
  lastDoneToastAt: 0
};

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

  ['btn-novnc-open', 'btn-novnc-done', 'btn-novnc-cancel', 'btn-novnc-restart'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = busy;
  });

  ['btn-novnc-refresh', 'btn-novnc-close', 'btn-novnc-fullscreen', 'btn-novnc-copy', 'btn-novnc-send-text'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = busy || !hasSession;
  });

  document.querySelectorAll('[data-remote-key]').forEach((button) => {
    button.disabled = busy || !hasSession;
  });

  const textInput = $('novnc-remote-text');
  if (textInput) textInput.disabled = busy || !hasSession;
}

function setBusy(value) {
  state.busy = Boolean(value);
  syncControls();
}

function showWelcome({ title, text, kind = '' }) {
  const welcome = $('novnc-welcome');
  const frame = $('novnc-frame');
  if (!welcome || !frame) return;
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
  $('novnc-frame')?.classList.remove('hidden');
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
  const label = orderNo ? `订单 ${orderNo}` : '个人隔离浏览器';
  const el = $('novnc-scope-label');
  if (el) el.textContent = `${label} · 每个会话独立 Cookie 与显示画面`;
}

function openSession(session) {
  state.session = session;
  state.frameReady = false;
  hideWelcome();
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
      body: JSON.stringify({ scope: state.scope })
    });
    openSession(data.session);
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

function applyOrderView(order) {
  setOrderMeta(order);
  const status = String(order.status || '').toUpperCase();
  const stageLabel = order.stageLabel || '';

  if (status === 'SUCCESS') {
    state.viewMode = 'success';
    state.orderTerminal = true;
    stopOrderPolling();
    setTitle('发卡行 3DS 验证已完成', '订阅已成功激活。你可以点击「我已完成验证 · 继续执行」返回工作台查看订单详情。');
    setPrompt('验证已通过，订单已成功完成。');
    setCountdown('验证已通过 · 订阅已激活', 'is-ok');
    setConnectionHint('远程验证已完成');
    setStatus('验证已通过 · 订阅已激活', 'pill-ok');
    return;
  }

  if (status === 'FAILED' || status === 'CANCELLED') {
    state.viewMode = 'failed';
    state.orderTerminal = true;
    stopOrderPolling();
    setTitle('订单未能完成', '订单已结束。你仍然可以使用下方隔离浏览器手动处理验证，或返回工作台联系管理员。');
    setPrompt(order.errorMessage || stageLabel || '订单已结束');
    setCountdown('订单已结束', 'is-bad');
    setConnectionHint('订单已结束');
    setStatus('订单已结束', 'pill-bad');
    return;
  }

  if (order.awaiting3ds) {
    state.viewMode = 'awaiting3ds';
    state.orderDeadline = parseTime(order.threeDsExpiresAt);
    setTitle(
      '发卡行触发 3DS 安全验证',
      '发卡行触发 3DS 安全验证，请在下方远程画面中完成验证，或按画面提示操作。'
    );
    setPrompt(order.threeDsNotice || stageLabel || '请在弹出的验证页面中完成发卡行 3DS 验证。');
    if (!state.orderDeadline) setCountdown('等待点击验证');
    updateCountdown();
    return;
  }

  state.viewMode = 'other';
  state.orderDeadline = 0;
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
  setScreenStatus('画面已连接');
  setConnectionHint('点击画面后可直接操作远程浏览器');
  if (state.viewMode === 'success' || state.viewMode === 'failed') return;
  if (state.viewMode === 'generic') setCountdown('隔离浏览器已就绪', 'is-ok');
  setStatus('隔离浏览器已就绪', 'pill-ok');
});

$('btn-novnc-open').addEventListener('click', () => {
  if (!state.session?.id) {
    createSession();
    return;
  }
  if (focusFrame()) {
    toast('已聚焦验证画面，请按画面提示完成验证', 'ok');
  }
});

$('btn-novnc-done').addEventListener('click', () => leaveVerification({ cancel: false }));
$('btn-novnc-cancel').addEventListener('click', () => leaveVerification({ cancel: true }));
$('btn-novnc-refresh').addEventListener('click', refreshFrame);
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

$('btn-novnc-theme').addEventListener('click', cycleTheme);
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if ((localStorage.getItem('portal_theme') || 'auto') === 'auto') applyTheme('auto');
});

(() => {
  state.scope = currentScope();
  updateScopeLabel();
  applyTheme(localStorage.getItem('portal_theme') || 'auto');
  setCountdown('正在准备验证窗口…');
  setTitle('正在准备人工验证窗口', '正在连接隔离浏览器，并读取订单状态。');
  syncControls();

  if (isOrderScope()) {
    refreshOrder();
    state.orderTimer = setInterval(refreshOrder, 8000);
  } else {
    state.viewMode = 'generic';
    setTitle('人工验证窗口', '请在下方隔离浏览器中完成登录、人机验证或付款验证。每个成员、每个订单的浏览器 Cookie 与画面互相隔离。');
    setPrompt('等待你在远程画面内操作；完成后返回工作台查看结果。');
    setCountdown('正在准备隔离浏览器…');
  }

  state.countdownTimer = setInterval(updateCountdown, 1000);
  createSession();
})();
