// Creates the Stripe Checkout page for one booking and returns its address as { url }.
const { HYPE_PRICE, STORAGE_PRICE, STORAGE_FREE_DAYS, SOURCE, parseBooking, stripe } = require('./_booking');

function sessionParams(booking, origin) {
  const { kind, pkgId, pkg, hypeQty, storage, customer } = booking;
  const page = `${origin}/book/${kind}/checkout/?pkg=${pkgId}`;
  const params = {
    mode: storage ? 'subscription' : 'payment',
    customer_email: customer.email,
    success_url: `${page}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${page}&canceled=1`,
    // Well inside the 24 hours that Resend remembers a sent email; see api/booking-paid.js.
    expires_at: String(Math.floor(Date.now() / 1000) + 12 * 3600),
  };

  const items = [{ name: pkg.name, price: pkg.price, quantity: 1, description: `${pkg.games} ${pkg.games === 1 ? 'game' : 'games'}` }];
  if (hypeQty) items.push({ name: 'Hype Video', price: HYPE_PRICE, quantity: hypeQty });
  if (storage) items.push({ name: 'File storage on PuckPro Studio', price: STORAGE_PRICE, quantity: 1, monthly: true });
  items.forEach((item, i) => {
    const at = `line_items[${i}]`;
    params[`${at}[quantity]`] = String(item.quantity);
    params[`${at}[price_data][currency]`] = 'usd';
    params[`${at}[price_data][unit_amount]`] = String(item.price * 100);
    params[`${at}[price_data][product_data][name]`] = item.name;
    if (item.description) params[`${at}[price_data][product_data][description]`] = item.description;
    if (item.monthly) params[`${at}[price_data][recurring][interval]`] = 'month';
  });

  const metadata = {
    source: SOURCE, kind, package: pkg.name, hype_videos: String(hypeQty), file_storage: storage ? 'yes' : 'no', ...customer,
  };
  // The session's copy drives the emails; the other copy shows the booking on the payment or subscription in Stripe.
  const alsoOn = storage ? 'subscription_data' : 'payment_intent_data';
  for (const [key, value] of Object.entries(metadata)) {
    params[`metadata[${key}]`] = value;
    params[`${alsoOn}[metadata][${key}]`] = value;
  }
  if (storage) params['subscription_data[trial_period_days]'] = String(STORAGE_FREE_DAYS);
  else params['payment_intent_data[description]'] = `${pkg.name} for ${customer.player_name || customer.team_name}`;
  return params;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const key = (process.env.STRIPE_SECRET_KEY || '').trim();
  // A test key on the public site would let people "book" without paying. The page then
  // falls back to saving the booking by email, as it did before payments were connected.
  if (!key || (process.env.VERCEL_ENV === 'production' && !/^(sk|rk)_live_/.test(key))) {
    console.error('Checkout is off: STRIPE_SECRET_KEY is missing, or is not a live key on the production site');
    return res.status(503).json({ error: 'Online payment is not available right now.' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch (_) {
    return res.status(400).json({ error: 'Invalid request body.' });
  }
  const booking = parseBooking(body);
  if (booking.error) return res.status(400).json({ error: booking.error });

  try {
    const session = await stripe('checkout/sessions', sessionParams(booking, `https://${req.headers.host}`));
    return res.status(200).json({ url: session.url });
  } catch (error) {
    console.error('Stripe did not create the checkout', { status: error.status, message: error.message });
    return res.status(502).json({ error: 'Could not open payment.' });
  }
};
module.exports.sessionParams = sessionParams;
