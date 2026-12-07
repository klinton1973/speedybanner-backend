const express = require('express');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');
const { fetchFileFromR2 } = require('./upload');
const { replyToForSite } = require('../sites');

const router = express.Router();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);

// POST /webhook  (raw body set in server.js)
router.post('/', async (req, res) => {
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'payment_intent.succeeded') {
    const pi = event.data.object;
    const { orderId, customerEmail } = pi.metadata;
    await finalizePaidOrder(orderId, { customerEmail });
  }

  res.json({ received: true });
});

// Marks an order paid and sends the customer confirmation plus the internal print-order
// notification. Shared by the Stripe webhook and the Square charge/webhook routes so both
// processors produce identical emails. Returns the order, or null if it could not be marked paid
// (or, with onlyIfPending, was already paid).
async function finalizePaidOrder(orderId, { customerEmail, extraFields = {}, onlyIfPending = false } = {}) {
  // Mark order paid
  let order;
  try {
    let query = supabase
      .from('orders')
      .update({ status: 'paid', paid_at: new Date().toISOString(), ...extraFields })
      .eq('id', orderId);
    // Square can report the same payment twice (our own charge call and its webhook),
    // so that path only flips an order that is still pending — and sends emails once.
    if (onlyIfPending) query = query.eq('status', 'pending');
    const { data, error } = await query.select().maybeSingle();

    if (error) throw error;
    if (!data) return null;
    order = data;
  } catch (err) {
    console.error(`Order update failed for order #${orderId}:`, err);
    // Callers still return 200 so the processor does not retry — nothing else can proceed without the order row
    return null;
  }

  // Confirmation email to customer — isolated so a failure here can never block the internal
  // sale notification below (previously both lived in one try/catch and shared one failure point)
  try {
    const { error } = await resend.emails.send({
      from: `${order.site || 'SpeedyBanner'} <orders@speedybanner.com>`,
      reply_to: replyToForSite(order.site), // resend v3 expects snake_case; `replyTo` is silently ignored
      to: customerEmail || order.customer_email,
      subject: `${subjectPrefix(order)}Order Confirmed — ${order.site || 'SpeedyBanner'} ${orderRef(order)}`,
      html: buildCustomerEmail(order),
    });
    // The Resend SDK resolves (does not throw) on API-level failures like validation
    // errors — it reports them via this `error` field, so it must be checked explicitly.
    if (error) throw error;
  } catch (err) {
    console.error(`Customer confirmation email failed for order #${order.id}:`, err);
  }

  // Internal print/work order notification — isolated from the customer email above, and
  // falls back to sending without attachments if the attachment-laden send fails, so a bad
  // design file can never fully silence the sale notification
  const notifyTo = process.env.NOTIFY_EMAIL;
  if (notifyTo) {
    const attachments = await buildAttachmentsForOrder(order);
    const deliverBy = vendorDeliverBy(order);
    const adminSubject = `${subjectPrefix(order)}${deliverBy.length ? `📅 DELIVER BY ${fmtDay(deliverBy[0].deliver)} — ` : ''}🖨️ NEW ORDER ${orderRef(order)} — [${order.site || 'SpeedyBanner'}] — $${(order.amount_cents / 100).toFixed(2)} — ${order.customer_email}`;

    try {
      const { error } = await resend.emails.send({
        from: 'SpeedyBanner Orders <orders@speedybanner.com>',
        to: notifyTo,
        subject: adminSubject,
        html: buildAdminEmail(order, attachments.skipped),
        attachments,
      });
      if (error) throw error;
    } catch (err) {
      console.error(`Admin order notification failed for order #${order.id} (attachments: ${attachments.length}):`, err);
      if (attachments.length > 0) {
        try {
          const { error: fallbackError } = await resend.emails.send({
            from: 'SpeedyBanner Orders <orders@speedybanner.com>',
            to: notifyTo,
            subject: `${adminSubject} [attachments failed — see file links in email]`,
            html: buildAdminEmail(order, allFilesSkipped(order, attachments.skipped)),
          });
          if (fallbackError) throw fallbackError;
        } catch (fallbackErr) {
          console.error(`Admin order notification fallback (no attachments) also failed for order #${order.id}:`, fallbackErr);
        }
      }
    }
  }

  await sendOrderText(order);
  return order;
}

