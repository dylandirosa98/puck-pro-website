const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test, beforeEach, afterEach } = require('node:test');

const { PACKAGES, HYPE_PRICE, STORAGE_PRICE, SOURCE } = require('../api/_booking');
const checkout = require('../api/checkout');
const bookingPaid = require('../api/booking-paid');

const root = path.resolve(__dirname, '..');
const player = {
  name: 'Pat Parent', phone: '555-0100', email: 'pat@example.com', player_name: 'Sam <b>', jersey_number: '9',
  team: 'Test Team', age_group: '14U', position: 'Forward',
};
const team = { name: 'Casey Coach', phone: '555-0100', email: 'casey@example.com', team_name: 'Test Team', age_group: '12U' };

let calls;
let respond;
const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
beforeEach(() => {
  calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    const [status, data] = respond(url);
    return { ok: status < 400, status, json: async () => data };
  };
  Object.assign(process.env, { STRIPE_SECRET_KEY: 'rk_live_x', VERCEL_ENV: 'production', RESEND_API_KEY: 're_x', RESEND_FROM_EMAIL: 'PuckPro <a@b.co>' });
  delete process.env.PAID_BOOKING_EMAIL;
});
afterEach(() => { globalThis.fetch = realFetch; process.env = { ...realEnv }; });

async function call(handler, req) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(s) { this.code = s; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { host: 'www.puckpromedia.com' }, query: {}, ...req }, res);
  return res;
}
const book = (body) => call(checkout, { method: 'POST', body });

for (const kind of ['player', 'team']) {
  test(`${kind} page shows the prices we charge`, () => {
    const html = fs.readFileSync(path.join(root, `book/${kind}/checkout/index.html`), 'utf8');
    const shown = JSON.parse(html.match(/var PKGS = (\{.*\});/)[1]);
    const pick = (list) => Object.fromEntries(Object.entries(list).map(([id, p]) => [id, { name: p.name, price: p.price, games: p.games }]));
    assert.deepEqual(pick(shown), pick(PACKAGES[kind]));
    assert.match(html, new RegExp(`HYPE_PRICE = ${HYPE_PRICE}, STORAGE_PRICE = ${STORAGE_PRICE};`));
    assert.match(html, /CHECKOUT_ENDPOINT = '\/api\/checkout'/);
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
    new vm.Script(script);
  });
}

test('package, hype videos and storage become one checkout priced by the server', async () => {
  respond = () => [200, { url: 'https://checkout.stripe.com/x' }];
  const res = await book({ kind: 'player', pkg: 'prospect', hypeQty: 2, storage: true, price: 1, customer: { ...player, due_today: '$1' } });
  assert.deepEqual([res.code, res.body], [200, { url: 'https://checkout.stripe.com/x' }]);
  const p = Object.fromEntries(calls[0].body);
  assert.equal(p.mode, 'subscription');
  assert.equal(p['line_items[0][price_data][unit_amount]'], '199500');
  assert.equal(p['line_items[1][price_data][unit_amount]'], '20000');
  assert.equal(p['line_items[1][quantity]'], '2');
  assert.equal(p['line_items[2][price_data][unit_amount]'], '1900');
  assert.equal(p['line_items[2][price_data][recurring][interval]'], 'month');
  assert.equal(p['subscription_data[trial_period_days]'], '30');
  assert.equal(p['metadata[source]'], SOURCE);
  assert.equal(p.success_url, 'https://www.puckpromedia.com/book/player/checkout/?pkg=prospect&session_id={CHECKOUT_SESSION_ID}');
});

test('without storage it is a single payment with nothing monthly', async () => {
  respond = () => [200, { url: 'u' }];
  await book({ kind: 'team', pkg: 'game', hypeQty: 0, storage: false, customer: team });
  const p = Object.fromEntries(calls[0].body);
  assert.equal(p.mode, 'payment');
  assert.equal(p['line_items[0][price_data][unit_amount]'], '82500');
  assert.ok(!Object.keys(p).some((k) => /recurring|subscription|line_items\[1\]/.test(k)));
});

