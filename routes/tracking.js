const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');
const { replyToForSite } = require('../sites');
const { pushAlert } = require('../lib/push');

const router = express.Router();
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);

// Pulls the tracking number and "To" recipient name/zip out of a FedEx
// tracking-details email's plain-text body. FedEx renders each field as a
// label line followed by its value line(s), separated by blank lines — e.g.
// "Tracking ID\n\n    876727542344\n\n\nTo\n\n    Thomas Ziller\n...".
function parseFedExEmail(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n').map(l => l.trim());

  let trackingNumber = null;
  const trackingIdx = lines.findIndex(l => /^tracking id$/i.test(l));
  if (trackingIdx !== -1) {
    for (let i = trackingIdx + 1; i < Math.min(trackingIdx + 6, lines.length); i++) {
      // The number is sometimes followed by a tracking-URL on the same line,
      // e.g. "876727542344 <https://www.fedex.com/apps/fedextrack?...>".
      const m = lines[i].match(/^(\d{10,15})\b/);
      if (m) { trackingNumber = m[1]; break; }
    }
  }

  let recipientName = null;
  let recipientZip = null;
  let recipientPhone = null;
  const toIdx = lines.findIndex(l => /^to$/i.test(l));
  if (toIdx !== -1) {
    const block = [];
    for (let i = toIdx + 1; i < lines.length && block.length < 8; i++) {
      const line = lines[i];
      if (/^(ship date|number of pieces|total shipment weight|service|reference)$/i.test(line)) break;
      if (line === '' && block.length >= 3) break;
      if (line !== '') block.push(line);
    }
    if (block.length > 0) recipientName = block[0];
    const zipLine = block.find(l => /^\d{5}(-\d{4})?$/.test(l));
    if (zipLine) recipientZip = zipLine.slice(0, 5);

    // The recipient's phone, when FedEx prints it, sits in the same "To" block
    // (or just under it), on its own line or after a "Phone"/"Tel" label.
    // Scan from "To" up to the next field label so a number elsewhere in the
    // email (FedEx's own support line, the tracking number) is never taken.
    for (let i = toIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^(ship date|number of pieces|total shipment weight|service|reference)$/i.test(line)) break;
      // Must be shaped like a phone number, not merely contain ten digits —
      // "12345 Highway 67890" is a street line, not a phone. FedEx sometimes
      // puts the phone on the name line itself ("(972)467-4146" as the whole
      // recipient, or "Craig Nelson Cell 612 387-1081"), so look inside the line.
      const m = line.match(PHONE_SHAPE);
      if (!m) continue;
      const phone = normalizePhone(m[0]);
      if (phone && phone !== trackingNumber) { recipientPhone = phone; break; }
    }
  }

  return { trackingNumber, recipientName, recipientZip, recipientPhone };
}

// MailerSend gives us the plain-text part when the sender included one; Signs365's
// emails are HTML-only, so fall back to a rough text rendering of the HTML.
function emailText(data) {
  if (data && data.text && data.text.trim()) return data.text;
  const html = (data && data.html) || '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d|table|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n');
}

// Signs365 (the print vendor that blind-ships under the site's name) sends a receipt at order
// time — "Receipt for order #103985000785", with a "Shipping To:" block holding the customer's
// name, street and city/state/zip — and later "Your Signs365 Order #N has Shipped! Your tracking
// number is 8793…", which carries no recipient at all. The receipt is kept in vendor_orders so
// the shipped email can be matched through its order number.
const SIGNS365_ORDER = /Order\s*#:?\s*(\d{8,})/i;

function parseSigns365Receipt(text) {
  const t = text.replace(/\r\n/g, '\n');
  if (!/Shipping To/i.test(t) || !/Receipt for order|ORDER DETAILS|Line Totals/i.test(t)) return null;
  const m = t.match(SIGNS365_ORDER);
  if (!m) return null;
  const vendorOrder = m[1];
  const lines = t.split('\n').map(l => l.trim());
  const idx = lines.findIndex(l => /^Shipping To:?/i.test(l));
  if (idx === -1) return null;
  const block = [];
  const first = lines[idx].replace(/^Shipping To:?\s*/i, '').trim();
  if (first) block.push(first);
  for (let i = idx + 1; i < lines.length && block.length < 6; i++) {
    const line = lines[i];
    if (/^(order date|est\. ship date|shipping method)/i.test(line)) break;
    if (line === '') { if (block.length >= 3) break; else continue; }
    block.push(line);
  }
  if (block.length === 0) return null;
  const recipientName = block[0];
  let recipientZip = null;
  for (const line of block.slice(1)) {
    const z = line.match(/(\d{5})(?:-\d{4})?\s*$/);
    if (z && !/^\d+\s/.test(line)) { recipientZip = z[1]; break; }
  }
  const recipientStreet = block.length > 1 ? block[1] : null;
  return { vendorOrder, recipientName, recipientStreet, recipientZip };
}