// Phone alert to Klinton for every paid order, whichever processor took the payment (Stripe's
// own app used to be the only text, and Square has no equivalent): ntfy push + Pushover push,
// each optional and independent, plus a carrier email-to-SMS gateway that is off by default. Never throws.
async function sendOrderText(order) {
  const f = shippingFlags(order);
  const flags = (f.saturday ? ' SATURDAY' : '') + (f.rush ? ' SAME-DAY' : '');
  const provider = order.payment_provider === 'square' ? 'Square' : 'Stripe';
  const amount = `$${((order.amount_cents || 0) / 100).toFixed(2)}`;
  const text = `NEW ORDER ${orderRef(order)} ${order.site || 'SpeedyBanner'} ${amount} ${provider}${flags} ${order.customer_email || ''}`.trim();

  // Push notification to Klinton's phone through ntfy: the ntfy app subscribes to the topic named
  // in NTFY_TOPIC (set on Railway, never in code — the topic name is the only secret). Unset = off.
  const topic = process.env.NTFY_TOPIC || '';
  if (topic && !/^(off|none|0)$/i.test(topic)) {
    try {
      const r = await fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
        method: 'POST',
        headers: {
          'Title': `New order ${orderRef(order)} - ${order.site || 'SpeedyBanner'} ${amount}`,
          'Priority': f.saturday || f.rush ? 'urgent' : 'high',
          'Tags': f.saturday || f.rush ? 'rotating_light,package' : 'package',
        },
        body: text,
      });
      if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
    } catch (err) {
      console.error(`Order push notification failed for order #${order.id}:`, (err && err.message) || err);
    }
  }

  // Second, independent channel: Pushover (ntfy's free relay silently dropped order #1185 on
  // 2026-10-28). Needs PUSHOVER_USER (user key) and PUSHOVER_TOKEN (app token), both set on
  // Railway only. Saturday / same-day orders go out as "emergency" priority, which re-alerts the
  // phone every 60s for up to 1h until Klinton acknowledges it; everything else is "high".
  const poUser = process.env.PUSHOVER_USER || '', poToken = process.env.PUSHOVER_TOKEN || '';
  if (poUser && poToken && !/^(off|none|0)$/i.test(poUser)) {
    try {
      const urgent = !!(f.saturday || f.rush);
      const form = new URLSearchParams({
        token: poToken, user: poUser,
        title: `New order ${orderRef(order)} - ${order.site || 'SpeedyBanner'} ${amount}`,
        message: text,
        priority: urgent ? '2' : '1',
        sound: 'cashregister',
      });
      if (urgent) { form.set('retry', '60'); form.set('expire', '3600'); }
      const r = await fetch('https://api.pushover.net/1/messages.json', { method: 'POST', body: form });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.status !== 1) throw new Error('Pushover HTTP ' + r.status + ' ' + JSON.stringify(body.errors || body));
    } catch (err) {
      console.error(`Order Pushover notification failed for order #${order.id}:`, (err && err.message) || err);
    }
  }

  // Carrier email-to-text gateway, off by default (T-Mobile silently dropped it on 2026-10-28).
  // Set NOTIFY_SMS to an address such as 8592306969@tmomail.net to try it again.
  const to = process.env.NOTIFY_SMS || '';
  if (!to || /^(off|none|0)$/i.test(to)) return;
  try {
    const { error } = await resend.emails.send({
      from: 'SpeedyBanner Orders <orders@speedybanner.com>',
      to,
      subject: 'New order',
      text,
    });
    if (error) throw error;
  } catch (err) {
    console.error(`Order text message failed for order #${order.id}:`, err);
  }
}

// Print files reach the inbox as "<buyer name> <type-and-size>.pdf", e.g.
// "Lamont Wayne Business-Card-3.5x2in.pdf", so a file can be matched to its order at a glance
// (Klinton's ask, 2026-10-31). The browser already names the file by product type and size; this
// only prepends the name from the checkout form, falling back to the email handle.
function buyerFileName(order, originalName) {
  const addr = order.shipping_address || {};
  let who = String(addr.name || '').trim();
  if (!who) who = String(order.customer_email || '').split('@')[0];
  who = who.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const base = String(originalName || 'file');
  if (!who || base.toLowerCase().startsWith(who.toLowerCase() + ' ')) return base;
  return `${who} ${base}`;
}

