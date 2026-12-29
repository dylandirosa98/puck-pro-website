// Shared by api/checkout.js and api/booking-paid.js. The leading underscore keeps Vercel from serving this file.
// These prices are what customers are charged. The checkout pages show the same numbers
// (PKGS in book/*/checkout/index.html); tests/checkout.test.js fails if the two drift apart.
const PACKAGES = {
  player: {
    'top-shelf': { name: 'Top Shelf Package', price: 3999, games: 8 },
    prospect: { name: 'Prospect Package', price: 1995, games: 4 },
    kickstart: { name: 'Highlight Kickstart Package', price: 975, games: 2 },
  },
  team: {
    season: { name: 'Season Partnership Package', price: 5475, games: 10 },
    weekend: { name: 'Weekend Warrior Package', price: 2250, games: 3 },
    game: { name: 'Game Highlight Bundle Package', price: 825, games: 1 },
  },
};
const HYPE_PRICE = 200;
const STORAGE_PRICE = 19;
const STORAGE_FREE_DAYS = 30;

const FIELDS = {
  player: ['name', 'phone', 'email', 'player_name', 'jersey_number', 'team', 'age_group', 'position'],
  team: ['name', 'phone', 'email', 'team_name', 'age_group'],
};

// Marks our sessions, because the same Stripe account also has payment links and other checkouts.
const SOURCE = 'puckpro-website-booking';

const own = (object, key) => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

/** Checks what the page sent. Returns { error } or a booking priced from the list above. */
function parseBooking(body) {
  const kind = String(body?.kind ?? '');
  const pkg = own(own(PACKAGES, kind) || {}, String(body?.pkg ?? ''));
  if (!pkg) return { error: 'Unknown package.' };

  const hypeQty = Number(body.hypeQty ?? 0);
  const maxHype = kind === 'player' ? pkg.games : 0;
  if (!Number.isInteger(hypeQty) || hypeQty < 0 || hypeQty > maxHype) return { error: 'Invalid hype video quantity.' };

  const customer = {};
  for (const field of FIELDS[kind]) {
    const value = String(body.customer?.[field] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!value) return { error: `Missing ${field.replace('_', ' ')}.` };
    customer[field] = value;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) return { error: 'Invalid email.' };

  return { kind, pkgId: String(body.pkg), pkg, hypeQty, storage: body.storage === true, customer };
}

/** Calls Stripe. `params` are sent as a form when given. Throws with Stripe's message, never the key. */
async function stripe(path, params) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${(process.env.STRIPE_SECRET_KEY || '').trim()}` },
    body: params ? new URLSearchParams(params) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || `Stripe returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

module.exports = { PACKAGES, HYPE_PRICE, STORAGE_PRICE, STORAGE_FREE_DAYS, FIELDS, SOURCE, parseBooking, stripe };
