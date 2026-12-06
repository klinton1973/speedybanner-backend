// Paid-but-not-sent-to-the-vendor safety net (2026-12-06).
//
// A $756 order sat for two days and was cancelled, and nothing said so until the customer
// complained. An order used to produce exactly one alert, when it was paid. This worker keeps
// reminding until the order has visibly been sent to a print vendor.
//
// What counts as "sent to a vendor": the vendor's own order email, which arrives the moment an
// order is placed there and is already forwarded to routes/tracking.js:
//   - Signs365 "ORDER DETAILS" receipt: carries the ship-to, matched by name or street + zip.
//   - B2Sign "Thank you for your order!": carries no ship-to, so it is paired by time with the
//     most recently paid order that has no vendor order yet. With two orders waiting the pairing
//     can pick the other one, but the COUNT of orders still waiting is always right.
// Tracking emails are NOT used for this: they can arrive long after an order is in production
// (Klinton, 2026-12-06), so "no tracking yet" would be a false alarm.
//
//   12 PM ET (business days)  orders that should have gone to a vendor yesterday or earlier
//    2 PM ET (business days)  the same, plus same-day (rush) orders from today not sent yet
//   10 PM ET (every day)      every paid order not sent to a vendor (he has until midnight)
//
// T-shirts have no vendor email and can take 3 to 5 days, so a T-shirt-only order is only
// called late when it has no tracking after 5 business days.
//
// Each message goes to the phone (ntfy + Pushover) and to NOTIFY_EMAIL. The email has a signed
// "Mark as handled" link per order (sets status 'printing', which ends the reminders). Nothing
// here emails a customer.

const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');
const { pushAlert } = require('../lib/push');
const { orderRef, deliverySchedule, _dates } = require('./webhook');
const { shippingFlags, etDate, isBusinessDay, escapeHtml } = _dates;
const { receiptMatchesOrder } = require('./tracking');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);

const CHECK_EVERY_MS = 10 * 60 * 1000;
const LOOK_BACK_DAYS = 21;       // ignore anything paid longer ago than this
const STOP_AFTER_DAYS = 7;       // stop reminding this many days after the due date
const BIG_ORDER_CENTS = Number(process.env.BIG_ORDER_CENTS || 30000);
// Klinton's times (2026-12-06): customers' cutoff is 9 PM but he has until midnight to place the
// vendor order, so the nightly list goes out at 10 PM.
const SLOTS = { 12: 'late', 14: 'due', 22: 'night' };
const TSHIRT = /t-?\s?shirt|\btees?\b/i;
const TSHIRT_DAYS = 5;
const BASE_URL = (process.env.PUBLIC_BACKEND_URL || 'https://speedybanner-backend-production.up.railway.app').replace(/\/+$/, '');

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const paidAt = o => new Date(o.paid_at || o.created_at);

// True when every priced line is a T-shirt (the no-charge "BACK side print file" line is ignored).
function tshirtOnly(order) {
  const priced = (order.items || []).filter(i => Number(i.totalPrice || i.price || 0) > 0);
  const list = priced.length ? priced : (order.items || []);
  return list.length > 0 && list.every(i => TSHIRT.test(String((i && i.name) || '')));
}

