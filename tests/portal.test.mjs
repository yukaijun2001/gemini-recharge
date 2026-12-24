import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RedeemService, classifyUpstreamOrder } from '../src/services/redeem-service.js';
import { PortalDb, recoverUnchargedPlanFailureCards } from '../src/store/db.js';

function createDb() {
  return {
    state: { orders: [] },
    getPlan(id) {
      return { id, enabled: true, serviceType: 'gemini' };
    },
    getRawSettings() {
      return { maxEmailFailures: 5 };
    },
    checkMemberQuota() {
      return { ok: true };
    },
    getAdminProfile() {
      return { username: 'admin' };
    }
  };
}

function createService(upstream = {}) {
  let createCalls = 0;
  const fakeUpstream = {
    async createSessionSlot() {
      createCalls += 1;
      return {
        ok: true,
        sessionId: `up-${createCalls}`,
        sessionToken: `token-${createCalls}`,
        expiresAt: Math.floor(Date.now() / 1000) + 1800
      };
    },
    async getSessionStatus() {
      return { ok: true, data: { hasSession: false } };
    },
    ...upstream
  };
  const service = new RedeemService({
    db: createDb(),
    upstream: fakeUpstream,
    telegram: {}
  });
  return {
    service,
    get createCalls() {
      return createCalls;
    }
  };
}

test('normalizes session slot expiry in seconds, ISO and missing formats', async () => {
  const { service } = createService({
    async createSessionSlot() {
      return {
        ok: true,
        sessionId: 'iso',
        sessionToken: 'token',
        expiresAt: new Date(Date.now() + 900_000).toISOString()
      };
    }
  });
  const iso = await service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.equal(iso.ok, true);
  assert.ok(Math.abs(iso.slot.expiresAt - (Date.now() + 900_000)) < 1500);

  const secondsService = createService();
  const seconds = await secondsService.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.ok(Math.abs(seconds.slot.expiresAt - (Date.now() + 1_800_000)) < 1500);

  const fallbackService = createService({
    async createSessionSlot() {
      return { ok: true, sessionId: 'none', sessionToken: 'token' };
    }
  });
  const fallback = await fallbackService.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.ok(Math.abs(fallback.slot.expiresAt - (Date.now() + 1_800_000)) < 1500);
});

test('reuses an authorized slot unless forceNew is requested', async () => {
  const fixture = createService();
  const first = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const stored = fixture.service.slots.get(first.slot.id);
  stored.hasSession = true;
  stored.email = 'user@example.com';

  const reused = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.slot.id, first.slot.id);
  assert.equal(reused.slot.hasSession, true);
  assert.equal(reused.slot.email, 'user@example.com');
  assert.equal(reused.slot.sessionToken, first.slot.sessionToken);
  assert.equal(fixture.createCalls, 1);

  const renewed = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1', forceNew: true });
  assert.equal(renewed.ok, true);
  assert.notEqual(renewed.slot.id, first.slot.id);
  assert.equal(renewed.slot.sessionId, 'up-2');
  assert.equal(fixture.createCalls, 2);
});

test('expired slots are removed and never returned by status polling', async () => {
  const fixture = createService();
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const stored = fixture.service.slots.get(created.slot.id);
  stored.expiresAt = Date.now() - 1;

  const status = await fixture.service.getSlotStatus(created.slot.id, { ownerId: 'u1' });
  assert.equal(status.ok, false);
  assert.equal(status.error, 'SLOT_EXPIRED');
  assert.equal(fixture.service.slots.has(created.slot.id), false);

  const fresh = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const polled = await fixture.service.getSlotStatus(fresh.slot.id, { ownerId: 'u1' });
  assert.equal(polled.ok, true);
  assert.equal('sessionToken' in polled, false);
});

test('upstream expired-session responses are mapped to SLOT_EXPIRED', async () => {
  const fixture = createService({
    async getSessionStatus() {
      return { ok: false, status: 410, error: 'GONE' };
    }
  });
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const status = await fixture.service.getSlotStatus(created.slot.id, { ownerId: 'u1' });
  assert.equal(status.ok, false);
  assert.equal(status.error, 'SLOT_EXPIRED');
  assert.equal(fixture.service.slots.has(created.slot.id), false);
});