// Collects every distinct fileKey across the order's line items (plus the legacy
// top-level file_key, for orders placed before per-item fileKey was sent) and
// fetches each from R2 as a separate email attachment.
async function buildAttachmentsForOrder(order) {
  const keys = [];
  for (const item of order.items || []) {
    if (item.fileKey && !keys.includes(item.fileKey)) keys.push(item.fileKey);
  }
  if (order.file_key && !keys.includes(order.file_key)) keys.push(order.file_key);

  // Attachments travel base64-encoded (about 1.37x their raw size), and the receiving mailbox
  // enforces its own message limit (commonly 25MB) after Resend has already accepted the send.
  // Order #1220's 21MB PDF passed the old 25MB/35MB raw caps, became a ~29MB message and never
  // arrived. Keep the encoded total under ~18MB; bigger files stay as links in the email body.
  const MAX_ATTACH = 12 * 1024 * 1024; // raw bytes per file
  const MAX_TOTAL = 13 * 1024 * 1024; // raw bytes across all attachments
  const attachments = [];
  // Files left out of the email, keyed by fileKey: { bytes, reason }. buildAdminEmail prints
  // "file too large to attach, download here" beside each one so a missing attachment is never
  // mistaken for a missing print file (orders #1232 and #1233, 2026-11-11).
  const skipped = {};
  attachments.skipped = skipped;
  let totalBytes = 0;
  for (const key of keys) {
    try {
      const file = await fetchFileFromR2(key);
      if (file.buffer.length > MAX_ATTACH) {
        console.log(`File ${key} is ${file.buffer.length} bytes — too large to attach, link included in email`);
        skipped[key] = { bytes: file.buffer.length, reason: 'large' };
        continue;
      }
      if (totalBytes + file.buffer.length > MAX_TOTAL) {
        console.log(`File ${key} would push total attachments past ${MAX_TOTAL} bytes — skipping, link included in email`);
        skipped[key] = { bytes: file.buffer.length, reason: 'large' };
        continue;
      }
      attachments.push({ filename: buyerFileName(order, file.originalName), content: file.buffer });
      totalBytes += file.buffer.length;
    } catch (fileErr) {
      console.error(`Could not fetch file ${key} for attachment:`, fileErr.message);
      skipped[key] = { bytes: 0, reason: 'error' };
    }
  }
  return attachments;
}

// Used when the send with attachments failed and the email is re-sent without them:
// every file on the order is then download-only.
function allFilesSkipped(order, skipped) {
  const out = { ...(skipped || {}) };
  const keys = (order.items || []).map(i => i.fileKey).concat(order.file_key).filter(Boolean);
  for (const k of keys) if (!out[k]) out[k] = { bytes: 0, reason: 'error' };
  return out;
}

function fileSizeLabel(bytes) {
  return bytes > 0 ? ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)` : '';
}

// Red label shown in front of a file link that is not attached to the email.
function notAttachedLabel(info) {
  if (!info) return '';
  const why = info.reason === 'large' ? `FILE TOO LARGE TO ATTACH${fileSizeLabel(info.bytes)}` : 'FILE NOT ATTACHED';
  return `<span style="color:#b91c1c;font-weight:800">⚠ ${why} — DOWNLOAD HERE:</span> `;
}

// Banner at the top of the sale email when any print file is download-only.
function buildNotAttachedBanner(order, skipped) {
  const keys = Object.keys(skipped || {});
  if (!keys.length) return '';
  const base = process.env.R2_PUBLIC_URL;
  const rows = keys.map(k => {
    const idx = (order.items || []).findIndex(i => i.fileKey === k);
    const name = idx >= 0 ? `${idx + 1}. ${escapeHtml(order.items[idx].name || 'Item')}` : 'Design file';
    const big = skipped[k].reason === 'large';
    return `<div style="margin-top:6px"><strong>${name}</strong>${big ? fileSizeLabel(skipped[k].bytes) : ''}: <a href="${base}/${k}" style="color:#1a3fa8;font-weight:700">${big ? 'File too large to attach — download here' : 'File not attached — download here'}</a></div>`;
  }).join('');
  return `<div style="background:#fef2f2;border:3px solid #dc2626;border-radius:8px;padding:12px 18px;margin-bottom:20px">
        <div style="font-size:16px;font-weight:800;color:#991b1b">⚠ ${keys.length} PRINT FILE${keys.length > 1 ? 'S' : ''} NOT ATTACHED TO THIS EMAIL</div>
        <div style="color:#7f1d1d;font-size:13px">Nothing is missing. Download ${keys.length > 1 ? 'them' : 'it'} from the link${keys.length > 1 ? 's' : ''} below.</div>${rows}
      </div>`;
}

// The sequential order number shown on the internal sale notification. The
// database assigns it the moment an order is paid (see order_number_migration.sql),
// so only paid orders carry one and the highest number is the lifetime order count.
// Older orders placed before numbering existed fall back to a short id.
function orderRef(order) {
  return order.order_number ? `#${order.order_number}` : `#${String(order.id).slice(0, 8)}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// Shipping upgrades chosen on the product page travel inside each item's free-text
