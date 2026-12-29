// Sends the "paid" emails for a booking: one to PuckPro, one to the customer.
//   GET  ?session_id=cs_...  the "You're all set" page, when the customer lands back on the site
//   POST                     Stripe's webhook, which also covers people who close the tab after paying
// Both can run for one booking. Resend's idempotency key stops the second copy.
// The webhook body is only trusted for the session id: the booking itself is always read back from Stripe.
const { STORAGE_PRICE, STORAGE_FREE_DAYS, FIELDS, SOURCE, stripe } = require('./_booking');

const STAFF_EMAIL = 'jack@puckpromedia.com';
const REPLY_TO = 'booking@puckpromedia.com';
const EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];
const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;
const LABELS = {
  name: 'Name', phone: 'Phone', email: 'Email', player_name: 'Player', jersey_number: 'Jersey #',
  team: 'Team', team_name: 'Team', age_group: 'Age group', position: 'Position',
};

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const dollars = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: cents % 100 ? 2 : 0 });

function emailHtml(heading, intro, rows, outro) {
  const cells = rows.map(([label, value]) => `<tr>
    <td style="padding:10px 12px;border-bottom:1px solid #e5e5e5;font-weight:700;color:#111;vertical-align:top;width:140px;">${escapeHtml(label)}</td>
    <td style="padding:10px 12px;border-bottom:1px solid #e5e5e5;color:#333;">${escapeHtml(value)}</td></tr>`).join('');
  return `<div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;color:#111;line-height:1.5;">
    <h1 style="font-size:24px;margin:0 0 8px;">${escapeHtml(heading)}</h1>
    <p style="margin:0 0 24px;color:#444;">${escapeHtml(intro)}</p>
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e5e5;">${cells}</table>
    ${outro ? `<p style="margin:24px 0 0;color:#444;">${escapeHtml(outro)}</p>` : ''}</div>`;
}

function paidEmails(session, from) {
  const m = session.metadata;
  const test = session.livemode ? '' : '[TEST] ';
  const paid = dollars(session.amount_total);
  const storage = m.file_storage === 'yes';
  const firstCharge = new Date((session.created + STORAGE_FREE_DAYS * 86400) * 1000)
    .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const order = [['Package', m.package]];
  if (Number(m.hype_videos) > 0) order.push(['Hype videos', m.hype_videos]);
  if (storage) order.push(['File storage', `Free until ${firstCharge}, then $${STORAGE_PRICE}/month`]);
  order.push(['Paid today', paid]);
  const details = (FIELDS[m.kind] || []).filter((f) => m[f]).map((f) => [LABELS[f], m[f]]);
  const who = m.player_name || m.team_name;

  return [
    {
      id: 'staff',
      payload: {
        from, to: process.env.PAID_BOOKING_EMAIL || STAFF_EMAIL, reply_to: m.email,
        subject: `${test}Paid booking: ${m.package} for ${who} (${paid})`,
        html: emailHtml('New paid booking', `${m.name} paid ${paid} on puckpromedia.com.`, [...order, ...details]),
      },
    },
    {
      id: 'customer',
      payload: {
        from, to: m.email, reply_to: REPLY_TO,
        subject: `${test}You're booked with PuckPro Media`,
        html: emailHtml("You're booked!", `Thanks, ${m.name}. We got your payment of ${paid}. Our team will reach out within 24 hours to get your games scheduled.`,
          [...order, ...details],
          `Questions, or something wrong above? Reply to this email or call (856) 660-2691.${storage ? ' You can cancel file storage any time the same way.' : ''}`),
      },
    },
  ];
}

async function sendPaidEmails(session) {
  const from = (process.env.RESEND_FROM_EMAIL || '').trim();
  if (!process.env.RESEND_API_KEY || !from) throw new Error('Missing Resend configuration');
  const results = await Promise.allSettled(paidEmails(session, from).map(async ({ id, payload }) => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `booking-paid/${id}/${session.id}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    // 409: the other caller already sent, or is sending, this same email.
    if (!response.ok && response.status !== 409) throw new Error(`${id} email: Resend returned ${response.status}`);
    console.info('Paid booking email', { id, session: session.id, status: response.status });
  }));
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) throw new Error(failed.map((r) => r.reason.message).join('; '));
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const webhook = req.method === 'POST';
  if (!webhook && req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let id;
  try {
    id = req.query?.session_id;
    if (webhook) {
      const event = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!EVENTS.includes(event?.type)) return res.status(200).json({ ignored: true });
      const object = event.data?.object;
      // Payment links and other checkouts in the same Stripe account are not ours to email about.
      if (object?.metadata?.source !== SOURCE) return res.status(200).json({ ignored: true });
      id = object.id;
    }
  } catch (_) {
    return res.status(400).json({ error: 'Invalid request body.' });
  }
  if (!SESSION_ID.test(String(id ?? ''))) return res.status(400).json({ error: 'Invalid session.' });

  let session;
  try {
    session = await stripe(`checkout/sessions/${id}`);
  } catch (error) {
    console.error('Could not read the checkout from Stripe', { status: error.status, message: error.message });
    return res.status(error.status === 404 ? 404 : 502).json({ error: 'Could not check the payment.' });
  }
  if (session.metadata?.source !== SOURCE) return res.status(404).json({ error: 'Not a booking.' });

  const paid = session.status === 'complete' && session.payment_status === 'paid';
  // Resend remembers a sent email for 24 hours, so an old "all set" link must not send it again.
  const recent = Date.now() / 1000 - session.created < 23 * 3600;
  let emailed = false;
  if (paid && (webhook || recent)) {
    try {
      await sendPaidEmails(session);
      emailed = true;
    } catch (error) {
      console.error('Paid booking emails failed', { session: session.id, message: error.message });
      // Stripe retries the webhook. The customer's page still says they paid, because they did.
      if (webhook) return res.status(500).json({ error: 'Email failed to send.' });
    }
  }
  return res.status(200).json({ paid, emailed, processing: session.status === 'complete' && !paid, total: session.amount_total });
};
module.exports.paidEmails = paidEmails;