test('submitting an expired slot fails before creating an order', async () => {
  let createOrderCalls = 0;
  const fixture = createService({
    async createOrder() {
      createOrderCalls += 1;
      throw new Error('must not be called');
    }
  });
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  fixture.service.slots.get(created.slot.id).expiresAt = Date.now() - 1;

  const result = await fixture.service.submitRedemption({
    planId: 'p1',
    slotId: created.slot.id,
    owner: { id: 'u1', role: 'member', displayName: 'User' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SLOT_EXPIRED');
  assert.equal(createOrderCalls, 0);
});

test('submission handles an upstream session that died while polling', async () => {
  const fixture = createService({
    async getSessionStatus() {
      return { ok: false, status: 404, error: 'SESSION_NOT_FOUND' };
    }
  });
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const stored = fixture.service.slots.get(created.slot.id);

  const result = await fixture.service.submitRedemption({
    planId: 'p1',
    slotId: created.slot.id,
    owner: { id: 'u1', role: 'member', displayName: 'User' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SLOT_EXPIRED');
  assert.equal(stored.submitting, false);
});

test('uncharged subscription failures release the card and explain the state', () => {
  const classified = classifyUpstreamOrder({
    status: 'SUBSCRIPTION_PENDING',
    worker: {
      result: {
        subscribeError: 'PLAN_NOT_FOUND_ON_PAGE',
        subscribeDetail: '当前账号页面未找到目标订阅套餐（可能已开通该套餐、不符合套餐年付条件或当前地区不支持）'
      }
    },
    outcome: { code: 'PLAN_NOT_FOUND_ON_PAGE' }
  });
  assert.equal(classified.state, 'FAILED');
  assert.equal(classified.cardBound, true);
  assert.equal(classified.chargeSubmitted, false);
  assert.equal(classified.cardConsumed, false);
  assert.equal(classified.retryable, true);
  assert.match(classified.errorMessage, /^订阅未完成（本次未扣款，卡片保持可用）：/);

  const postBindFailed = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'SUBSCRIBE', result: { detail: '目标套餐不存在' } }
  });
  assert.equal(postBindFailed.cardBound, true);
  assert.equal(postBindFailed.cardConsumed, false);
  assert.match(postBindFailed.errorMessage, /^订阅未完成（本次未扣款，卡片保持可用）：/);

  const chargeSubmitted = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'SUBSCRIBE', result: { detail: '扣款待确认，未收到订阅生效回执' } },
    outcome: { code: 'SUBSCRIBE_UNCONFIRMED', chargeSubmitted: true }
  });
  assert.equal(chargeSubmitted.chargeSubmitted, true);
  assert.equal(chargeSubmitted.cardConsumed, true);
  assert.match(chargeSubmitted.errorMessage, /^已发起扣款但订阅未完成：/);

  const preBindFailed = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'LOGIN', error: '登录失败' }
  });
  assert.equal(preBindFailed.cardBound, false);
  assert.equal(preBindFailed.errorMessage, '登录失败');
});

test('finalizeCardUsage only consumes a card when a charge was submitted', () => {
  const db = {
    state: {
      settings: { autoDeclineCardOnPaymentDeclined: true },
      cards: [
        {
          id: 'card_uncharged',
          status: 'active',
          inUseCount: 1,
          usedCount: 0,
          maxUses: 1,
          lastError: ''
        },
        {
          id: 'card_charged',
          status: 'active',
          inUseCount: 1,
          usedCount: 0,
          maxUses: 1,
          lastError: ''
        }
      ]
    },
    save() {}
  };
  PortalDb.prototype.finalizeCardUsage.call(db, 'card_uncharged', {
    succeeded: false,
    consumed: false,
    declined: false,
    errorNote: '订阅未完成（本次未扣款）'
  });
  const uncharged = db.state.cards[0];
  assert.equal(uncharged.inUseCount, 0);
  assert.equal(uncharged.usedCount, 0);
  assert.equal(uncharged.status, 'active');

  PortalDb.prototype.finalizeCardUsage.call(db, 'card_charged', {
    succeeded: false,
    consumed: true,
    declined: false,
    errorNote: '已发起扣款但订阅未完成'
  });
  const charged = db.state.cards[1];
  assert.equal(charged.inUseCount, 0);
  assert.equal(charged.usedCount, 1);
  assert.equal(charged.status, 'disabled');
  assert.equal(charged.lastError, '已发起扣款但订阅未完成');
});

