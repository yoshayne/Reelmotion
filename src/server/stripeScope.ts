import type Stripe from "stripe";
import { stripe } from "./stripe.js";
import { query } from "./db.js";

// The Stripe account is shared with other businesses. Only objects tied to ReelMotion's
// product(s) count: the product(s) behind STRIPE_MONTHLY_PRICE_ID / STRIPE_YEARLY_PRICE_ID,
// or an explicit REELMOTION_STRIPE_PRODUCT_IDS (comma-separated) override.
let productIdsPromise: Promise<Set<string>> | null = null;

export function reelmotionProductIds(): Promise<Set<string>> {
  if (!productIdsPromise) {
    productIdsPromise = (async () => {
      const explicit = (process.env.REELMOTION_STRIPE_PRODUCT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (explicit.length) return new Set(explicit);
      const ids = new Set<string>();
      for (const priceId of [process.env.STRIPE_MONTHLY_PRICE_ID, process.env.STRIPE_YEARLY_PRICE_ID]) {
        if (!priceId) continue;
        const price = await stripe.prices.retrieve(priceId);
        ids.add(typeof price.product === "string" ? price.product : price.product.id);
      }
      // Payment Links may use a separate product; include any product named like "ReelMotion …".
      for await (const product of stripe.products.list({ limit: 100 })) {
        if (/reel\s*motion/i.test(product.name)) ids.add(product.id);
      }
      return ids;
    })().catch((err) => {
      productIdsPromise = null; // retry on the next call instead of caching the failure
      throw err;
    });
  }
  return productIdsPromise;
}

const productIdOf = (p: string | { id: string } | null | undefined) => (typeof p === "string" ? p : p?.id ?? null);

export async function isReelmotionSubscription(sub: Stripe.Subscription): Promise<boolean> {
  const products = await reelmotionProductIds();
  return sub.items.data.some((item) => {
    const id = productIdOf(item.price?.product as string | { id: string } | undefined);
    return !!id && products.has(id);
  });
}

export async function isReelmotionInvoice(inv: Stripe.Invoice): Promise<boolean> {
  const products = await reelmotionProductIds();
  return inv.lines.data.some((line) => {
    // API 2025-03-31.basil moved price info under pricing.price_details; older shape kept as fallback.
    const l = line as unknown as {
      pricing?: { price_details?: { product?: string } };
      price?: { product?: string | { id: string } };
    };
    const id = l.pricing?.price_details?.product ?? productIdOf(l.price?.product);
    return !!id && products.has(id);
  });
}

async function emailHasAppAccount(email: string | null | undefined): Promise<boolean> {
  if (!email) return false;
  const r = await query("SELECT 1 FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1", [email.trim()]);
  return r.rows.length > 0;
}

// Decides whether a webhook event belongs to ReelMotion; others are acknowledged and ignored.
export async function isReelmotionEvent(event: Stripe.Event): Promise<boolean> {
  const obj = event.data.object as unknown as Record<string, unknown>;
  switch (event.type) {
    case "checkout.session.completed": {
      const session = obj as unknown as Stripe.Checkout.Session;
      const meta = session.metadata ?? {};
      if (meta.user_id || meta.type === "acting_class") return true; // created by this app
      if (!session.subscription) return false;
      const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
      return isReelmotionSubscription(await stripe.subscriptions.retrieve(subId));
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.trial_will_end":
      return isReelmotionSubscription(obj as unknown as Stripe.Subscription);
    case "invoice.payment_failed":
    case "invoice.payment_succeeded":
      return isReelmotionInvoice(obj as unknown as Stripe.Invoice);
    case "charge.refunded":
    case "charge.dispute.created": {
      const chargeId = event.type === "charge.refunded" ? (obj.id as string) : (obj.charge as string);
      const charge = await stripe.charges.retrieve(chargeId, { expand: ["invoice"] });
      const invoice = (charge as unknown as { invoice?: Stripe.Invoice | string | null }).invoice;
      if (invoice && typeof invoice !== "string") return isReelmotionInvoice(invoice);
      // One-off payments (e.g. acting classes) have no invoice: count them if the payer has an app account.
      return emailHasAppAccount(charge.billing_details?.email ?? charge.receipt_email);
    }
    default:
      return false;
  }
}
