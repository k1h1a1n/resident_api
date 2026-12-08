#!/usr/bin/env node
/*
 * End-to-end smoke test against a running Nestora API (npm run dev or npm start), on a freshly
 * seeded database. It changes data (records a cheque, publishes a notice), so run
 * `npm run db:reset` afterwards to get the demo back to its starting state.
 *
 *   npm run smoke                                  # http://localhost:3000
 *   API_ORIGIN=http://192.168.1.20:3000 npm run smoke
 */
import { io } from 'socket.io-client';

const ORIGIN = (process.env.API_ORIGIN ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/+$/, '');
const BASE = `${ORIGIN}/api/v1`;
const OTP = process.env.OTP_DEV_CODE ?? '123456';

// Same numbers as src/shared/demo-data (PERSONA_PHONES and NESTORA_PHONES).
const PHONES = {
  owner: '+919876500001',
  tenant: '+919876500002',
  committee: '+919876500003',
  guard: '+919876500004',
  teen: '+919876500041',
  genz: '+919876500042',
  senior: '+919876500043',
  child: '+919876500044',
  accounts: '+919876500051',
  manager: '+919876500052',
  admin: '+919876500053',
  advisor: '+919876500054',
};
// Demo logins' flats and the testers' flats (TESTER_FLAT_LABELS in src/core/testers.ts) are left alone.
const PERSONA_FLATS = new Set(['A-101', 'B-203', 'A-304', 'A-103', 'A-202', 'A-203', 'A-301', 'A-302', 'A-401', 'A-402']);

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}\n      ${err instanceof Error ? err.message : err}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function call(method, path, { token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, type, data };
}

async function ok(method, path, opts) {
  const res = await call(method, path, opts);
  assert(res.status >= 200 && res.status < 300, `${method} ${path} → ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function login(phone) {
  await ok('POST', '/auth/otp/request', { body: { phone } });
  return ok('POST', '/auth/otp/verify', { body: { phone, otp: OTP } });
}

function waitFor(socket, eventName, match, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no "${eventName}" within ${timeoutMs} ms`)), timeoutMs);
    socket.on(eventName, (payload) => {
      if (!match || match(payload)) {
        clearTimeout(timer);
        resolve(payload);
      }
    });
  });
}

