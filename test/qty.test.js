// Quantity shown on order emails. Fixtures are made up.
const test = require('node:test');
const assert = require('node:assert');
process.env.SUPABASE_URL = 'http://fake';
process.env.SUPABASE_SERVICE_KEY = 'test-secret';
process.env.RESEND_API_KEY = 're_test';
process.env.STRIPE_SECRET_KEY = 'sk_test';
process.env.NOTIFY_EMAIL = 'owner@example.test';
process.env.R2_PUBLIC_URL = 'https://files.example.test';
const { lineQty, buildAdminEmail, buildCustomerEmail } = require('../routes/webhook');

const banner = {
  name: '13oz Vinyl Banner',
  details: 'Custom 60"×48" · Grommets Every 2 Feet · Yes — Hem All Sides · ✅ Custom Design Approved · Qty: 2',
  qty: 1, totalPrice: 170,
};

test('reads the real count out of the specs and removes that line', () => {
  const r = lineQty(banner);
  assert.strictEqual(r.qty, 2);
  assert.ok(!/Qty/.test(r.details));
  assert.ok(/Hem All Sides/.test(r.details));
});

test('falls back to the cart quantity when the specs carry no count', () => {
  assert.strictEqual(lineQty({ details: '13oz · 3×6', qty: 1 }).qty, 1);
  assert.strictEqual(lineQty({ details: '13oz · 3×6', qty: 4 }).qty, 4);
  assert.strictEqual(lineQty({}).qty, 1);
});

test('T-shirts: count comes from the size summary, which stays in the specs', () => {
  const r = lineQty({ name: 'T-Shirt', details: 'white · Front only · 5 shirts: M×2, L×3 — $25 first + $15 ea additional', qty: 1 });
  assert.strictEqual(r.qty, 5);
  assert.ok(/5 shirts: M×2, L×3/.test(r.details));
});

test('a size like 2×4 or "Grommets Every 2 Feet" is never read as a quantity', () => {
  assert.strictEqual(lineQty({ details: '2×4 ft · Grommets Every 2 Feet · 18oz', qty: 1 }).qty, 1);
});

test('shop and customer emails show 2 in the Qty column and the per-banner price', () => {
  const order = {
    id: 'x', amount_cents: 17000, site: 'TwoHourBanner.com', customer_email: 'sample@example.com',
    shipping_address: { name: 'Jordan Sample', street: '123 N Elm St', city: 'Springfield', state: 'WA', zip: '98000' },
    items: [banner],
  };
  for (const html of [buildAdminEmail(order, {}), buildCustomerEmail(order)]) {
    assert.ok(/border-radius:6px">2<\/span>/.test(html));
    assert.ok(html.includes('2 × $85.00'));
    assert.ok(!html.includes('Qty: 2'));
  }
  assert.ok(buildAdminEmail(order, {}).includes('PRINT 2'));
});