test('startup repair restores cards disabled by the old uncharged plan-failure bug', () => {
  const state = {
    cards: [{
      id: 'card_1',
      status: 'disabled',
      inUseCount: 0,
      usedCount: 1,
      maxUses: 1,
      lastError: '卡片已绑定但订阅未完成：当前账号页面未找到目标订阅套餐',
      updatedAt: '2026-12-24T06:08:04.000Z'
    }],
    orders: [{
      id: 'ord_1',
      status: 'FAILED',
      cardId: 'card_1',
      cardDeclined: false,
      paymentAmount: null,
      errorMessage: '卡片已绑定但订阅未完成：当前账号页面未找到目标订阅套餐（可能已开通该套餐、不符合套餐年付条件或当前地区不支持）',
      finishedAt: '2026-12-24T06:08:03.000Z'
    }]
  };
  assert.equal(recoverUnchargedPlanFailureCards(state, '2026-12-24T06:20:00.000Z'), 1);
  assert.equal(state.cards[0].status, 'active');
  assert.equal(state.cards[0].usedCount, 0);
  assert.equal(state.cards[0].lastError, '');

  const manuallyChanged = structuredClone(state);
  manuallyChanged.cards[0].status = 'disabled';
  manuallyChanged.cards[0].usedCount = 1;
  manuallyChanged.cards[0].lastError = '卡片已绑定但订阅未完成：当前账号页面未找到目标订阅套餐';
  manuallyChanged.cards[0].updatedAt = '2026-12-24T06:10:00.000Z';
  assert.equal(recoverUnchargedPlanFailureCards(manuallyChanged), 0);
  assert.equal(manuallyChanged.cards[0].status, 'disabled');
});

function createPacingService(settings = {}, upstream = {}) {
  const db = {
    state: { orders: [] },
    getPlan(id) {
      return { id, enabled: true, serviceType: 'gemini' };
    },
    getCountry(code) {
      return { code, name: 'Japan', enabled: true, proxy: '' };
    },
    getRawSettings() {
      return { maxEmailFailures: 5, ...settings };
    },
    checkMemberQuota() {
      return { ok: true };
    },
    getAdminProfile() {
      return { username: 'admin' };
    }
  };
  const fakeUpstream = {
    async createSessionSlot() {
      return {
        ok: true,
        sessionId: 'up-1',
        sessionToken: 'token-1',
        expiresAt: Math.floor(Date.now() / 1000) + 1800
      };
    },
    async getSessionStatus() {
      return { ok: true, data: { hasSession: true } };
    },
    ...upstream
  };
  const service = new RedeemService({ db, upstream: fakeUpstream, telegram: {} });
  return { db, service };
}