// details ("… · 📦 Saturday Delivery (+$35)"), or as a separate "Saturday Delivery Upgrade"
// line when picked at checkout. Buried at the end of a long specs string they were easy to
// miss, so they are pulled out here for the subject line and a banner at the top of the email.
function shippingFlags(order) {
  const items = order.items || [];
  const text = items.map(i => `${i.name || ''} ${i.details || ''}`).join(' | ');
  return {
    saturday: /saturday delivery/i.test(text),
    rush: /same-day|rush shipping/i.test(text),
  };
}

function subjectPrefix(order) {
  const f = shippingFlags(order);
  return (f.saturday ? '⚡ SATURDAY DELIVERY — ' : '') + (f.rush ? '🚨 SAME-DAY — ' : '');
}

function buildShippingBanner(order, forCustomer) {
  const f = shippingFlags(order);
  if (!f.saturday && !f.rush) return '';
  const lines = [];
  if (f.saturday) lines.push(`<div style="font-size:16px;font-weight:800;color:#92400e">⚡ SATURDAY DELIVERY${forCustomer ? '' : ' — $35 upgrade paid'}</div><div style="color:#78350f;font-size:13px">${forCustomer ? 'Your order is scheduled to arrive this Saturday.' : 'Customer paid for Saturday arrival. Ship so FedEx delivers Saturday.'}</div>`);
  if (f.rush) lines.push(`<div style="font-size:16px;font-weight:800;color:#991b1b">🚨 SAME-DAY / RUSH SHIPPING</div><div style="color:#7f1d1d;font-size:13px">${forCustomer ? 'Your order ships today.' : 'Customer paid the rush fee. Print and ship today.'}</div>`);
  return `<div style="background:#fef3c7;border:3px solid #f59e0b;border-radius:8px;padding:14px 18px;margin-bottom:20px">${lines.join('<div style="height:8px"></div>')}</div>`;
}

// Specs arrive as one " · "-separated string; one segment per line reads far better in
// the email and lets the shipping upgrades stand out instead of trailing a long file URL.
// Some products are sold in a single material, so the storefront never puts it in the item
// text and the print team could not tell what to print. Add it here so it shows on every email.
// Backdrop Vinyl Banners are 13oz (per the product page).
function itemLabel(i) {
  const name = i.name || '';
  const hasWeight = /\d+\s*oz|mesh/i.test(`${name} ${i.details || ''}`);
  if (!hasWeight && /backdrop/i.test(name)) return `${name} (13oz vinyl)`;
  // The custom-size banner has a 13oz/18oz material picker, but the designer and upload
  // buttons did not copy the choice into the order text until 2026-10-31 (order #1196).
  if (!hasWeight && /custom vinyl banner/i.test(name)) return `${name} <span style="color:#b91c1c;font-weight:800">(⚠ material not recorded — 13oz unless the customer says otherwise)</span>`;
  return name;
}

