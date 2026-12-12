// The watercolor print shop at /prints: what is for sale, what it costs, when
// orders close, and the stock bookkeeping that stops a print being oversold.
//
// ── Katie: this is the part to edit ─────────────────────────────────────────
// One entry per print. `stock` is how many you have in total (not how many are
// left: the site subtracts what has sold). `image` is a file in /prints/.
// Keep an `id` the same once a print has gone on sale, or its sales are lost.
export const PRINTS = [
  { id: 'elephant', title: 'Elephant', size: '5 × 7 in', image: '/prints/elephant.jpg', stock: 19 },
  { id: 'bear', title: 'Bear', size: '5 × 7 in', image: '/prints/bear.jpg', stock: 25 },
  { id: 'octopus', title: 'Octopus', size: '5 × 7 in', image: '/prints/octopus.jpg', stock: 27 },
  { id: 'whale', title: 'Whale', size: '5 × 7 in', image: '/prints/whale.jpg', stock: 20 },
];

// 1 for $20, 2 for $30, 3 for $40: $20 for the first, $10 for each one after.
export const FIRST_CENTS = 2000;
export const EXTRA_CENTS = 1000;
export const SHIPPING_CENTS = 500;
export const MAX_PER_ORDER = 10;

// Orders close at the end of Tuesday, December 15, 2026, Eastern time.
export const CLOSES_AT = Date.parse('2026-12-16T00:00:00-05:00');
// ────────────────────────────────────────────────────────────────────────────

import crypto from 'node:crypto';
import { kv } from './_idea.js';

export const priceCents = (count) => (count < 1 ? 0 : FIRST_CENTS + EXTRA_CENTS * (count - 1));
export const isOpen = (now = Date.now()) => now < CLOSES_AT;

// Storage (Vercel KV):
//   prints:taken   hash  print id → copies sold or held in a checkout right now
//   prints:holds   hash  hold id  → { items, exp, session }   (a checkout in progress)
//   prints:orders  list  paid orders, newest first
const TAKEN = 'prints:taken';
const HOLDS = 'prints:holds';
const ORDERS = 'prints:orders';
export const HOLD_MS = 31 * 60 * 1000; // Stripe's shortest checkout lifetime is 30 minutes

const byId = Object.fromEntries(PRINTS.map((p) => [p.id, p]));

// [{ id, qty }] with known ids and sane quantities, duplicates merged; null if not.
export function cleanItems(input) {
  if (!Array.isArray(input)) return null;
  const merged = new Map();
  for (const it of input) {
    const qty = Number(it && it.qty);
    if (!it || !byId[it.id] || !Number.isInteger(qty) || qty < 1) return null;
    merged.set(it.id, (merged.get(it.id) || 0) + qty);
  }
  const items = [...merged].map(([id, qty]) => ({ id, qty }));
  const count = items.reduce((n, it) => n + it.qty, 0);
  return count >= 1 && count <= MAX_PER_ORDER ? items : null;
}

export const describe = (items) =>
  items.map((it) => (it.qty > 1 ? `${byId[it.id].title} × ${it.qty}` : byId[it.id].title)).join(', ');

// Customers are only told whether a print is sold out, never how many are left.
// The counts are added for Katie alone (admin = true).
export async function catalog(admin = false) {
  const taken = (await kv.hgetall(TAKEN)) || {};
  return PRINTS.map(({ id, title, size, image, stock }) => {
    const left = Math.max(0, stock - (Number(taken[id]) || 0));
    return { id, title, size, image, soldOut: left < 1, ...(admin ? { left, stock } : {}) };
  });
}

export async function leftOf(id) {
  return Math.max(0, byId[id].stock - (Number(await kv.hget(TAKEN, id)) || 0));
}

// Take the copies out of stock. HINCRBY is atomic, so two people racing for the
// last copy can't both get it: whoever pushes the count past `stock` backs out.
// Returns { holdId } or { soldOut: <print id> }.
export async function hold(items) {
  const done = [];
  for (const it of items) {
    const n = await kv.hincrby(TAKEN, it.id, it.qty);
    done.push(it);
    if (n > byId[it.id].stock) {
      for (const d of done) await kv.hincrby(TAKEN, d.id, -d.qty);
      return { soldOut: it.id };
    }
  }
  const holdId = crypto.randomBytes(12).toString('base64url');
  await kv.hset(HOLDS, { [holdId]: { items, exp: Date.now() + HOLD_MS } });
  return { holdId };
}

export async function attachSession(holdId, session) {
  const h = await kv.hget(HOLDS, holdId);
  if (h) await kv.hset(HOLDS, { [holdId]: { ...h, session } });
}

// Put a hold's copies back on sale. Safe to call twice: only the caller that
// actually removes the hold returns the stock.
export async function release(holdId) {
  const h = await kv.hget(HOLDS, holdId);
  if (!h || (await kv.hdel(HOLDS, holdId)) !== 1) return false;
  for (const it of h.items) await kv.hincrby(TAKEN, it.id, -it.qty);
  return true;
}