test('bad bookings never reach Stripe', async () => {
  const ok = { kind: 'player', pkg: 'kickstart', hypeQty: 0, storage: false, customer: player };
  const bad = [
    { ...ok, pkg: 'free' }, { ...ok, pkg: 'constructor' }, { ...ok, kind: '__proto__' }, { ...ok, hypeQty: 3 },
    { ...ok, hypeQty: -1 }, { ...ok, hypeQty: 0.5 }, { ...ok, customer: { ...player, email: 'nope' } },
    { ...ok, customer: { ...player, name: ' ' } }, { kind: 'team', pkg: 'game', hypeQty: 1, customer: team }, null,
  ];
  for (const body of bad) assert.equal((await book(body)).code, 400, JSON.stringify(body));
  assert.equal((await call(checkout, { method: 'POST', body: '{' })).code, 400);
  assert.equal((await call(checkout, { method: 'GET' })).code, 405);
  assert.equal(calls.length, 0);
});

test('a test key cannot take bookings on the public site', async () => {
  process.env.STRIPE_SECRET_KEY = 'rk_test_x';
  const body = { kind: 'team', pkg: 'game', hypeQty: 0, storage: false, customer: team };
  assert.equal((await book(body)).code, 503);
  assert.equal(calls.length, 0);
});

const ID = 'cs_live_abcdefghijklmnop';
const session = (extra) => ({
  id: ID, livemode: true, status: 'complete', payment_status: 'paid', amount_total: 239500, created: Math.floor(Date.now() / 1000),
  metadata: { source: SOURCE, kind: 'player', package: 'Prospect Package', hype_videos: '2', file_storage: 'yes', ...player }, ...extra,
});
const serve = (s, resend = 200) => (url) => (url.includes('stripe') ? [200, s] : [resend, {}]);
const emails = () => calls.filter((c) => c.url.includes('resend'));
const land = () => call(bookingPaid, { method: 'GET', query: { session_id: ID } });
const webhook = (type = 'checkout.session.completed', object = { id: ID, metadata: { source: SOURCE } }) => call(bookingPaid, { method: 'POST', body: { type, data: { object } } });

test('a paid booking emails Jack and the customer, once each', async () => {
  respond = serve(session());
  const res = await land();
  assert.deepEqual(res.body, { paid: true, emailed: true, processing: false, total: 239500 });
  await webhook();
  const [staff, customer] = emails().map((c) => JSON.parse(c.body));
  assert.equal(staff.to, 'jack@puckpromedia.com');
  assert.equal(staff.subject, 'Paid booking: Prospect Package for Sam <b> ($2,395)');
  assert.equal(customer.to, 'pat@example.com');
  assert.match(customer.html, /Sam &#60;b&#62;/);
  assert.match(customer.html, /then \$19\/month/);
  // Page and webhook send with the same two keys, so Resend drops the repeats.
  const keys = emails().map((c) => c.headers['Idempotency-Key']);
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 2);
});

test('no email for unpaid, unrelated or old checkouts', async () => {
  respond = serve(session({ status: 'open', payment_status: 'unpaid' }));
  assert.equal((await land()).body.paid, false);
  respond = serve(session({ metadata: {} }));
  assert.equal((await land()).code, 404);
  respond = serve(session({ created: Math.floor(Date.now() / 1000) - 48 * 3600 }));
  assert.equal((await land()).body.paid, true);
  assert.equal((await webhook('invoice.paid')).body.ignored, true);
  assert.equal((await webhook(undefined, { id: ID, metadata: {} })).body.ignored, true);
  assert.equal((await call(bookingPaid, { method: 'GET', query: { session_id: '../customers' } })).code, 400);
  assert.equal(emails().length, 0);
});

test('a failed email makes Stripe retry, but the customer still sees they paid', async () => {
  respond = serve(session(), 500);
  assert.equal((await webhook()).code, 500);
  const { paid, emailed } = (await land()).body;
  assert.deepEqual({ paid, emailed }, { paid: true, emailed: false });
  respond = serve(session(), 409);
  assert.equal((await webhook()).code, 200);
});
