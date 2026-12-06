// Offline tests for the paid-but-not-sent-to-a-vendor reminders (routes/late.js), the phone-alert
// helper and the vendor email detectors in routes/tracking.js. No network, no database.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const http = require('http');

process.env.SUPABASE_URL = 'http://fake';
process.env.SUPABASE_SERVICE_KEY = 'test-secret';
process.env.RESEND_API_KEY = 're_test';
process.env.STRIPE_SECRET_KEY = 'sk_test';
process.env.NOTIFY_EMAIL = 'owner@example.test';
process.env.NTFY_TOPIC = 'test-topic';
process.env.PUSHOVER_USER = 'u';
process.env.PUSHOVER_TOKEN = 't';

// ---- fakes -------------------------------------------------------------------------------
const db = { orders: [], vendor_orders: [] };
function fakeSupabase() {
  return { from(table) {
    let op = 'select', payload = null; const tests = [];
    const run = () => {
      const hit = (db[table] || []).filter(r => tests.every(f => f(r)));
      if (op === 'update') hit.forEach(r => Object.assign(r, payload));
      return hit;
    };
    const q = {
      select() { return q; },
      update(p) { op = 'update'; payload = p; return q; },
      eq(k, v) { tests.push(r => String(r[k]) === String(v)); return q; },
      in(k, list) { tests.push(r => list.includes(r[k])); return q; },
      not(k) { tests.push(r => r[k] != null); return q; },
      gte(k, v) { tests.push(r => r[k] >= v); return q; },
      maybeSingle() { const hit = run(); return Promise.resolve({ data: hit[0] || null, error: null }); },
      then(res, rej) { return Promise.resolve({ data: run(), error: null }).then(res, rej); },
    };
    return q;
  } };
}
const emails = [];
class FakeResend { constructor() { this.emails = { send: async m => { emails.push(m); return { error: null }; } }; } }
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@supabase/supabase-js') return { createClient: fakeSupabase };
  if (request === 'resend') return { Resend: FakeResend };
  if (request === 'stripe') return () => ({ webhooks: {} });
  return realLoad.call(this, request, ...rest);
};
const pushes = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (/ntfy\.sh|pushover\.net/.test(String(url))) {
    pushes.push({ url: String(url), opts });
    return { ok: true, status: 200, json: async () => ({ status: 1 }) };
  }
  return realFetch(url, opts);
};

const late = require('../routes/late');
const { placeBy, teeShipBy, tshirtOnly, pairVendorOrders, classify, slotFor, buildMessage, buildEmail, signDone, verifyDone, runLatePass, sentSlots } = late._test;
const { parseVendorActionNeeded, parseB2SignShipped, parseB2SignOrderPlaced, parseSigns365Receipt, receiptMatchesOrder } = require('../routes/tracking')._test;
const restore = require('../lib/restore');

const key = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
let n = 0;
const order = (o = {}) => ({
  id: `11111111-2222-4333-8444-${String(++n).padStart(12, '0')}`, order_number: 1288, site: 'RushOrderBanners.com', status: 'paid',
  amount_cents: 75600, paid_at: '2026-12-02T14:47:44Z', customer_email: 'buyer@example.test',
  shipping_address: { name: 'Test Buyer', street: '100 Main Street', zip: '40000' },
  items: [{ name: 'Custom Vinyl Banner 13oz', details: '4x8 ft', totalPrice: 756 }], ...o,
});
const b2 = (vendor_order, received_at) => ({ vendor_order, recipient_name: null, recipient_street: null, recipient_zip: null, received_at });
const s365 = (vendor_order, received_at, name, street, zip) => ({ vendor_order, recipient_name: name, recipient_street: street, recipient_zip: zip, received_at });

// ---- the real vendor emails (Klinton's samples, 2026-12-06) ------------------------------
const SIGNS365_RECEIPT = 'ORDER DETAILS100000000001\nSample Sign Shop\n\nOrder #:100000000001\nDate:December 4, 2026\nTime:07:10 AM\nLine Totals    $9.00\nShipping    $10.00\nTotal Cost    $19.00\nSHIPPING DETAILS\nShipping Method:Next Day Priority\nShipping To:Jordan Sample\n123 N Elm St\nSpringfield,TX75001-0000\nUS\n\nOrder Date\nDecember 4, 2026    Est. Ship Date\nDecember 7, 2026';
const B2SIGN_PLACED = 'B2Sign.com\n\nKlinton\nThank you for your order!\nDear Shop Owner,\nHere is your order information:\nOrder Number :    A1234567\nView Order\nDate Ordered :    12/02/2026\nOrder Total :    $100.0\nBanners Products\nVisit B2Sign.com\n1(888)739-8501 | info@b2sign.com';
const B2SIGN_PROOF = 'Dear Shop Owner,\nPlease find the following requested email proof for job\nA1234567-02/(sample-2)\nApproval of this proof is required before production will begin.\n\nDownload\nView Proof\nPlease review the proofs carefully. Our turnaround times are calculated from the time you approve.\nPlease note that proofs are not the actual print file, and are intended for preview purposes only.\nThank you,\nCustomer Service\nB2Sign, Inc.';