// The Eastern calendar day by which an order should have been sent to a vendor. Same-day (rush)
// orders placed before 1 PM on a business day: that day. Everything else: the day it was placed
// if before 9 PM, otherwise the next day; Friday and Saturday orders print Sunday night.
function placeBy(order) {
  const placed = etDate(paidAt(order).toISOString());
  const d = new Date(placed); d.setHours(0, 0, 0, 0);
  if (shippingFlags(order).rush && isBusinessDay(placed) && placed.getHours() < 13) return d;
  if (placed.getHours() >= 21) d.setDate(d.getDate() + 1);
  if (d.getDay() === 5) d.setDate(d.getDate() + 2);
  else if (d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d;
}

// T-shirt-only orders: the day they should have shipped by (5 business days).
function teeShipBy(order) {
  return deliverySchedule(paidAt(order).toISOString(), TSHIRT_DAYS).ship;
}

// Pairs vendor order emails with customer orders. Returns Map(order id -> vendor order number).
function pairVendorOrders(orders, vendorRows) {
  const placed = new Map();
  const rows = (vendorRows || []).filter(r => r && r.vendor_order && r.received_at);
  const list = (orders || []).filter(o => !tshirtOnly(o));
  const slack = 10 * 60 * 1000;
  // Signs365 receipts name the recipient.
  for (const o of list) {
    const hit = rows.find(r => r.recipient_name && new Date(r.received_at) >= paidAt(o) - slack && receiptMatchesOrder(r, o));
    if (hit) placed.set(o.id, hit.vendor_order);
  }
  // B2Sign confirmations do not: each one goes to the latest-paid order still waiting.
  const anonymous = rows.filter(r => !r.recipient_name).sort((a, b) => new Date(a.received_at) - new Date(b.received_at));
  for (const r of anonymous) {
    const at = new Date(r.received_at);
    const waiting = list
      .filter(o => !placed.has(o.id) && paidAt(o) <= at.getTime() + slack && at - paidAt(o) <= STOP_AFTER_DAYS * 86400000)
      .sort((a, b) => paidAt(b) - paidAt(a));
    if (waiting[0]) placed.set(waiting[0].id, r.vendor_order);
  }
  return placed;
}

// Sorts the paid orders that still need attention into late / due today / not due yet.
function classify(orders, vendorRows, now = new Date()) {
  const today = etDate(now.toISOString()); today.setHours(0, 0, 0, 0);
  const placed = pairVendorOrders(orders, vendorRows);
  const out = { late: [], due: [], upcoming: [] };
  for (const o of orders || []) {
    const tee = tshirtOnly(o);
    if (!tee && placed.has(o.id)) continue;            // already with a vendor
    const by = tee ? teeShipBy(o) : placeBy(o);
    const daysLate = Math.round((today - by) / 86400000);
    if (daysLate > STOP_AFTER_DAYS) continue;
    const row = { order: o, by, daysLate, kind: tee ? 'tee' : 'vendor', rush: shippingFlags(o).rush };
    if (daysLate > 0) out.late.push(row);
    else if (daysLate === 0) out.due.push(row);
    else out.upcoming.push(row);
  }
  const bySize = (a, b) => (b.order.amount_cents || 0) - (a.order.amount_cents || 0);
  out.late.sort((a, b) => b.daysLate - a.daysLate || bySize(a, b));
  out.due.sort(bySize);
  out.upcoming.sort((a, b) => a.by - b.by || bySize(a, b));
  return out;
}

// Which message (if any) belongs to this moment. The noon and 2 PM alarms only run on business days.
function slotFor(now = new Date()) {
  const et = etDate(now.toISOString());
  const slot = SLOTS[et.getHours()];
  if (!slot) return null;
  if (slot !== 'night' && !isBusinessDay(et)) return null;
  return { slot, key: `${dayKey(et)}:${slot}` };
}

// ---- "Mark as handled" links -------------------------------------------------------------
function secret() {
  return String(process.env.RESTORE_SECRET || process.env.SUPABASE_SERVICE_KEY || '');
}
function signDone(id) {
  const mac = crypto.createHmac('sha256', secret()).update('mark-handled:' + String(id)).digest('base64url').slice(0, 32);
  return `${id}.${mac}`;
}
function verifyDone(token) {
  const m = /^([0-9a-fA-F-]{1,40})[.]([A-Za-z0-9_-]{32})$/.exec(String(token || ''));
  if (!m || !secret()) return null;
  const a = Buffer.from(signDone(m[1])), b = Buffer.from(String(token));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return m[1];
}

// ---- Message text ------------------------------------------------------------------------
const money = o => `$${((o.amount_cents || 0) / 100).toFixed(2)}`;
const fmtDay = d => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const isBig = o => (o.amount_cents || 0) >= BIG_ORDER_CENTS;
function flagsText(o) {
  const f = shippingFlags(o);
  return (f.saturday ? ' SATURDAY' : '') + (f.rush ? ' SAME-DAY' : '') + (isBig(o) ? ' BIG ORDER' : '');
}
function statusText(r) {
  const days = `${r.daysLate} day${r.daysLate === 1 ? '' : 's'}`;
  if (r.kind === 'tee') return r.daysLate > 0 ? `T-shirts not shipped, ${days} past 5 business days` : `T-shirts, ship by ${fmtDay(r.by)}`;
  if (r.daysLate > 0) return `NOT sent to a vendor, ${days} overdue`;
  if (r.daysLate === 0) return 'not sent to a vendor yet';
  return `not sent to a vendor yet (prints ${fmtDay(r.by)})`;
}
const line = r => `${orderRef(r.order)} ${r.order.site || 'SpeedyBanner'} ${money(r.order)}${flagsText(r.order)} - ${statusText(r)}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function buildMessage(slot, groups) {
  const { late, due, upcoming } = groups;
  if (slot === 'late') {
    if (!late.length) return null;
    return {
      level: 'emergency',
      title: `LATE: ${plural(late.length, 'paid order')} not sent to a vendor`,
      text: late.map(line).join('\n'),
      sections: [['Overdue', late]],
    };
  }
  if (slot === 'due') {
    const rushToday = due.filter(r => r.rush && r.kind === 'vendor');
    if (!late.length && !rushToday.length) return null;
    return {
      level: 'emergency',
      title: late.length
        ? `LATE: ${plural(late.length, 'paid order')} not sent to a vendor`
        : `SAME-DAY: ${plural(rushToday.length, 'rush order')} not sent to a vendor yet`,
      text: [...late, ...rushToday].map(line).join('\n'),
      sections: [['Overdue', late], ['Same-day orders from today', rushToday]],
    };
  }
  const all = [...late, ...due, ...upcoming];
  if (!all.length) return null;
  return {
    level: late.length ? 'emergency' : 'high',
    title: `Print list: ${plural(all.length, 'paid order')} not sent to a vendor${late.length ? ` (${late.length} LATE)` : ''}`,
    text: all.map(line).join('\n'),
    sections: [['Overdue', late], ['Send to a vendor by midnight', due], ['Coming up', upcoming]],
  };
}

function buildEmail(msg) {
  const section = ([heading, rows]) => {
    if (!rows.length) return '';
    const trs = rows.map(r => {
      const o = r.order;
      const items = (o.items || []).map(i => escapeHtml(i.name || '')).filter(Boolean).join(', ');
      const paid = paidAt(o).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      return `
          <tr${isBig(o) ? ' style="background:#fef3c7"' : ''}>
            <td style="padding:8px;border:1px solid #e5e7eb;font-weight:800">${orderRef(o)}${isBig(o) ? '<div style="color:#92400e;font-size:11px">BIG ORDER</div>' : ''}</td>
            <td style="padding:8px;border:1px solid #e5e7eb">${escapeHtml(o.site || 'SpeedyBanner')}</td>
            <td style="padding:8px;border:1px solid #e5e7eb">${money(o)}</td>
            <td style="padding:8px;border:1px solid #e5e7eb">${escapeHtml((o.shipping_address || {}).name || o.customer_email || '')}<div style="color:#6b7280;font-size:12px">${items}${escapeHtml(flagsText(o))}</div></td>
            <td style="padding:8px;border:1px solid #e5e7eb">Paid ${paid} ET<div style="${r.daysLate > 0 ? 'color:#b91c1c;font-weight:800' : 'color:#374151'};font-size:13px">${escapeHtml(statusText(r))}</div></td>
            <td style="padding:8px;border:1px solid #e5e7eb"><a href="${BASE_URL}/late/done?t=${encodeURIComponent(signDone(o.id))}" style="color:#1a3fa8">Mark as handled</a></td>
          </tr>`;
    }).join('');
    return `
        <h3 style="margin:18px 0 8px;color:#1a1a2e">${heading}</h3>
        <table style="width:100%;border-collapse:collapse;font-size:14px">
          <tr style="background:#f8fafc">
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Order</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Site</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Total</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Customer / items</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Status</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left"></th>
          </tr>${trs}
        </table>`;
  };
  return `
    <div style="font-family:Arial,sans-serif;max-width:760px;margin:0 auto;color:#1a1a2e">
      <div style="background:#1a3fa8;padding:20px 28px;border-radius:8px 8px 0 0;text-align:center">
        <h1 style="color:#fbbf24;margin:0;font-size:20px">${escapeHtml(msg.title)}</h1>
      </div>
      <div style="background:#fff;padding:20px 28px;border:1px solid #e5e7eb;border-top:none">
        <p style="color:#374151;margin:0 0 6px">These orders are paid, and no Signs365 or B2Sign order email has come in for them.</p>
        ${msg.sections.map(section).join('')}
        <p style="color:#6b7280;font-size:13px;margin:18px 0 0">An order drops off this list when the vendor's order email arrives. B2Sign's email does not name the customer, so it is paired with the newest waiting order; if two are waiting, check both. Use "Mark as handled" for anything taken care of another way. Reminders stop after ${STOP_AFTER_DAYS} days.</p>
      </div>
    </div>`;
}

// ---- Worker ------------------------------------------------------------------------------
async function loadState(now = new Date()) {
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * 86400000).toISOString();
  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .eq('status', 'paid')
    .not('paid_at', 'is', null)
    .gte('paid_at', since);
  if (error) throw error;
  const { data: vendorRows, error: vError } = await supabase
    .from('vendor_orders')
    .select('*')
    .gte('received_at', since);
  if (vError) throw vError;
  // $0 rows (free test orders) are not something to chase.
  return { orders: (orders || []).filter(o => (o.amount_cents || 0) > 0), vendorRows: vendorRows || [] };
}

const sentSlots = new Set();
let passRunning = false;
async function runLatePass(now = new Date()) {
  if (passRunning) return null;
  const s = slotFor(now);
  if (!s || sentSlots.has(s.key)) return null;
  passRunning = true;
  try {
    const { orders, vendorRows } = await loadState(now);
    const msg = buildMessage(s.slot, classify(orders, vendorRows, now));
    sentSlots.add(s.key);
    if (!msg) return null;
    await pushAlert({ title: msg.title, message: msg.text, level: msg.level, tags: 'rotating_light,package' });
    const to = process.env.NOTIFY_EMAIL;
    if (to) {
      // The Resend SDK resolves (does not throw) on API-level failures - check `error`.
      const { error } = await resend.emails.send({
        from: 'SpeedyBanner Orders <orders@speedybanner.com>',
        to,
        subject: msg.title,
        html: buildEmail(msg),
      });
      if (error) console.error('[late] email failed:', error.message || error);
    }
    console.log(`[late] ${s.key}: ${msg.title}`);
    return msg;
  } catch (err) {
    console.error('[late] pass error:', (err && err.message) || err);
    return null;
  } finally {
    passRunning = false;
  }
}

function startLateOrderWorker() {
  if (/^(off|none|0)$/i.test(process.env.LATE_ORDER_ALERTS || '')) return;
  setTimeout(runLatePass, 3 * 60 * 1000);
  setInterval(runLatePass, CHECK_EVERY_MS);
}

// ---- "Mark as handled" page --------------------------------------------------------------
// The link opens a confirm page; only pressing the button changes anything, so a mail scanner
// that pre-opens links cannot clear an order by itself.
const page = body => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Order</title></head><body style="font-family:Arial,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;color:#1a1a2e">${body}</body></html>`;

router.get('/done', async (req, res) => {
  const id = verifyDone(req.query.t);
  if (!id) return res.status(400).send(page('<h2>This link is not valid.</h2>'));
  const { data: order } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
  if (!order) return res.status(404).send(page('<h2>Order not found.</h2>'));
  if (order.status !== 'paid') {
    return res.send(page(`<h2>Order ${orderRef(order)} is already marked "${escapeHtml(order.status)}".</h2><p>Nothing to do.</p>`));
  }
  res.send(page(`
    <h2>Mark order ${orderRef(order)} as handled?</h2>
    <p>${escapeHtml(order.site || 'SpeedyBanner')} &middot; $${((order.amount_cents || 0) / 100).toFixed(2)} &middot; ${escapeHtml((order.shipping_address || {}).name || order.customer_email || '')}</p>
    <p>This only stops the reminders for this order. It does not email the customer.</p>
    <form method="post" action="${BASE_URL}/late/done">
      <input type="hidden" name="t" value="${escapeHtml(String(req.query.t))}">
      <button type="submit" style="background:#15803d;color:#fff;border:0;border-radius:8px;padding:14px 22px;font-size:16px;font-weight:700">Yes, it is handled</button>
    </form>`));
});

router.post('/done', express.urlencoded({ extended: false }), async (req, res) => {
  const id = verifyDone(req.body && req.body.t);
  if (!id) return res.status(400).send(page('<h2>This link is not valid.</h2>'));
  const { data: order, error } = await supabase
    .from('orders')
    .update({ status: 'printing', updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'paid')
    .select()
    .maybeSingle();
  if (error) return res.status(500).send(page('<h2>Could not update the order. Try again.</h2>'));
  if (!order) return res.send(page('<h2>That order was already updated.</h2>'));
  console.log(`[late] order ${orderRef(order)} marked handled from the reminder email`);
  res.send(page(`<h2>Order ${orderRef(order)} marked as handled.</h2><p>No more reminders for it.</p>`));
});

module.exports = router;
module.exports.startLateOrderWorker = startLateOrderWorker;
module.exports._test = { placeBy, teeShipBy, tshirtOnly, pairVendorOrders, classify, slotFor, buildMessage, buildEmail, signDone, verifyDone, runLatePass, sentSlots };