// ===== DELIVER-BY DATES FOR VENDOR-MADE ITEMS (2026-10-31) =====
// Tents, feather flags, table throws and the tension-fabric step & repeat kit are made by
// B2Sign, so they ship out two business days after the order instead of the next day. The
// storefront shows the customer the same dates; this puts them on Klinton's copy of the order
// (not the customer's confirmation) so the vendor order can be placed against a real deadline.
// Rules shared with the storefront timer: orders count from the day they are placed (ET) if
// before 9 PM, otherwise the next day; Friday/Saturday orders count as Sunday; ship-out and
// delivery dates skip weekends; delivery is the business day after ship-out (FedEx Overnight).
const VENDOR_LEAD_DAYS = [
  [/event tent/i, 2],
  [/feather flag/i, 2],
  [/table throw/i, 2],
  [/tension fabric/i, 2],
];
function leadDaysFor(item) {
  const name = String((item && item.name) || '');
  for (const [re, days] of VENDOR_LEAD_DAYS) if (re.test(name)) return days;
  return 1;
}
function etDate(iso) {
  const d = iso ? new Date(iso) : new Date();
  return new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
}
// Days with no vendor production / FedEx Overnight delivery. Keep in step with VENDOR_HOLIDAYS
// in the lexingtonsign storefront app.js.
const SHIP_HOLIDAYS = new Set(['2026-11-26', '2026-12-25', '2027-01-01', '2027-05-31', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']);
function isBusinessDay(x) {
  const key = `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  return x.getDay() !== 0 && x.getDay() !== 6 && !SHIP_HOLIDAYS.has(key);
}
function addBusinessDays(d, n) {
  const x = new Date(d);
  while (n > 0) { x.setDate(x.getDate() + 1); if (isBusinessDay(x)) n--; }
  return x;
}
function deliverySchedule(orderedAt, shipDays) {
  const now = etDate(orderedAt);
  let eff = new Date(now); eff.setHours(0, 0, 0, 0);
  if (now.getHours() >= 21) eff.setDate(eff.getDate() + 1);
  if (eff.getDay() === 5) eff.setDate(eff.getDate() + 2);
  else if (eff.getDay() === 6) eff.setDate(eff.getDate() + 1);
  const ship = addBusinessDays(eff, shipDays || 1);
  const deliver = addBusinessDays(ship, 1);
  return { ship, deliver };
}
function fmtDay(d) {
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
// One row per vendor-made line item; empty for orders that only contain in-house products.
function vendorDeliverBy(order) {
  const orderedAt = order.paid_at || order.created_at;
  return (order.items || [])
    .map(i => ({ item: i, days: leadDaysFor(i) }))
    .filter(x => x.days > 1)
    .map(x => ({ name: x.item.name, days: x.days, ...deliverySchedule(orderedAt, x.days) }));
}
function buildDeliverByBanner(order) {
  const rows = vendorDeliverBy(order);
  if (!rows.length) return '';
  const lines = rows.map(r => `<div style="margin-top:6px"><span style="font-size:16px;font-weight:800;color:#1e3a8a">📅 DELIVER BY ${fmtDay(r.deliver).toUpperCase()}</span> — ${escapeHtml(r.name)}<div style="color:#1e40af;font-size:13px">Vendor item (B2Sign): must ship out by ${fmtDay(r.ship)} for FedEx Overnight delivery ${fmtDay(r.deliver)}. Customer was shown these dates.</div></div>`);
  return `<div style="background:#dbeafe;border:3px solid #3b82f6;border-radius:8px;padding:12px 18px;margin-bottom:20px">${lines.join('')}</div>`;
}

// Customer copy: made-to-order (vendor) items ship two business days out, not the next day.
function buildCustomerVendorNote(order) {
  const rows = vendorDeliverBy(order);
  if (!rows.length) return '';
  const lines = rows.map(r => `<div style="margin-top:4px"><strong>${escapeHtml(r.name)}</strong> is made to order: ships by ${fmtDay(r.ship)}, estimated delivery <strong>${fmtDay(r.deliver)}</strong> (FedEx Overnight).</div>`);
  return `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:12px 16px;margin-bottom:24px;font-size:14px;color:#1e3a8a">📦 <strong>Delivery date</strong>${lines.join('')}</div>`;
}
// True when every priced line on the order is a vendor-made item.
function allVendorItems(order) {
  const priced = (order.items || []).filter(i => Number(i.totalPrice || i.price || 0) > 0);
  return priced.length > 0 && priced.every(i => leadDaysFor(i) > 1);
}

function formatDetails(details) {
  if (!details) return '';
  return String(details).split(' · ').map(seg => {
    const s = seg.trim();
    if (!s) return '';
    if (/saturday delivery|same-day|rush shipping/i.test(s)) {
      return `<div style="font-weight:800;color:#b45309">${s}</div>`;
    }
    return `<div>${s}</div>`;
  }).join('');
}

// The storefront sells a whole line as one cart row (qty 1) and writes the real count into the
// specs text as "Qty: 2", or for T-shirts "5 shirts: ...". The Qty column then said 1 for an
// order of two banners (#1289, 2026-12-02). Read the real count out of the specs, show it in
// the Qty column, and drop the "Qty: N" line so the number appears in exactly one place.
function lineQty(i) {
  const segs = String(i.details || '').split(' · ').map(s => s.trim()).filter(Boolean);
  const cartQty = Number.isFinite(Number(i.qty)) && Number(i.qty) > 0 ? Math.round(Number(i.qty)) : 1;
  let n = null;
  const rest = [];
  for (const s of segs) {
    const m = n === null && s.match(/^(?:qty|quantity)\s*:?\s*(\d{1,5})$/i);
    if (m) { n = parseInt(m[1], 10); continue; }
    rest.push(s);
  }
  if (n === null) {
    const shirts = segs.map(s => s.match(/^(\d{1,5}) shirts?\b/i)).find(Boolean);
    if (shirts) n = parseInt(shirts[1], 10);
  }
  const qty = n && n > 0 ? n * cartQty : cartQty;
  return { qty, details: rest.join(' · ') };
}

function qtyCell(i, forShop) {
  const { qty } = lineQty(i);
  const base = 'padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:center';
  if (qty > 1) {
    return `<td style="${base}"><span style="display:inline-block;background:#fde047;color:#111827;font-weight:800;font-size:${forShop ? 20 : 16}px;padding:2px 10px;border-radius:6px">${qty}</span>${forShop ? '<div style="font-size:11px;font-weight:700;color:#b45309;margin-top:3px">PRINT ' + qty + '</div>' : ''}</td>`;
  }
  return `<td style="${base};font-weight:700">${qty}</td>`;
}

function priceCell(i) {
  const { qty } = lineQty(i);
  const total = Number(i.totalPrice) || 0;
  const cents = Math.round(total * 100);
  // "each" only when the total splits evenly; T-shirts price the first shirt differently.
  const each = qty > 1 && cents > 0 && cents % qty === 0 && !/shirt/i.test(`${i.name || ''} ${i.details || ''}`)
    ? `<div style="font-weight:400;font-size:12px;color:#6b7280">${qty} × $${(cents / qty / 100).toFixed(2)}</div>` : '';
  return `<td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:700">$${total.toFixed(2)}${each}</td>`;
}

function buildNotesSection(order) {
  const notes = (order.shipping_address || {}).notes;
  if (!notes) return '';
  return `<div style="background:#fef9c3;border:1px solid #fde68a;border-radius:6px;padding:14px 18px;margin-bottom:20px">
    <strong>📝 Special Instructions:</strong><br><span style="white-space:pre-wrap">${escapeHtml(notes)}</span>
  </div>`;
}

function buildCustomerEmail(order) {
  const addr = order.shipping_address || {};
  const items = (order.items || [])
    .map(i => `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb">${itemLabel(i)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#475569">${formatDetails(lineQty(i).details)}</td>
      ${qtyCell(i, false)}
      ${priceCell(i)}
    </tr>`)
    .join('');
  const flags = shippingFlags(order);
  const vendorOnly = allVendorItems(order);

  return `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1a1a2e">
      <div style="background:#1a3fa8;padding:28px 32px;border-radius:8px 8px 0 0;text-align:center">
        <h1 style="color:#fbbf24;margin:0;font-size:26px;letter-spacing:1px">${order.site || 'SpeedyBanner.com'}</h1>
        <p style="color:rgba(255,255,255,.85);margin:6px 0 0;font-size:14px">Banners · Signs · Overnight Shipping</p>
      </div>
      <div style="background:#fff;padding:32px;border:1px solid #e5e7eb;border-top:none">
        <h2 style="color:#15803d;margin:0 0 8px">✅ Your order is confirmed!</h2>
        <p style="color:#374151;margin:0 0 24px">${vendorOnly ? 'Thanks for your order. Your item is made to order: it ships within 2 business days, then overnight via FedEx.' : "Thanks for your order. We'll start printing right away and ship overnight via FedEx."}</p>
        <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:12px 16px;margin:0 0 24px;font-size:13px;color:#78350f">
          <strong>Please inspect your order when it arrives.</strong> Any printing error or shipping damage must be reported within <strong>48 hours of delivery</strong> &mdash; just reply to this email with photos and we'll make it right.
        </div>

        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:14px 18px;margin-bottom:24px">
          <strong>Order ${orderRef(order)}</strong> &nbsp;·&nbsp; Paid $${(order.amount_cents / 100).toFixed(2)} &nbsp;·&nbsp; ${vendorOnly ? 'Ships in 2 business days' : (flags.rush ? 'Ships today' : 'Ships next business day')}${flags.saturday ? ' &nbsp;·&nbsp; Saturday delivery' : ''}
        </div>
        ${buildShippingBanner(order, true)}
        ${buildCustomerVendorNote(order)}

        <h3 style="color:#1a3fa8;margin:0 0 12px;font-size:15px;border-bottom:2px solid #e5e7eb;padding-bottom:6px">📦 What You Ordered</h3>
        <table style="width:100%;border-collapse:collapse;margin-bottom:24px;font-size:14px">
          <thead>
            <tr style="background:#f8fafc">
              <th style="padding:8px 12px;text-align:left;color:#6b7280;font-weight:600">Item</th>
              <th style="padding:8px 12px;text-align:left;color:#6b7280;font-weight:600">Details</th>
              <th style="padding:8px 12px;text-align:center;color:#6b7280;font-weight:600">Qty</th>
              <th style="padding:8px 12px;text-align:right;color:#6b7280;font-weight:600">Price</th>
            </tr>
          </thead>
          <tbody>${items}</tbody>
          <tfoot>
            <tr>
              <td colspan="3" style="padding:10px 12px;font-weight:700;font-size:15px">Total Paid</td>
              <td style="padding:10px 12px;font-weight:700;font-size:15px;text-align:right;color:#1a3fa8">$${(order.amount_cents / 100).toFixed(2)}</td>
            </tr>
          </tfoot>
        </table>

        <h3 style="color:#1a3fa8;margin:0 0 12px;font-size:15px;border-bottom:2px solid #e5e7eb;padding-bottom:6px">🚚 Shipping Address</h3>
        <p style="margin:0 0 24px;line-height:1.7">
          ${addr.name || ''}<br>
          ${addr.street || ''}<br>
          ${addr.city || ''}, ${addr.state || ''} ${addr.zip || ''}
        </p>

        <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:6px;padding:14px 18px;margin-bottom:24px;font-size:13px">
          <strong>🎨 Need to upload your design file?</strong><br>
          Visit <a href="https://${(order.site || 'SpeedyBanner.com').toLowerCase()}" style="color:#1a3fa8">${order.site || 'speedybanner.com'}</a> and use the Upload File button, or simply reply to this email and attach your file.
        </div>

        <p style="color:#6b7280;font-size:13px;margin:0">Questions? Call <a href="tel:+13474226637" style="color:#1a3fa8">(347) 422-6637</a> or reply to this email.</p>
      </div>
      <div style="background:#f8fafc;padding:16px 32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;text-align:center;font-size:12px;color:#9ca3af">
        © SpeedyBanner.com · Free Overnight Shipping on Every Order
      </div>
    </div>
  `;
}

// Shows a design-file link per line item when items carry their own fileKey,
// falling back to the legacy single order.file_key for older orders.
function buildFileSection(order, skipped) {
  skipped = skipped || {};
  const items = order.items || [];
  const perItem = items.filter(i => i.fileKey);

  if (perItem.length > 0) {
    const rows = items.map((i, idx) => i.fileKey
      ? `<div style="margin-bottom:6px"><strong>${idx + 1}. ${i.name}:</strong> ${notAttachedLabel(skipped[i.fileKey])}<a href="${process.env.R2_PUBLIC_URL}/${i.fileKey}" style="color:#1a3fa8;word-break:break-all">${process.env.R2_PUBLIC_URL}/${i.fileKey}</a></div>`
      : `<div style="margin-bottom:6px;color:#dc2626"><strong>${idx + 1}. ${i.name}:</strong> ⚠️ No design file uploaded</div>`
    ).join('');
    return `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:14px 18px;margin-bottom:20px">
        <strong>📎 Design Files:</strong><br>${rows}
      </div>`;
  }

  return order.file_key
    ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:14px 18px;margin-bottom:20px">
        <strong>📎 Design File:</strong><br>
        ${notAttachedLabel(skipped[order.file_key])}<a href="${process.env.R2_PUBLIC_URL}/${order.file_key}" style="color:#1a3fa8;word-break:break-all">${process.env.R2_PUBLIC_URL}/${order.file_key}</a>
      </div>`
    : `<div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:6px;padding:14px 18px;margin-bottom:20px">
        ⚠️ <strong>No design file uploaded.</strong> Contact customer before printing.
      </div>`;
}

function buildAdminEmail(order, skipped) {
  const addr = order.shipping_address || {};
  const items = (order.items || [])
    .map(i => `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:600">${itemLabel(i)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#475569">${formatDetails(lineQty(i).details)}</td>
      ${qtyCell(i, true)}
      ${priceCell(i)}
    </tr>`)
    .join('');

  const fileSection = buildFileSection(order, skipped);

  return `
    <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1a1a2e">
      <div style="background:#dc2020;padding:20px 28px;border-radius:8px 8px 0 0">
        <h1 style="color:#fff;margin:0;font-size:22px">🖨️ NEW PRINT ORDER</h1>
        <p style="color:rgba(255,255,255,.9);margin:4px 0 0;font-size:14px">Order ${orderRef(order)} · $${(order.amount_cents / 100).toFixed(2)} · PAID</p>
      </div>
      <div style="background:#fff;padding:28px;border:1px solid #e5e7eb;border-top:none">
        ${buildShippingBanner(order, false)}
        ${buildDeliverByBanner(order)}
        ${buildNotAttachedBanner(order, skipped)}

        <div style="margin-bottom:16px;padding:10px 14px;border-radius:6px;font-size:13px;${order.terms_accepted_at ? 'background:#f0fdf4;color:#15803d' : 'background:#fef2f2;color:#b91c1c'}">
          ${order.terms_accepted_at
            ? `✔ Customer approved artwork &amp; accepted Terms at checkout (${new Date(order.terms_accepted_at).toLocaleString('en-US', { timeZone: 'America/New_York' })} ET${order.terms_version ? `, terms ${order.terms_version}` : ''})`
            : '⚠ No checkout agreement recorded for this order'}
        </div>
        <div style="display:flex;gap:20px;margin-bottom:24px;flex-wrap:wrap">
          <div style="flex:1;min-width:200px;background:#fef3cd;border-radius:6px;padding:14px 18px">
            <div style="font-size:11px;color:#92400e;text-transform:uppercase;font-weight:700;margin-bottom:6px">Site</div>
            <div style="font-weight:700;font-size:15px;color:#92400e">${order.site || 'SpeedyBanner.com'}</div>
          </div>
          <div style="flex:1;min-width:200px;background:#f8fafc;border-radius:6px;padding:14px 18px">
            <div style="font-size:11px;color:#6b7280;text-transform:uppercase;font-weight:700;margin-bottom:6px">Customer</div>
            <div style="font-weight:700;font-size:15px">${addr.name || 'N/A'}</div>
            <div style="color:#1a3fa8"><a href="mailto:${order.customer_email}" style="color:#1a3fa8">${order.customer_email}</a></div>
            <div>${addr.phone ? `<a href="tel:${addr.phone}" style="color:#374151">${addr.phone}</a>` : 'No phone'}</div>
          </div>
          <div style="flex:1;min-width:200px;background:#f8fafc;border-radius:6px;padding:14px 18px">
            <div style="font-size:11px;color:#6b7280;text-transform:uppercase;font-weight:700;margin-bottom:6px">Ship To</div>
            <div style="line-height:1.7">
              ${addr.street || ''}<br>
              ${addr.city || ''}, ${addr.state || ''} ${addr.zip || ''}
            </div>
          </div>
        </div>

        <h3 style="margin:0 0 12px;font-size:15px;border-bottom:2px solid #e5e7eb;padding-bottom:6px;color:#1a3fa8">Items to Print</h3>
        <table style="width:100%;border-collapse:collapse;margin-bottom:24px;font-size:14px">
          <thead>
            <tr style="background:#f8fafc">
              <th style="padding:8px 12px;text-align:left;color:#6b7280;font-weight:600">Item</th>
              <th style="padding:8px 12px;text-align:left;color:#6b7280;font-weight:600">Details / Specs</th>
              <th style="padding:8px 12px;text-align:center;color:#6b7280;font-weight:600">Qty</th>
              <th style="padding:8px 12px;text-align:right;color:#6b7280;font-weight:600">Price</th>
            </tr>
          </thead>
          <tbody>${items}</tbody>
          <tfoot>
            <tr style="background:#1a3fa8">
              <td colspan="3" style="padding:10px 12px;font-weight:700;color:#fff">TOTAL CHARGED</td>
              <td style="padding:10px 12px;font-weight:700;color:#fbbf24;text-align:right;font-size:16px">$${(order.amount_cents / 100).toFixed(2)}</td>
            </tr>
          </tfoot>
        </table>

        ${fileSection}

        ${buildNotesSection(order)}

        <p style="font-size:12px;color:#9ca3af;margin:0">${order.payment_provider === 'square' ? `Square Payment: ${order.square_payment_id}` : `Stripe Payment Intent: ${order.stripe_payment_intent_id}`}</p>
      </div>
    </div>
  `;
}

module.exports = router;
module.exports.finalizePaidOrder = finalizePaidOrder;
module.exports.buildCustomerEmail = buildCustomerEmail;
module.exports.buildAdminEmail = buildAdminEmail;
module.exports.buildAttachmentsForOrder = buildAttachmentsForOrder;
module.exports.vendorDeliverBy = vendorDeliverBy;
module.exports.deliverySchedule = deliverySchedule;
module.exports.orderRef = orderRef;
module.exports.subjectPrefix = subjectPrefix;
module.exports.sendOrderText = sendOrderText;
module.exports.lineQty = lineQty;
module.exports._dates = { shippingFlags, leadDaysFor, etDate, isBusinessDay, addBusinessDays, escapeHtml };