// B2Sign (second print vendor, orders placed from klinton@bigdaddystickers.com) puts the tracking
// number AND the ship-to block in its one "Your Order A9253351 has been shipped" email:
//   Tracking#: 879447975431
//   Your order will be sent to:
//   Ziebart Constriction        <- company line (optional)
//   Matt Ziebart                <- name
//   16324 Pleasant Valley Dr NE <- street
//   Silverton, OR 97381
//   Shipped ...
// So no receipt lookup is needed; the match runs on name, then street + zip (2026-10-29).
// A vendor email that is waiting on Klinton, most often a proof to approve. Order #1288 ($756)
// was cancelled on 2026-12-04 because a B2Sign proof was never approved: the request was one
// more email in the inbox. Every b2sign.com email is already forwarded here, so anything from a
// vendor that talks about a proof / approval / artwork problem and is not a shipped notice or a
// receipt now goes to the phone. B2Sign's proof email (sample from Klinton, 2026-12-06) reads:
//   "Please find the following requested email proof for job A1234567-02/(sample-2)
//    Approval of this proof is required before production will begin."
// A proof that needs approval is an emergency alert (repeats until acknowledged); other vendor
// "something is wrong with the file" wording is a normal high-priority alert.
const VENDOR_PROOF = /approval of (this|the|your) proofs? is required|email proof for job|\bproofs?\b[^.]{0,80}\bapprov|\bapprov[^.]{0,80}\bproofs?\b/i;
const VENDOR_ACTION = /artwork (issue|problem|error)|file (issue|problem|error)|on hold|action (required|needed)|low[- ]resolution|re-?upload|reject|waiting (for|on) you/i;
function parseVendorActionNeeded(text, data) {
  const d = data || {};
  const from = (d.from && (d.from.email || d.from.address)) || (typeof d.from === 'string' ? d.from : '') || '';
  const subject = String(d.subject || '');
  const t = String(text || '').replace(/\s+/g, ' ');
  const vendor = /b2sign/i.test(from + ' ' + subject + ' ' + t) ? 'B2Sign' : /signs365/i.test(from + ' ' + subject + ' ' + t) ? 'Signs365' : null;
  if (!vendor) return null;
  if (/has (been )?shipped|receipt for order/i.test(subject + ' ' + t)) return null;
  const all = subject + ' ' + t;
  const proof = VENDOR_PROOF.test(all);
  if (!proof && !VENDOR_ACTION.test(all)) return null;
  // "job A1234567-02/(sample-2)" on a proof email, "Order A9253351" elsewhere.
  const o = all.match(/\b(?:job|order)\s*#?:?\s*([A-Z]?\d{6,}(?:-\d+)?(?:\/\([^)\s]{1,40}\))?)/i);
  const at = Math.max(0, t.search(proof ? VENDOR_PROOF : VENDOR_ACTION) - 120);
  return { vendor, proof, subject, vendorOrder: o ? o[1] : null, excerpt: t.slice(at, at + 400).trim() };
}

// B2Sign's order confirmation arrives the moment an order is placed with them:
//   "Thank you for your order! ... Here is your order information: Order Number : A1234567 ...
//    Date Ordered : 12/02/2026  Order Total : $100.0"
// It names no recipient, so it cannot be tied to one customer order by address. It is stored in
// vendor_orders with no address; routes/late.js pairs it with a paid order by time.
function parseB2SignOrderPlaced(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  if (!/b2sign/i.test(t) || !/thank you for your order/i.test(t) || /has been shipped/i.test(t)) return null;
  const o = t.match(/Order Number\s*:?\s*([A-Z]\d{6,})/i);
  return o ? { vendorOrder: o[1].toUpperCase() } : null;
}

// Does this stored vendor receipt (Signs365: name + street + zip of the ship-to) belong to this
// customer order? Same tests the tracking match uses: the name, or street + zip.
function receiptMatchesOrder(receipt, order) {
  const addr = (order && order.shipping_address) || {};
  if (!receipt || !receipt.recipient_name) return false;
  if (namesMatch(receipt.recipient_name, addr.name) || namesMatch(addr.name, receipt.recipient_name)) return true;
  if (emailHandleMatches(receipt.recipient_name, order.customer_email)) return true;
  const zip = String(addr.zip || '').slice(0, 5);
  return !!receipt.recipient_zip && zip === String(receipt.recipient_zip).slice(0, 5) && streetsMatch(receipt.recipient_street, addr.street);
}

async function alertVendorActionNeeded(a) {
  const job = a.vendorOrder ? ' job ' + a.vendorOrder : '';
  const title = a.proof
    ? `APPROVE PROOF at ${a.vendor}:${job || ' a job'} will not print until you approve it`
    : `${a.vendor} needs you:${job || ''} check the vendor email`;
  await pushAlert({ title, message: `${a.subject || '(no subject)'}\n${a.excerpt}`, level: a.proof ? 'emergency' : 'high', tags: 'warning,art' });
  const to = process.env.NOTIFY_EMAIL;
  if (!to) return;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const { error } = await resend.emails.send({
    from: 'SpeedyBanner Orders <orders@speedybanner.com>',
    to,
    subject: `ACTION NEEDED: ${title}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#1a1a2e"><div style="background:#fef3c7;border:3px solid #f59e0b;border-radius:8px;padding:16px 20px"><div style="font-size:18px;font-weight:800;color:#92400e">${esc(title)}</div><p style="margin:10px 0 0">The order will not print or ship until this is handled at ${esc(a.vendor)}.</p></div><p><strong>Vendor email subject:</strong> ${esc(a.subject || '(none)')}</p><p style="color:#374151">${esc(a.excerpt)}</p></div>`,
  });
  if (error) console.error('Tracking webhook: vendor action email failed', error.message || error);
}

function parseB2SignShipped(text) {
  const t = text.replace(/\r\n/g, '\n');
  if (!/b2sign/i.test(t) || !/has been shipped/i.test(t)) return null;
  const n = t.match(/Tracking\s*#\s*:?\s*([A-Z0-9]{10,22})/i);
  if (!n) return null;
  const o = t.match(/Order\s+([A-Z0-9-]{6,20})\s+has been shipped/i);
  const block = t.match(/will be sent to\s*:?\s*\n([\s\S]{0,400}?)\n\s*(?:Shipped|Arriving|Job ID|View Job)/i);
  const lines = block ? block[1].split('\n').map(l => l.trim()).filter(Boolean).slice(0, 6) : [];
  let recipientName = null, recipientStreet = null, recipientZip = null;
  const cityIdx = lines.findIndex(l => /,\s*[A-Z]{2}\s+\d{5}(-\d{4})?\s*$/.test(l));
  if (cityIdx > 0) {
    recipientZip = lines[cityIdx].match(/(\d{5})(?:-\d{4})?\s*$/)[1];
    recipientStreet = lines[cityIdx - 1];
    // Name is the line just above the street; a company line above that is kept as a fallback.
    const above = lines.slice(0, cityIdx - 1);
    recipientName = above.length ? above[above.length - 1] : null;
    if (!recipientName && recipientStreet) recipientName = recipientStreet;
  }
  return { vendorOrder: o ? o[1] : null, trackingNumber: n[1], recipientName, recipientStreet, recipientZip,
           company: cityIdx > 2 ? lines[0] : null };
}

function parseSigns365Shipped(text) {
  const t = text.replace(/\r\n/g, '\n');
  const o = t.match(/Order\s*#:?\s*(\d{8,})\s*has\s+Shipped/i);
  const n = t.match(/tracking\s+number\s+is\s*:?\s*([A-Z0-9]{10,22})/i);
  if (!o || !n) return null;
  return { vendorOrder: o[1], trackingNumber: n[1] };
}

// The vendor's street line ("22756 Tradewind Rd") against the order's street
// ("22756 Tradewind Road, Suite 4"): same house number and same first street word.
function streetsMatch(vendorStreet, orderStreet) {
  const a = alnum(vendorStreet), b = alnum(orderStreet);
  if (!a || !b) return false;
  const num = (vendorStreet || '').match(/^\s*(\d+)/);
  if (!num) return b.startsWith(a.slice(0, 12));
  const word = (vendorStreet || '').replace(/^\s*\d+\s*/, '').split(/\s+/)[0] || '';
  return (orderStreet || '').trim().startsWith(num[1]) && alnum(orderStreet).includes(alnum(word));
}

const PHONE_SHAPE = /(?<!\d)(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/;

// Reduces any US phone spelling to its 10 digits ("(347) 422-6637",
// "+1 347.422.6637", "1-347-422-6637" all become "3474226637"), or null when
// the text is not a phone number at all.
function normalizePhone(s) {
  const digits = String(s || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits[0] === '1') return digits.slice(1);
  return null;
}

function phonesMatch(fedexPhone, orderPhone) {
  const a = normalizePhone(fedexPhone);
  const b = normalizePhone(orderPhone);
  return !!a && !!b && a === b;
}

const normalizeName = s => (s || '').toLowerCase().replace(/[^a-z\s]/g, '').trim();
const nameWords = s => normalizeName(s).split(/\s+/).filter(Boolean);

// FedEx's "To" name is sometimes trimmed on the shipping label (middle
// initials, suffixes like "Jr" dropped), so require every word in FedEx's
// name to appear in the order's name rather than an exact match — e.g.
// "Gary Jones" matches an order placed under "Gary E Jones Jr".
function namesMatch(fedexName, orderName) {
  const fedexWords = nameWords(fedexName);
  const orderWords = new Set(nameWords(orderName));
  return fedexWords.length > 0 && fedexWords.every(w => orderWords.has(w));
}

const alnum = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Some customers check out under a handle (their email's local part) rather
// than their real name, and that's what ends up on the FedEx label instead
// of shipping_address.name — e.g. "KhleoXO" vs. an order shipping to
// "Karen Underwood" but placed from KhleoXO@gmail.com.
function emailHandleMatches(fedexName, customerEmail) {
  const local = alnum((customerEmail || '').split('@')[0]);
  return local.length > 0 && alnum(fedexName) === local;
}

// Customer-facing order number: the short sequential one (#1175), falling back to a
// slice of the uuid for orders placed before numbering existed.
function orderRef(order) {
  return order.order_number ? `#${order.order_number}` : `#${String(order.id).slice(0, 8)}`;
}

// Which carrier a tracking number belongs to, from its shape. Signs365 ships FedEx, but larger
// jobs sometimes go out on another carrier (order #1186, 2026-10-29), and the customer's link
// has to open the right tracker. Unknown shapes fall back to a web search for the number.
function carrierFor(trackingNumber) {
  const n = String(trackingNumber || '').replace(/\s+/g, '').toUpperCase();
  if (/^1Z[0-9A-Z]{16}$/.test(n)) return { name: 'UPS', url: `https://www.ups.com/track?tracknum=${n}` };
  if (/^(9[2-5]\d{20,24}|[A-Z]{2}\d{9}US)$/.test(n)) return { name: 'USPS', url: `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}` };
  if (/^(\d{12}|\d{15}|\d{20}|\d{22})$/.test(n)) return { name: 'FedEx', url: `https://www.fedex.com/fedextrack/?trknbr=${n}` };
  if (/^\d{10}$/.test(n)) return { name: 'DHL', url: `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}` };
  return { name: 'the carrier', url: `https://www.google.com/search?q=${encodeURIComponent('track package ' + n)}` };
}

function buildShippedEmail(order, trackingNumber, isAdditionalPackage) {
  const carrier = carrierFor(trackingNumber);
  return `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#1a1a2e">
      <div style="background:#1a3fa8;padding:28px 32px;border-radius:8px 8px 0 0;text-align:center">
        <h1 style="color:#fbbf24;margin:0;font-size:26px;letter-spacing:1px">${order.site || 'SpeedyBanner.com'}</h1>
        <p style="color:rgba(255,255,255,.85);margin:6px 0 0;font-size:14px">Banners · Signs · Overnight Shipping</p>
      </div>
      <div style="background:#fff;padding:32px;border:1px solid #e5e7eb;border-top:none">
        <h2 style="color:#15803d;margin:0 0 8px">📦 ${isAdditionalPackage ? 'Another package from your order has shipped!' : 'Your order has shipped!'}</h2>
        <p style="color:#374151;margin:0 0 24px">${isAdditionalPackage ? `A separate box from order ${orderRef(order)}` : `Order ${orderRef(order)}`} is on its way via ${carrier.name}.</p>
        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;padding:14px 18px;margin-bottom:24px">
          <strong>Tracking Number:</strong> ${trackingNumber}<br>
          <a href="${carrier.url}" style="color:#1a3fa8">Track your package →</a>
        </div>
        <p style="color:#6b7280;font-size:13px;margin:0">Questions? Call <a href="tel:+13474226637" style="color:#1a3fa8">(347) 422-6637</a> or reply to this email.</p>
      </div>
      <div style="background:#f8fafc;padding:16px 32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;text-align:center;font-size:12px;color:#9ca3af">
        © ${order.site || 'SpeedyBanner.com'} · Free Overnight Shipping on Every Order
      </div>
    </div>
  `;
}

// Returns the single order this FedEx shipment belongs to, or null if there's
// no match or it's ambiguous (different customers sharing a name/zip).
async function findSingleMatch({ recipientName, recipientZip, recipientPhone, recipientStreet }) {
  // Include already-'shipped' orders too — multi-item orders often ship as
  // separate FedEx packages, each with its own tracking number, arriving
  // as separate emails after the order's first package already matched.
  const { data: candidates, error } = await supabase
    .from('orders')
    .select('*')
    .in('status', ['paid', 'printing', 'shipped']);
  if (error) throw error;

  let matches = (candidates || []).filter(
    o => namesMatch(recipientName, (o.shipping_address || {}).name)
  );
  if (matches.length === 0) {
    matches = (candidates || []).filter(o => emailHandleMatches(recipientName, o.customer_email));
  }
  // A shipment to a workplace is labelled with the business ("Northwest
  // School"), which customers type into the street field ("Northwest School
  // 506 11th Street"). Accept that only when the zip agrees as well, since a
  // street line is much looser than a person's name.
  if (matches.length === 0 && recipientZip) {
    matches = (candidates || []).filter(o => {
      const addr = o.shipping_address || {};
      return String(addr.zip || '').slice(0, 5) === recipientZip && namesMatch(recipientName, addr.street);
    });
  }
  // Last resort when neither the name nor the email handle matched (label
  // addressed to a spouse, a business, a nickname...): the phone number the
  // customer typed at checkout, when FedEx printed one on the shipment.
  if (matches.length === 0 && recipientPhone) {
    matches = (candidates || []).filter(o => phonesMatch(recipientPhone, (o.shipping_address || {}).phone));
  }
  // Vendor receipts carry the full street: a business name on the label ("JMC
  // PROFESSIONAL SVCS LLC") won't match the person who ordered, but street + zip will.
  if (matches.length === 0 && recipientStreet && recipientZip) {
    matches = (candidates || []).filter(o => {
      const addr = o.shipping_address || {};
      return String(addr.zip || '').slice(0, 5) === recipientZip && streetsMatch(recipientStreet, addr.street || addr.address || addr.line1);
    });
  }
  if (matches.length > 1 && recipientZip) {
    const zipMatches = matches.filter(o => String((o.shipping_address || {}).zip || '').slice(0, 5) === recipientZip);
    if (zipMatches.length >= 1) matches = zipMatches;
  }
  if (matches.length > 1 && recipientPhone) {
    const phoneMatches = matches.filter(o => phonesMatch(recipientPhone, (o.shipping_address || {}).phone));
    if (phoneMatches.length >= 1) matches = phoneMatches;
  }
  // Still ambiguous, but every remaining candidate belongs to the same
  // customer (e.g. two simultaneous orders) — per Klinton, default to the
  // most recently placed one rather than alerting. Only different people
  // sharing a name/zip still falls through to the manual-match queue.
  if (matches.length > 1 && new Set(matches.map(o => o.customer_email)).size === 1) {
    matches = [matches.reduce((latest, o) => new Date(o.created_at) > new Date(latest.created_at) ? o : latest)];
  }
  return matches.length === 1 ? matches[0] : null;
}

// Emails the customer their tracking number and records it on the order.
async function applyTrackingToOrder(order, trackingNumber) {
  const existingTracking = (order.tracking_number || '').split(',').map(s => s.trim()).filter(Boolean);

  if (existingTracking.includes(trackingNumber)) {
    // Same tracking number already processed (e.g. a duplicate forward) — no-op.
    return;
  }

  const isAdditionalPackage = existingTracking.length > 0;

  await resend.emails.send({
    from: `${order.site || 'SpeedyBanner'} <orders@speedybanner.com>`,
    reply_to: replyToForSite(order.site), // resend v3 expects snake_case; `replyTo` is silently ignored
    to: order.customer_email,
    // Klinton gets a blind copy of every shipped notice (customer never sees it). TRACKING_BCC=off disables.
    bcc: /^(off|none|0)$/i.test(process.env.TRACKING_BCC || '') ? undefined : (process.env.TRACKING_BCC || 'soeedybanner@gmail.com'),
    subject: `${isAdditionalPackage ? 'Another Package From Your Order Has Shipped' : 'Your Order Has Shipped'} — ${order.site || 'SpeedyBanner'} ${orderRef(order)}`,
    html: buildShippedEmail(order, trackingNumber, isAdditionalPackage),
  });

  const { error: updateError } = await supabase
    .from('orders')
    .update({
      status: 'shipped',
      tracking_number: [...existingTracking, trackingNumber].join(', '),
      updated_at: new Date().toISOString(),
    })
    .eq('id', order.id);
  if (updateError) console.error('Tracking webhook: failed to update order after sending tracking email', updateError);
}

// POST /tracking/fedex?key=... — webhook target for MailerSend inbound routing.
// Klinton forwards FedEx tracking-details emails here (via an Outlook rule);
// MailerSend parses them to JSON and posts the result to this endpoint.
router.post('/fedex', async (req, res) => {
  if (req.query.key !== process.env.TRACKING_WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // Ack immediately — MailerSend only needs a 2xx, and matching/emailing can
  // take longer than it should have to wait on.
  res.json({ received: true });

  try {
    const text = emailText(req.body && req.body.data);
    if (!text) { console.error('Tracking webhook: no text body in payload'); return; }

    // Signs365 receipt: remember who the vendor order ships to, nothing else to do yet.
    const receipt = parseSigns365Receipt(text);
    if (receipt) {
      const { error: vError } = await supabase.from('vendor_orders').upsert({
        vendor_order: receipt.vendorOrder,
        recipient_name: receipt.recipientName,
        recipient_street: receipt.recipientStreet,
        recipient_zip: receipt.recipientZip,
      }, { onConflict: 'vendor_order' });
      if (vError) throw vError;
      console.log('Tracking webhook: stored Signs365 receipt', receipt.vendorOrder, receipt.recipientZip);
      return;
    }

    // B2Sign order confirmation: proof that an order was sent to the vendor (routes/late.js).
    const b2placed = parseB2SignOrderPlaced(text);
    if (b2placed) {
      const { error: vError } = await supabase.from('vendor_orders')
        .upsert({ vendor_order: b2placed.vendorOrder }, { onConflict: 'vendor_order', ignoreDuplicates: true });
      if (vError) throw vError;
      console.log('Tracking webhook: stored B2Sign order confirmation', b2placed.vendorOrder);
      return;
    }

    // Signs365 shipped email: look the recipient up from the receipt, then match like FedEx.
    let parsed = null, vendorOrder = null, recipientStreet = null;
    const b2 = parseB2SignShipped(text);
    const shipped = b2 ? null : parseSigns365Shipped(text);
    if (b2) {
      vendorOrder = b2.vendorOrder;
      parsed = { trackingNumber: b2.trackingNumber, recipientName: b2.recipientName, recipientZip: b2.recipientZip, recipientPhone: null };
      recipientStreet = b2.recipientStreet;
      console.log('Tracking webhook: B2Sign shipped', vendorOrder, b2.trackingNumber, b2.recipientZip || 'no address block');
    } else if (shipped) {
      vendorOrder = shipped.vendorOrder;
      const { data: vo } = await supabase.from('vendor_orders').select('*').eq('vendor_order', vendorOrder).maybeSingle();
      parsed = {
        trackingNumber: shipped.trackingNumber,
        recipientName: vo ? vo.recipient_name : null,
        recipientZip: vo ? vo.recipient_zip : null,
        recipientPhone: null,
      };
      recipientStreet = vo ? vo.recipient_street : null;
      console.log('Tracking webhook: Signs365 shipped', vendorOrder, shipped.trackingNumber, vo ? 'receipt found' : 'no receipt yet');
    } else {
      parsed = parseFedExEmail(text);
      if (!parsed.trackingNumber || !parsed.recipientName) {
        // Unknown layout (a vendor we do not parse yet, e.g. B2Sign): keep a compact excerpt in
        // the logs so a parser can be written from a real sample instead of guessing.
        const action = parseVendorActionNeeded(text, req.body && req.body.data);
        if (action) {
          console.log('Tracking webhook: vendor is waiting on action', action.vendor, action.vendorOrder || '', action.subject);
          await alertVendorActionNeeded(action);
        }
        const d = (req.body && req.body.data) || {};
        const from = (d.from && (d.from.email || d.from.address)) || (typeof d.from === 'string' ? d.from : '') || '';
        console.error('Tracking webhook: could not parse tracking number/recipient from email', { trackingNumber: parsed.trackingNumber, recipientName: parsed.recipientName, from, subject: d.subject || '' });
        console.error('Tracking webhook: unparsed email excerpt >>>' + text.replace(/\s+/g, ' ').slice(0, 3000) + '<<<');
        return;
      }
    }
    const { trackingNumber, recipientName, recipientZip, recipientPhone } = parsed;

    const order = await findSingleMatch({ trackingNumber, recipientName, recipientZip, recipientPhone, recipientStreet });
    if (order) {
      await applyTrackingToOrder(order, trackingNumber);
      return;
    }

    // No single match yet. Instead of alerting right away, park it: the
    // background check below retries the match for a few days (e.g. the order
    // gets entered later) and anything still unmatched goes out once a day in
    // a single summary email instead of one alert per package.
    const { error: queueError } = await supabase
      .from('unmatched_tracking')
      .upsert({
        tracking_number: trackingNumber,
        recipient_name: recipientName,
        recipient_zip: recipientZip,
        recipient_phone: recipientPhone,
        recipient_street: recipientStreet,
        vendor_order: vendorOrder,
      }, { onConflict: 'tracking_number', ignoreDuplicates: true });
    if (queueError) throw queueError;
  } catch (err) {
    console.error('Tracking webhook processing error:', err);
  }
});

// ---------------------------------------------------------------------------
// Unmatched-tracking queue: retry + once-a-day summary
// ---------------------------------------------------------------------------

const CHECK_EVERY_MS = 15 * 60 * 1000;                                 // re-check every 15 min
const HOLD_BEFORE_REPORTING_MS = 3 * 60 * 60 * 1000;                   // give it 3h before it can be reported
const GIVE_UP_AFTER_MS = 7 * 24 * 60 * 60 * 1000;                      // stop retrying after 7 days
const DIGEST_HOUR_ET = Number(process.env.TRACKING_DIGEST_HOUR_ET || 8); // summary goes out at 8 AM Eastern

// Date/hour in America/New_York, so the summary lands at the same local time
// year-round regardless of the server's timezone or DST.
function easternParts(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(p => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function buildDigestEmail(rows) {
  const trs = rows.map(r => `
          <tr>
            <td style="padding:8px;border:1px solid #e5e7eb;font-family:monospace">
              <a href="${carrierFor(r.tracking_number).url}" style="color:#1a3fa8">${r.tracking_number}</a>
            </td>
            <td style="padding:8px;border:1px solid #e5e7eb">${r.recipient_name || ''}</td>
            <td style="padding:8px;border:1px solid #e5e7eb">${r.recipient_zip || ''}</td>
            <td style="padding:8px;border:1px solid #e5e7eb">${new Date(r.received_at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td>
          </tr>`).join('');

  return `
    <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#1a1a2e">
      <div style="background:#1a3fa8;padding:24px 32px;border-radius:8px 8px 0 0;text-align:center">
        <h1 style="color:#fbbf24;margin:0;font-size:22px">Daily Unmatched Tracking Summary</h1>
      </div>
      <div style="background:#fff;padding:28px 32px;border:1px solid #e5e7eb;border-top:none">
        <p style="color:#374151;margin:0 0 18px">These FedEx shipments still didn't match an order after at least 3 hours. If any of them are manual orders you entered separately, you can ignore them &mdash; each one is only reported once.</p>
        <table style="width:100%;border-collapse:collapse;margin-bottom:20px;font-size:14px">
          <tr style="background:#f8fafc">
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Tracking</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Recipient</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Zip</th>
            <th style="padding:8px;border:1px solid #e5e7eb;text-align:left">Received</th>
          </tr>${trs}
        </table>
        <p style="color:#6b7280;font-size:13px;margin:0">The backend keeps re-checking these for 7 days. If a matching order shows up in that time, the customer gets their tracking email automatically.</p>
      </div>
      <div style="background:#f8fafc;padding:14px 32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 8px 8px;text-align:center;font-size:12px;color:#9ca3af">
        Automated tracking-match summary · SpeedyBanner Backend
      </div>
    </div>
  `;
}

let checkRunning = false;
async function checkUnmatchedTracking(now = new Date()) {
  if (checkRunning) return;
  checkRunning = true;
  try {
    const { data: pending, error } = await supabase
      .from('unmatched_tracking')
      .select('*')
      .eq('status', 'pending')
      .order('received_at', { ascending: true });
    if (error) throw error;

    const stillUnmatched = [];
    for (const row of pending || []) {
      // A Signs365 shipped email that arrived before its receipt: pick the recipient up now.
      if (row.vendor_order && !row.recipient_zip) {
        const { data: vo } = await supabase.from('vendor_orders').select('*').eq('vendor_order', row.vendor_order).maybeSingle();
        if (vo && vo.recipient_zip) { // B2Sign confirmations are stored without an address
          row.recipient_name = vo.recipient_name; row.recipient_zip = vo.recipient_zip; row.recipient_street = vo.recipient_street;
          await supabase.from('unmatched_tracking')
            .update({ recipient_name: vo.recipient_name, recipient_zip: vo.recipient_zip, recipient_street: vo.recipient_street })
            .eq('id', row.id);
        }
      }
      const order = await findSingleMatch({
        trackingNumber: row.tracking_number, recipientName: row.recipient_name, recipientZip: row.recipient_zip, recipientPhone: row.recipient_phone,
        recipientStreet: row.recipient_street,
      });
      if (order) {
        await applyTrackingToOrder(order, row.tracking_number);
        await supabase.from('unmatched_tracking')
          .update({ status: 'matched', resolved_at: now.toISOString(), order_id: order.id })
          .eq('id', row.id);
      } else if (now - new Date(row.received_at) > GIVE_UP_AFTER_MS) {
        await supabase.from('unmatched_tracking')
          .update({ status: 'expired', resolved_at: now.toISOString() })
          .eq('id', row.id);
      } else {
        stillUnmatched.push(row);
      }
    }

    // Once a day, at/after the digest hour, report anything that's been
    // unmatched for 3h+ and hasn't been reported before.
    const { day, hour } = easternParts(now);
    if (hour < DIGEST_HOUR_ET) return;
    const toReport = stillUnmatched.filter(r => !r.notified_at && now - new Date(r.received_at) >= HOLD_BEFORE_REPORTING_MS);
    if (toReport.length === 0) return;

    const { data: recentlyNotified, error: recentError } = await supabase
      .from('unmatched_tracking')
      .select('notified_at')
      .not('notified_at', 'is', null)
      .order('notified_at', { ascending: false })
      .limit(1);
    if (recentError) throw recentError;
    const lastDigest = recentlyNotified && recentlyNotified[0] && recentlyNotified[0].notified_at;
    if (lastDigest && easternParts(new Date(lastDigest)).day === day) return; // already sent today

    const notifyTo = process.env.NOTIFY_EMAIL;
    if (!notifyTo) return;
    const { error: sendError } = await resend.emails.send({
      from: 'SpeedyBanner Orders <orders@speedybanner.com>',
      to: notifyTo,
      subject: `Tracking summary: ${toReport.length} shipment${toReport.length === 1 ? '' : 's'} not matched to an order`,
      html: buildDigestEmail(toReport),
    });
    if (sendError) throw sendError;

    await supabase.from('unmatched_tracking')
      .update({ notified_at: now.toISOString() })
      .in('id', toReport.map(r => r.id));
  } catch (err) {
    console.error('Unmatched tracking check error:', err);
  } finally {
    checkRunning = false;
  }
}

function startUnmatchedTrackingWorker() {
  setTimeout(checkUnmatchedTracking, 60 * 1000); // first pass shortly after boot
  setInterval(checkUnmatchedTracking, CHECK_EVERY_MS);
}

router.startUnmatchedTrackingWorker = startUnmatchedTrackingWorker;
router._test = { checkUnmatchedTracking, easternParts, buildDigestEmail, parseFedExEmail, normalizePhone, phonesMatch, findSingleMatch, parseSigns365Receipt, parseSigns365Shipped, emailText, streetsMatch, parseVendorActionNeeded, parseB2SignShipped, parseB2SignOrderPlaced, receiptMatchesOrder };
router.receiptMatchesOrder = receiptMatchesOrder;

module.exports = router;