async function main() {
  console.log(`Nestora API smoke test → ${ORIGIN}\n`);

  try {
    const health = await fetch(`${BASE}/health`);
    assert(health.ok, `health → ${health.status}`);
  } catch (err) {
    console.log(`  ✗ API not reachable at ${ORIGIN} (${err instanceof Error ? err.message : err})`);
    console.log('    Start it first: npm run dev');
    process.exit(1);
  }
  passed++;
  console.log('  ✓ health');

  let owner;
  let committee;

  await check('owner signs in with the dev OTP and /auth/me answers', async () => {
    owner = await login(PHONES.owner);
    assert(owner.token && owner.refreshToken, 'session has no tokens');
    const me = await ok('GET', '/auth/me', { token: owner.token });
    assert(me.user?.id === owner.user.id, `me is ${JSON.stringify(me.user?.id)}`);
  });

  await check('refresh token rotates', async () => {
    const pair = await ok('POST', '/auth/refresh', { body: { refreshToken: owner.refreshToken } });
    assert(pair.token && pair.refreshToken && pair.refreshToken !== owner.refreshToken, 'refresh token did not rotate');
    owner = { ...owner, ...pair };
  });

  await check('ledger: 120 flats for the committee, 403 for an owner', async () => {
    committee = await login(PHONES.committee);
    const rows = await ok('GET', '/committee/ledger', { token: committee.token });
    assert(Array.isArray(rows) && rows.length === 120, `ledger has ${rows.length} rows`);
    const denied = await call('GET', '/committee/ledger', { token: owner.token });
    assert(denied.status === 403, `owner got ${denied.status}`);
  });

  let receiptPaymentId;
  await check('cheque for an overdue flat clears it; a repeat is refused', async () => {
    const rows = await ok('GET', '/committee/ledger', { token: committee.token });
    // Leave the demo accounts' own flats (A-101, B-203, A-304) owing, for the payment check and the phone demo.
    const owing = rows.find((r) => r.status === 'OVERDUE' && r.unpaidBills > 0 && !PERSONA_FLATS.has(r.flatLabel));
    assert(owing, 'no overdue flat in the seed');
    const payments = await ok('POST', '/payments/offline', { token: committee.token, body: { flatId: owing.flatId, method: 'CHEQUE', reference: 'CHQ 482913' } });
    assert(payments.length === owing.unpaidBills, `${payments.length} payments for ${owing.unpaidBills} bills`);
    const sum = payments.reduce((s, p) => s + p.amountPaise, 0);
    assert(sum === owing.outstandingPaise, `paid ${sum}, outstanding was ${owing.outstandingPaise}`);
    const after = (await ok('GET', '/committee/ledger', { token: committee.token })).find((r) => r.flatId === owing.flatId);
    assert(after.status === 'PAID' && after.outstandingPaise === 0, `flat is ${after.status} with ${after.outstandingPaise}`);
    const again = await call('POST', '/payments/offline', { token: committee.token, body: { flatId: owing.flatId, method: 'CASH' } });
    assert(again.status === 409, `repeat got ${again.status}`);
  });

  await check('owner pays a bill (dev gateway) once', async () => {
    const bills = await ok('GET', '/bills', { token: owner.token });
    const unpaid = bills.find((b) => b.status !== 'PAID');
    assert(unpaid, 'owner has no unpaid bill to pay (run npm run db:reset, then try again)');
    const order = await ok('POST', '/payments/orders', { token: owner.token, body: { billId: unpaid.id, method: 'UPI' } });
    assert(order.gateway === 'dev', `gateway is ${order.gateway}; clear the Razorpay keys in api/.env`);
    const payment = await ok('POST', `/payments/${order.paymentId}/dev-confirm`, { token: owner.token });
    assert(payment.receiptNo, 'no receipt number');
    const again = await call('POST', '/payments/orders', { token: owner.token, body: { billId: unpaid.id, method: 'UPI' } });
    assert(again.status === 409, `paying again got ${again.status}`);
    receiptPaymentId = payment.id;
  });

  await check('owner downloads the receipt PDF; another flat gets 404', async () => {
    assert(receiptPaymentId, 'skipped: the payment check above failed');
    const res = await call('GET', `/payments/${receiptPaymentId}/receipt.pdf`, { token: owner.token });
    assert(res.status === 200, `status ${res.status}`);
    assert(res.type.includes('application/pdf'), `content type ${res.type}`);
    assert(Buffer.from(res.data).subarray(0, 4).toString() === '%PDF', 'not a PDF');
    const other = await call('GET', `/payments/${receiptPaymentId}/receipt.pdf`, { token: committee.token });
    assert(other.status === 404, `committee (another flat) got ${other.status}`);
  });

  await check('billing rule and cycles load', async () => {
    const rule = await ok('GET', '/billing/rule', { token: committee.token });
    assert(rule && typeof rule.ratePerSqftPaise === 'number', 'no rule');
    const cycles = await ok('GET', '/billing/cycles', { token: committee.token });
    assert(cycles.length > 0 && cycles[0].billedCount > 0, 'no cycles');
  });

  await check('owner sees bills', async () => {
    const bills = await ok('GET', '/bills', { token: owner.token });
    assert(Array.isArray(bills) && bills.length > 0, 'no bills');
  });

  for (const [role, phone] of Object.entries(PHONES)) {
    if (role === 'owner' || role === 'committee') continue;
    await check(`${role} signs in`, async () => {
      const s = await login(phone);
      assert(s.user?.name, 'no user');
    });
  }

  await check('socket receives a live notice', async () => {
    const socket = io(ORIGIN, { path: '/socket.io', transports: ['websocket'], auth: { token: owner.token }, reconnection: false });
    try {
      await waitFor(socket, 'connect');
      const pushed = waitFor(socket, 'event', (e) => e?.type === 'notice.published');
      await ok('POST', '/dev/simulate/urgent-notice', { token: owner.token });
      await pushed;
    } finally {
      socket.close();
    }
  });

  await check('socket with a bad token gets auth_error', async () => {
    const socket = io(ORIGIN, { path: '/socket.io', transports: ['websocket'], auth: { token: 'not-a-token' }, reconnection: false });
    try {
      await waitFor(socket, 'auth_error');
    } finally {
      socket.close();
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
  console.log('Run `npm run db:reset` to put the demo data back.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