test('low-risk pacing settings default properly and clamp out-of-range admin input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-pacing-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const defaults = db.getSanitizedSettings();
    assert.equal(defaults.orderMaxConcurrent, 1);
    assert.equal(defaults.orderQueueGapMinSec, 8);
    assert.equal(defaults.orderQueueGapMaxSec, 20);
    assert.equal(defaults.accountFailureCooldownSec, 600);
    assert.equal(defaults.cardFailureCooldownSec, 600);

    const updated = db.updateSettings({
      orderMaxConcurrent: 99,
      orderQueueGapMinSec: 50,
      orderQueueGapMaxSec: 10,
      accountFailureCooldownSec: -30,
      cardFailureCooldownSec: 999999
    });
    assert.equal(updated.orderMaxConcurrent, 4);
    assert.equal(updated.orderQueueGapMinSec, 10);
    assert.equal(updated.orderQueueGapMaxSec, 10);
    assert.equal(updated.accountFailureCooldownSec, 0);
    assert.equal(updated.cardFailureCooldownSec, 86400);

    const raisedGap = db.updateSettings({ orderQueueGapMinSec: 45, orderQueueGapMaxSec: 15 });
    assert.equal(raisedGap.orderQueueGapMinSec, 15);
    assert.equal(raisedGap.orderQueueGapMaxSec, 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same-account failure cooldown blocks rapid retry until it expires', async () => {
  let createOrderCalls = 0;
  const { db, service } = createPacingService({
    orderMaxConcurrent: 1,
    orderQueueGapMinSec: 0,
    orderQueueGapMaxSec: 0,
    accountFailureCooldownSec: 600,
    cardFailureCooldownSec: 600
  }, {
    async createOrder() {
      createOrderCalls += 1;
      throw new Error('must not be called during cooldown');
    }
  });

  const created = await service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const slot = service.slots.get(created.slot.id);
  slot.hasSession = true;
  slot.email = 'alice@gmail.com';
  db.state.orders.push({
    id: 'ord_prev',
    status: 'FAILED',
    email: 'alice@gmail.com',
    errorCode: 'SUBSCRIPTION_FAILED',
    finishedAt: new Date(Date.now() - 60_000).toISOString()
  });

  const result = await service.submitRedemption({
    planId: 'p1',
    slotId: created.slot.id,
    owner: { id: 'u1', role: 'member', displayName: 'User' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ACCOUNT_COOLDOWN');
  assert.ok(result.retryAfterSec > 0 && result.retryAfterSec <= 600);
  assert.equal(createOrderCalls, 0);
  assert.equal(slot.submitting, false);

  assert.ok(service._accountCooldownRemaining('alice@gmail.com', 600) > 0);
  db.state.orders[0].finishedAt = new Date(Date.now() - 601_000).toISOString();
  assert.equal(service._accountCooldownRemaining('alice@gmail.com', 600), 0);
  assert.equal(service._accountCooldownRemaining('other@gmail.com', 600), 0);
  assert.equal(service._accountCooldownRemaining('alice@gmail.com', 0), 0);
});

test('order pacing gate enforces concurrency and FIFO release', async () => {
  const { service } = createPacingService();
  const single = {
    orderMaxConcurrent: 1,
    orderQueueGapMinSec: 0,
    orderQueueGapMaxSec: 0,
    accountFailureCooldownSec: 0,
    cardFailureCooldownSec: 0
  };

  const releaseFirst = await service._acquireOrderExecutionPermit(single);
  let secondGranted = false;
  const secondPromise = service._acquireOrderExecutionPermit(single).then((release) => {
    secondGranted = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondGranted, false);
  releaseFirst();
  const releaseSecond = await secondPromise;
  assert.equal(secondGranted, true);
  releaseSecond();

  const double = { ...single, orderMaxConcurrent: 2 };
  const releaseA = await service._acquireOrderExecutionPermit(double);
  const releaseB = await service._acquireOrderExecutionPermit(double);
  let thirdGranted = false;
  const thirdPromise = service._acquireOrderExecutionPermit(double).then((release) => {
    thirdGranted = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(thirdGranted, false);
  releaseA();
  const releaseC = await thirdPromise;
  assert.equal(thirdGranted, true);
  releaseB();
  releaseC();
});

test('order pacing gate spaces consecutive dispatches by the configured gap', async () => {
  const { service } = createPacingService();
  const pacing = {
    orderMaxConcurrent: 1,
    orderQueueGapMinSec: 1,
    orderQueueGapMaxSec: 1,
    accountFailureCooldownSec: 0,
    cardFailureCooldownSec: 0
  };
  const startedAt = Date.now();
  const releaseFirst = await service._acquireOrderExecutionPermit(pacing);
  const firstDispatchAt = Date.now();
  assert.ok(firstDispatchAt - startedAt >= 900, `first dispatch should wait ~1s, got ${firstDispatchAt - startedAt}ms`);

  let secondDispatchAt = 0;
  const secondPromise = service._acquireOrderExecutionPermit(pacing).then((release) => {
    secondDispatchAt = Date.now();
    return release;
  });
  releaseFirst();
  const releaseSecond = await secondPromise;
  assert.ok(secondDispatchAt - firstDispatchAt >= 900, `second dispatch should wait ~1s after first, got ${secondDispatchAt - firstDispatchAt}ms`);
  releaseSecond();
});

test('cards in failure cooldown are skipped by card selection until cooldown expires', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-card-cooldown-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const added = db.addCard({ number: '4111111111111111', exp: '12/34', cvv: '123', country: 'US' });
    assert.ok(added.card, JSON.stringify(added));

    db.state.settings.cardFailureCooldownSec = 600;
    const card = db.state.cards[0];
    card.lastFailedAt = new Date().toISOString();

    const blocked = db.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(blocked.error, 'NO_AVAILABLE_CARD');
    assert.equal(blocked.coolingDown, 1);

    card.lastFailedAt = new Date(Date.now() - 601_000).toISOString();
    const acquired = db.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(acquired.cardId, card.id);
    assert.equal(acquired.last4, '1111');

    // 关闭卡片失败冷却后立即允许选择（即使刚失败过）
    db.finalizeCardUsage(acquired.cardId, { succeeded: false, errorNote: 'test-failure' });
    assert.ok(db.state.cards[0].lastFailedAt);
    const reenabled = db.updateCard(acquired.cardId, { status: 'active' });
    assert.ok(reenabled.card);
    assert.equal(db.state.cards[0].lastFailedAt, null);

    const added2 = db.addCard({ number: '4242424242424242', exp: '12/34', cvv: '123', country: 'US' });
    assert.ok(added2.card, JSON.stringify(added2));
    const card2 = db.state.cards[1];
    card2.lastFailedAt = new Date().toISOString();
    db.state.settings.cardFailureCooldownSec = 0;
    const acquired2 = db.acquireCardForOrder({ countryCode: 'US' });
    assert.ok(acquired2.cardId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