test('the Signs365 order email is read: order number, name, street, zip', () => {
  const r = parseSigns365Receipt(SIGNS365_RECEIPT);
  assert.equal(r.vendorOrder, '100000000001');
  assert.equal(r.recipientName, 'Jordan Sample');
  assert.equal(r.recipientStreet, '123 N Elm St');
  assert.equal(r.recipientZip, '75001');
});
test('the B2Sign order email is read as "order placed", and is not a proof or shipped notice', () => {
  assert.deepEqual(parseB2SignOrderPlaced(B2SIGN_PLACED), { vendorOrder: 'A1234567' });
  assert.equal(parseB2SignShipped(B2SIGN_PLACED), null);
  assert.equal(parseSigns365Receipt(B2SIGN_PLACED), null);
  assert.equal(parseB2SignOrderPlaced(B2SIGN_PROOF), null);
  assert.equal(parseB2SignOrderPlaced(SIGNS365_RECEIPT), null);
});
test('a Signs365 receipt matches its customer order by name, or by street + zip', () => {
  const o = order({ shipping_address: { name: 'Jordan Sample', street: '123 N Elm St', zip: '75001' } });
  assert.equal(receiptMatchesOrder(s365('1', 'x', 'Jordan Sample', '123 N Elm St', '75001'), o), true);
  assert.equal(receiptMatchesOrder(s365('1', 'x', 'Elm Street School', '123 N Elm Street', '75001'), o), true);
  assert.equal(receiptMatchesOrder(s365('1', 'x', 'Someone Else', '12 Oak Ave', '40502'), o), false);
  assert.equal(receiptMatchesOrder(b2('A1', 'x'), o), false);
});

// ---- when an order is due at the vendor --------------------------------------------------
test('standard order placed Wednesday morning is due at the vendor that day', () => {
  assert.equal(key(placeBy(order())), '2026-12-02');
});
test('order placed after 9 PM counts as the next day', () => {
  assert.equal(key(placeBy(order({ paid_at: '2026-12-02T03:30:00Z' }))), '2026-12-02'); // Tue 10:30 PM ET -> Wed
});
test('Friday and Saturday orders are due Sunday; a Friday rush order is due Friday', () => {
  assert.equal(key(placeBy(order({ paid_at: '2026-12-04T20:00:00Z' }))), '2026-12-06');
  assert.equal(key(placeBy(order({ paid_at: '2026-12-05T20:00:00Z' }))), '2026-12-06');
  assert.equal(key(placeBy(order({ paid_at: '2026-12-04T15:00:00Z', items: [{ name: 'Banner', details: 'SAME-DAY shipping', totalPrice: 50 }] }))), '2026-12-04');
});

// ---- pairing vendor emails with orders ---------------------------------------------------
test('an order with no vendor email is late the next morning; with one it is left alone', () => {
  const o = order();
  const fri = classify([o], [], new Date('2026-12-03T15:00:00Z'));
  assert.equal(fri.late.length, 1); assert.equal(fri.late[0].daysLate, 1);
  assert.equal(classify([o], [], new Date('2026-12-03T01:00:00Z')).due.length, 1);   // Wed evening: due tonight
  const placed = classify([o], [b2('A1234567', '2026-12-02T16:00:00Z')], new Date('2026-12-03T15:00:00Z'));
  assert.equal(placed.late.length + placed.due.length + placed.upcoming.length, 0);
});
test('a vendor email from before the order was paid does not count for it', () => {
  const o = order();
  assert.equal(classify([o], [b2('A1', '2026-12-01T16:00:00Z')], new Date('2026-12-03T15:00:00Z')).late.length, 1);
  assert.equal(classify([o], [s365('9', '2026-12-01T16:00:00Z', 'Test Buyer', '100 Main Street', '40000')], new Date('2026-12-03T15:00:00Z')).late.length, 1);
});
test('a Signs365 receipt clears the order it names, not a different one', () => {
  const a = order({ order_number: 1300, shipping_address: { name: 'Jordan Sample', street: '123 N Elm St', zip: '75001' } });
  const b = order({ order_number: 1301 });
  const g = classify([a, b], [s365('100000000001', '2026-12-02T15:10:00Z', 'Jordan Sample', '123 N Elm St', '75001')], new Date('2026-12-03T15:00:00Z'));
  assert.deepEqual(g.late.map(r => r.order.order_number), [1301]);
});
test('one B2Sign email clears one order: the newest one waiting, so the forgotten older one is still flagged', () => {
  const old = order({ order_number: 1288, paid_at: '2026-12-01T14:00:00Z' });
  const fresh = order({ order_number: 1295, paid_at: '2026-12-02T14:00:00Z', amount_cents: 9000 });
  const g = classify([old, fresh], [b2('A1234567', '2026-12-02T15:00:00Z')], new Date('2026-12-03T15:00:00Z'));
  assert.deepEqual(g.late.map(r => r.order.order_number), [1288]);
  const both = pairVendorOrders([old, fresh], [b2('A1', '2026-12-02T15:00:00Z'), b2('A2', '2026-12-02T15:05:00Z')]);
  assert.equal(both.size, 2);
});
test('reminders stop a week after the due date', () => {
  const g = classify([order()], [], new Date('2026-12-11T15:00:00Z'));
  assert.equal(g.late.length + g.due.length + g.upcoming.length, 0);
});