// The buyer backed out of Stripe. Only an unpaid checkout can be cancelled:
// expiring it fails once it has been paid, and then nothing is released.
export async function cancel(holdId) {
  const h = await kv.hget(HOLDS, holdId);
  if (!h) return;
  if (h.session) {
    const s = await stripe('POST', `/checkout/sessions/${h.session}/expire`).catch(() => null);
    if (s?.status !== 'expired') return;
  }
  await release(holdId);
}

// ── Stripe ──────────────────────────────────────────────────────────────────
// PRINTS_STRIPE_KEY: a restricted key with Checkout Sessions = Write.
const stripeKey = () => process.env.PRINTS_STRIPE_KEY || '';

export async function stripe(method, path, params) {
  const r = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${stripeKey()}`,
      ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Stripe ${method} ${path} ${r.status}: ${j.error?.message || ''}`);
  return j;
}

export async function createCheckout({ items, holdId, origin }) {
  const count = items.reduce((n, it) => n + it.qty, 0);
  const what = describe(items);
  return stripe('POST', '/checkout/sessions', {
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(priceCents(count)),
    'line_items[0][price_data][product_data][name]': count === 1 ? '1 watercolor print' : `${count} watercolor prints`,
    'line_items[0][price_data][product_data][description]': what,
    'shipping_address_collection[allowed_countries][0]': 'US',
    'shipping_options[0][shipping_rate_data][type]': 'fixed_amount',
    'shipping_options[0][shipping_rate_data][display_name]': 'Shipping',
    'shipping_options[0][shipping_rate_data][fixed_amount][amount]': String(SHIPPING_CENTS),
    'shipping_options[0][shipping_rate_data][fixed_amount][currency]': 'usd',
    'payment_intent_data[description]': `Watercolor prints: ${what}`.slice(0, 900),
    // So each payment in the Stripe dashboard says which prints to pack. (Stripe
    // also puts the shipping address collected at checkout on the payment.)
    'payment_intent_data[metadata][prints]': what.slice(0, 480),
    'metadata[prints]': what.slice(0, 480),
    client_reference_id: holdId,
    'metadata[product]': 'prints',
    'metadata[items]': items.map((it) => `${it.id}:${it.qty}`).join(',').slice(0, 480),
    expires_at: String(Math.floor((Date.now() + HOLD_MS) / 1000)),
    success_url: `${origin}/prints?paid={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/prints?cancelled=${holdId}`,
  });
}

// ── Orders ──────────────────────────────────────────────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function notify(order) {
  if (!process.env.RESEND_API_KEY) return;
  const a = order.address || {};
  const lines = [order.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(', ')].filter(Boolean);
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Katie P Website <onboarding@resend.dev>',
      to: process.env.NOTIFICATION_EMAIL || 'hello@katiep.me',
      reply_to: order.email || undefined,
      subject: `Print order: ${describe(order.items)}`,
      html: `<div style="font-family:-apple-system,system-ui,sans-serif;max-width:560px">
        <h2>New print order</h2>
        <p><strong>${esc(describe(order.items))}</strong></p>
        <p>Paid $${(order.total / 100).toFixed(2)} (shipping included)</p>
        <p><strong>Ship to</strong><br>${lines.map(esc).join('<br>')}</p>
        <p>${esc(order.email)}</p>
      </div>`,
    }),
  });
  if (!r.ok) console.error('prints: order email failed', r.status);
}

// A paid checkout: the hold becomes a sale (the stock stays taken), the order is
// recorded and Katie is emailed. Only the first caller for a hold does this.
export async function finalize(session) {
  const holdId = session.client_reference_id;
  const h = holdId && (await kv.hget(HOLDS, holdId));
  if (!h || (await kv.hdel(HOLDS, holdId)) !== 1) return;
  const ship = session.collected_information?.shipping_details || session.shipping_details || {};
  const order = {
    session: session.id,
    at: new Date().toISOString(),
    items: h.items,
    total: session.amount_total,
    email: session.customer_details?.email || '',
    name: ship.name || session.customer_details?.name || '',
    address: ship.address || session.customer_details?.address || null,
  };
  await kv.lpush(ORDERS, JSON.stringify(order));
  await notify(order).catch((e) => console.error('prints: order email', e.message));
}

export const isPrintsSession = (s) => s?.metadata?.product === 'prints';

// Settle checkouts whose time is up: paid ones become orders, the rest give
// their copies back. Runs whenever the shop is looked at, so no webhook needed.
export async function sweep() {
  const holds = (await kv.hgetall(HOLDS)) || {};
  const now = Date.now();
  for (const [holdId, h] of Object.entries(holds)) {
    if (!h || now < h.exp) continue;
    try {
      if (!h.session) { await release(holdId); continue; }
      let s = await stripe('GET', `/checkout/sessions/${h.session}`);
      if (s.status === 'open') s = await stripe('POST', `/checkout/sessions/${h.session}/expire`);
      if (s.payment_status === 'paid') await finalize(s);
      else if (s.status === 'expired') await release(holdId);
      // complete but not yet paid: leave it held
    } catch (e) {
      console.error('prints: sweep', holdId, e.message);
    }
  }
}
