// The watercolor print shop's API (page: /prints, settings: api/_prints.js).
//
// GET  /api/prints                 → what's for sale and which prints are sold out
//                                    (with Authorization: Bearer <ADMIN_SECRET>, also
//                                    how many of each are left: for Katie only)
// GET  /api/prints?paid=cs_…       → back from Stripe after paying: record the order
// GET  /api/prints?cancelled=<id>  → backed out of Stripe: put the copies back on sale
// POST /api/prints  { items: [{ id, qty }] } → { url } of a Stripe checkout
//
// Env: PRINTS_STRIPE_KEY (restricted key, Checkout Sessions = Write), the site's
//      KV store, and optionally RESEND_API_KEY + NOTIFICATION_EMAIL for order emails.

import {
  catalog, leftOf, cleanItems, hold, release, cancel, attachSession, createCheckout, finalize, sweep, stripe,
  isOpen, isPrintsSession, describe, CLOSES_AT, FIRST_CENTS, EXTRA_CENTS, SHIPPING_CENTS, MAX_PER_ORDER,
} from './_prints.js';

function originOf(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'katiep.me';
  const proto = req.headers['x-forwarded-proto'] || (/^(localhost|127\.)/.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

const isAdmin = (req) => !!process.env.ADMIN_SECRET && req.headers.authorization === `Bearer ${process.env.ADMIN_SECRET}`;

async function state(extra = {}, admin = false) {
  return {
    open: isOpen(),
    closesAt: CLOSES_AT,
    pricing: { first: FIRST_CENTS, extra: EXTRA_CENTS, shipping: SHIPPING_CENTS, max: MAX_PER_ORDER },
    prints: await catalog(admin),
    ...(admin ? { admin: true } : {}),
    ...extra,
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const { paid, cancelled } = req.query || {};
      const extra = {};

      if (typeof paid === 'string' && /^cs_[A-Za-z0-9_]+$/.test(paid)) {
        const s = await stripe('GET', `/checkout/sessions/${paid}`).catch(() => null);
        if (isPrintsSession(s) && s.payment_status === 'paid') {
          await finalize(s);
          extra.order = true;
        }
      } else if (typeof cancelled === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(cancelled)) {
        await cancel(cancelled);
      }

      await sweep().catch((e) => console.error('prints: sweep', e.message));
      return res.status(200).json(await state(extra, isAdmin(req)));
    }

    if (req.method === 'POST') {
      if (!isOpen()) return res.status(409).json({ error: 'closed', message: 'Orders have closed.' });
      if (!process.env.PRINTS_STRIPE_KEY) {
        console.error('prints: PRINTS_STRIPE_KEY is not set');
        return res.status(500).json({ error: 'not_configured', message: 'Checkout isn’t set up yet.' });
      }
      const items = cleanItems(req.body?.items);
      if (!items) return res.status(400).json({ error: 'bad_order', message: 'That order doesn’t look right. Please try again.' });

      await sweep().catch((e) => console.error('prints: sweep', e.message));

      const held = await hold(items);
      if (held.soldOut) {
        return res.status(409).json({
          // `left` is only sent for the one print they asked too many of, so the
          // page can trim the order to what can still be bought.
          error: 'sold_out', id: held.soldOut, left: await leftOf(held.soldOut),
          ...(await state({}, isAdmin(req))),
        });
      }
      try {
        const session = await createCheckout({ items, holdId: held.holdId, origin: originOf(req) });
        await attachSession(held.holdId, session.id);
        return res.status(200).json({ url: session.url });
      } catch (e) {
        await release(held.holdId);
        console.error('prints: checkout', describe(items), e.message);
        return res.status(502).json({ error: 'stripe', message: 'Checkout couldn’t start. Please try again.' });
      }
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('prints:', e.message);
    return res.status(500).json({ error: 'server', message: 'Something went wrong. Please try again.' });
  }
}