// ---- T-shirts ----------------------------------------------------------------------------
test('T-shirt-only orders need no vendor email and are late only after 5 business days', () => {
  const tee = order({ items: [{ name: 'Custom T-Shirts', details: '10 shirts', totalPrice: 120 }, { name: 'BACK side print file', details: 'Print file for Custom T-Shirts - no charge', totalPrice: 0 }] });
  assert.equal(tshirtOnly(tee), true);
  assert.equal(tshirtOnly(order()), false);
  assert.equal(key(teeShipBy(tee)), '2026-12-09');
  const g = classify([tee], [], new Date('2026-12-08T15:00:00Z'));
  assert.equal(g.late.length, 0); assert.equal(g.upcoming.length, 1);
  assert.equal(classify([tee], [], new Date('2026-12-10T15:00:00Z')).late.length, 1);
});

// ---- time slots --------------------------------------------------------------------------
test('slots: noon, 2 PM and 10 PM Eastern, nothing in between', () => {
  assert.equal(slotFor(new Date('2026-12-04T17:05:00Z')).slot, 'late');   // noon
  assert.equal(slotFor(new Date('2026-12-04T19:05:00Z')).slot, 'due');    // 2 PM
  assert.equal(slotFor(new Date('2026-12-05T03:05:00Z')).slot, 'night');  // 10 PM
  assert.equal(slotFor(new Date('2026-12-04T15:05:00Z')), null);          // 10 AM: nothing
  assert.equal(slotFor(new Date('2026-12-05T01:05:00Z')), null);          // 8 PM: nothing
});
test('no noon / 2 PM alarms on weekends or holidays, but the 10 PM list still goes out', () => {
  assert.equal(slotFor(new Date('2026-12-05T17:05:00Z')), null);          // Saturday noon
  assert.equal(slotFor(new Date('2026-12-25T17:05:00Z')), null);          // Christmas noon
  assert.equal(slotFor(new Date('2026-12-07T03:05:00Z')).slot, 'night');  // Sunday 10 PM
});

// ---- messages ----------------------------------------------------------------------------
test('noon alarm names the order, is an emergency, and is silent when nothing is late', () => {
  const m = buildMessage('late', classify([order()], [], new Date('2026-12-03T15:00:00Z')));
  assert.equal(m.level, 'emergency');
  assert.match(m.title, /LATE: 1 paid order not sent to a vendor/);
  assert.match(m.text, /#1288 RushOrderBanners\.com \$756\.00 BIG ORDER - NOT sent to a vendor, 1 day overdue/);
  assert.equal(buildMessage('late', classify([order()], [], new Date('2026-12-02T15:00:00Z'))), null);
});
test('2 PM alarm: quiet for a normal order placed today, loud for a same-day order not sent yet', () => {
  const now = new Date('2026-12-02T20:00:00Z');
  assert.equal(buildMessage('due', classify([order()], [], now)), null);
  const rush = order({ items: [{ name: 'Banner', details: 'SAME-DAY shipping', totalPrice: 80 }] });
  const m = buildMessage('due', classify([rush], [], now));
  assert.match(m.title, /SAME-DAY: 1 rush order not sent to a vendor yet/);
});
test('10 PM list covers every waiting order and the email carries a mark-as-handled link', () => {
  const a = order(), b = order({ order_number: 1300, amount_cents: 4000, paid_at: '2026-12-02T18:00:00Z' });
  const m = buildMessage('night', classify([a, b], [], new Date('2026-12-03T01:00:00Z')));
  assert.match(m.title, /Print list: 2 paid orders not sent to a vendor/);
  const html = buildEmail(m);
  assert.ok(html.includes('/late/done?t=' + a.id));
  assert.match(html, /BIG ORDER/);
  assert.match(html, /Mark as handled/);
});
test('empty list sends nothing', () => {
  assert.equal(buildMessage('night', classify([], [], new Date())), null);
});

// ---- signed links ------------------------------------------------------------------------
test('mark-as-handled tokens verify, and cart-restore tokens are not accepted in their place', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  assert.equal(verifyDone(signDone(id)), id);
  assert.equal(verifyDone(restore.sign(id)), null);
  assert.equal(verifyDone(signDone(id).replace(/^1/, '2')), null);
  assert.equal(verifyDone('junk'), null);
});

