import test from 'node:test';
import assert from 'node:assert/strict';
import { RedeemService, classifyUpstreamOrder } from '../src/services/redeem-service.js';
import { PortalDb } from '../src/store/db.js';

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

test('bound-card subscription failures keep the card consumed and explain the state', () => {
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
  assert.equal(classified.retryable, true);
  assert.match(classified.errorMessage, /^卡片已绑定但订阅未完成：/);

  const postBindFailed = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'SUBSCRIBE', result: { detail: '目标套餐不存在' } }
  });
  assert.equal(postBindFailed.cardBound, true);
  assert.match(postBindFailed.errorMessage, /^卡片已绑定但订阅未完成：/);

  const preBindFailed = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'LOGIN', error: '登录失败' }
  });
  assert.equal(preBindFailed.cardBound, false);
  assert.equal(preBindFailed.errorMessage, '登录失败');
});

test('finalizeCardUsage never returns an already-bound, single-use card to the pool', () => {
  const db = {
    state: {
      settings: { autoDeclineCardOnPaymentDeclined: true },
      cards: [{
        id: 'card_bound',
        status: 'active',
        inUseCount: 1,
        usedCount: 0,
        maxUses: 1,
        lastError: ''
      }]
    },
    save() {}
  };
  PortalDb.prototype.finalizeCardUsage.call(db, 'card_bound', {
    succeeded: false,
    consumed: true,
    declined: false,
    errorNote: '卡片已绑定但订阅未完成'
  });
  const card = db.state.cards[0];
  assert.equal(card.inUseCount, 0);
  assert.equal(card.usedCount, 1);
  assert.equal(card.status, 'disabled');
  assert.equal(card.lastError, '卡片已绑定但订阅未完成');
});
