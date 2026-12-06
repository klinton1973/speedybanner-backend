// Phone alerts to Klinton that are not "new order" texts (those live in routes/webhook.js):
// late orders, the nightly print list, a vendor waiting on a proof approval.
//
// Same two independent channels as the order text: ntfy (NTFY_TOPIC) and Pushover
// (PUSHOVER_USER + PUSHOVER_TOKEN), each optional, all set on Railway only. Never throws.
//
// level: 'normal' | 'high' | 'emergency'. Emergency makes Pushover re-alert every 60 s for up
// to an hour until it is acknowledged on the phone.
async function pushAlert({ title, message, level = 'high', tags = 'warning', sound = 'siren' }) {
  const sent = [];
  const off = v => !v || /^(off|none|0)$/i.test(v);

  const topic = process.env.NTFY_TOPIC || '';
  if (!off(topic)) {
    try {
      const r = await fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
        method: 'POST',
        // HTTP header values must be plain ASCII.
        headers: {
          'Title': String(title).replace(/[^\x20-\x7E]/g, '').slice(0, 200),
          'Priority': level === 'emergency' ? 'urgent' : level === 'high' ? 'high' : 'default',
          'Tags': tags,
        },
        body: String(message).slice(0, 3500),
      });
      if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
      sent.push('ntfy');
    } catch (err) {
      console.error('[push] ntfy failed:', (err && err.message) || err);
    }
  }

  const poUser = process.env.PUSHOVER_USER || '', poToken = process.env.PUSHOVER_TOKEN || '';
  if (!off(poUser) && poToken) {
    try {
      const form = new URLSearchParams({
        token: poToken, user: poUser,
        title: String(title).slice(0, 250),
        message: String(message).slice(0, 1000),
        priority: level === 'emergency' ? '2' : level === 'high' ? '1' : '0',
        sound,
      });
      if (level === 'emergency') { form.set('retry', '60'); form.set('expire', '3600'); }
      const r = await fetch('https://api.pushover.net/1/messages.json', { method: 'POST', body: form });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.status !== 1) throw new Error('Pushover HTTP ' + r.status + ' ' + JSON.stringify(body.errors || body));
      sent.push('pushover');
    } catch (err) {
      console.error('[push] Pushover failed:', (err && err.message) || err);
    }
  }
  return sent;
}

module.exports = { pushAlert };