// ---- worker ------------------------------------------------------------------------------
test('a pass alerts phone + email once per slot; skips handled, shipped, refunded and $0 orders', async () => {
  db.orders = [
    order(),
    order({ order_number: 1289, status: 'shipped' }),
    order({ order_number: 1290, status: 'refunded' }),
    order({ order_number: 1291, amount_cents: 0 }),
    order({ order_number: 1292, status: 'printing' }),
    order({ order_number: 1293, shipping_address: { name: 'Jordan Sample', street: '123 N Elm St', zip: '75001' } }),
  ];
  db.vendor_orders = [s365('100000000001', '2026-12-02T15:10:00Z', 'Jordan Sample', '123 N Elm St', '75001')];
  sentSlots.clear(); pushes.length = 0; emails.length = 0;
  const m = await runLatePass(new Date('2026-12-03T17:05:00Z'));
  assert.match(m.title, /LATE: 1 paid order not sent to a vendor/);
  assert.equal(pushes.length, 2);
  assert.equal(emails.length, 1);
  assert.equal(emails[0].to, 'owner@example.test');
  assert.ok(!/#1289|#1290|#1291|#1292|#1293/.test(emails[0].html));
  assert.equal(pushes.find(p => /pushover/.test(p.url)).opts.body.get('priority'), '2');
  assert.equal(await runLatePass(new Date('2026-12-03T17:25:00Z')), null);
  assert.equal(pushes.length, 2);
});
test('a quiet slot sends nothing', async () => {
  db.orders = [order({ status: 'shipped' })]; db.vendor_orders = [];
  sentSlots.clear(); pushes.length = 0; emails.length = 0;
  assert.equal(await runLatePass(new Date('2026-12-03T17:05:00Z')), null);
  assert.equal(pushes.length + emails.length, 0);
});

// ---- mark-as-handled page ----------------------------------------------------------------
test('the link shows a confirm page; only the button marks the order handled', async () => {
  db.orders = [order()];
  const app = require('express')();
  app.use('/late', late);
  const server = await new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = signDone(db.orders[0].id);
    const get = await realFetch(`${base}/late/done?t=${encodeURIComponent(t)}`);
    assert.equal(get.status, 200);
    assert.match(await get.text(), /Mark order #1288 as handled\?/);
    assert.equal(db.orders[0].status, 'paid');
    assert.equal((await realFetch(`${base}/late/done?t=bad`)).status, 400);
    const post = await realFetch(`${base}/late/done`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 't=' + encodeURIComponent(t) });
    assert.match(await post.text(), /marked as handled/);
    assert.equal(db.orders[0].status, 'printing');
    const bad = await realFetch(`${base}/late/done`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 't=nope' });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

// ---- vendor "needs you" emails -----------------------------------------------------------
test('the B2Sign proof email is flagged; order, shipped and non-vendor mail are not', () => {
  const real = parseVendorActionNeeded(B2SIGN_PROOF, {});
  assert.equal(real.vendor, 'B2Sign');
  assert.equal(real.proof, true);
  assert.equal(real.vendorOrder, 'A1234567-02/(sample-2)');
  const shipped = 'B2Sign: Your Order A9253351 has been shipped\nTracking#: 879447975431\nYour order will be sent to:\nTest Buyer\n1 Main St\nSilverton, OR 97381\nShipped today. Thanks for approving your proof.';
  assert.ok(parseB2SignShipped(shipped));
  assert.equal(parseVendorActionNeeded(shipped, { from: { email: 'info@b2sign.com' }, subject: 'Your Order A9253351 has been shipped' }), null);
  assert.equal(parseVendorActionNeeded(B2SIGN_PLACED, { from: { email: 'info@b2sign.com' }, subject: 'Thank you for your order' }), null);
  assert.equal(parseVendorActionNeeded('Please approve this invoice', { from: { email: 'someone@example.test' }, subject: 'Invoice' }), null);
  assert.equal(parseVendorActionNeeded('Your order is in production. Proofs are for preview only.', { from: { email: 'info@b2sign.com' }, subject: 'Order update' }), null);
});
