// ─── Global error handlers — must be first ──────────────────────────────────
process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT EXCEPTION:", err);
  console.error(err.stack);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("UNHANDLED REJECTION at:", promise);
  console.error("Reason:", reason);
});

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { Webhook } from "svix";
import { query, pool } from "./db.js";
import { containsBlockedContent } from "./commentFilter.js";
import { clerkAuth, adminAuth, clerk } from "./auth.js";
import {
  sendClassRegistrationConfirmation,
  notifyAdminClassRegistration,
} from "./email.js";

// Rewrite private storage URLs → /api/images/:key proxy so browser can load them.
// Matches any S3-style URL: https://host/bucket/key → /api/images/key
const STORAGE_URL_PATTERN = /^https?:\/\/[^/]+\/[^/]+\/(.+)$/;
const KNOWN_PUBLIC_HOSTS = ["image.mux.com", "stream.mux.com", "cdn.", "cloudinary.com", "imagekit.io"];

function proxyImageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (!url.startsWith("http")) {
    // Already a relative proxy path — ensure version param is present
    if (url.startsWith("/api/images/") && !url.includes("X-Amz-")) {
      return url.includes("?") ? url : `${url}?v=${STORAGE_VERSION}`;
    }
    return url;
  }
  if (url.startsWith("/api/images/")) return url;
  // Don't proxy known public CDNs
  if (KNOWN_PUBLIC_HOSTS.some(h => url.includes(h))) return url;
  // Any other http URL — assume it's a private S3 bucket URL, extract key and proxy
  const match = url.match(STORAGE_URL_PATTERN);
  if (match) return `/api/images/${encodeURIComponent(match[1])}?v=${STORAGE_VERSION}`;
  return url;
}

// Apply proxyImageUrl to all image fields on a plain object
function proxyImages<T extends Record<string, unknown>>(row: T, fields: string[]): T {
  const out = { ...row };
  for (const f of fields) {
    if (typeof out[f] === "string" || out[f] == null) {
      (out as Record<string, unknown>)[f] = proxyImageUrl(out[f] as string | null);
    }
  }
  return out;
}
import * as email from "./email.js";
import Stripe from "stripe";
import { stripe, createCheckoutSession, createPortalSession, TRIAL_DAYS, TRIAL_PROMO_ENDS_AT, isTrialPromoActive } from "./stripe.js";
import { subscriptionGrantsAccess, userHasAccess, getOptionalUser, HAD_SERVICE_SQL } from "./access.js";
import { listCampaigns, sendTestCampaign, sendCampaign, verifyUnsubscribeToken } from "./campaigns.js";
import { overview, details, parseRange, DETAIL_METRICS, type DetailMetric } from "./analytics.js";
import { computeCatalog, computePeriod, parsePeriod, periodCalculation, isMonth, monthHasEnded, COMPENSATION_TYPES } from "./royalties.js";
import { recordQualifiedViewing } from "./viewing.js";
import { registerPortalRoutes } from "./portal.js";
import { TAX_FORM_PREFIX, logTaxFormAccess } from "./taxforms.js";
import { bankEncryptionConfigured } from "./bankcrypto.js";
import { revealBankAccount, verifyBankAccount } from "./bankaccounts.js";
import {
  cancelPayoutBatch, createPayoutBatch, listPayoutBatches, markPayoutFailed, markPayoutPaid, payeeBalances,
} from "./payouts.js";
import {
  CONTRACT_SELECT, CONTRACT_TEMPLATE_VERSION, INVITE_DAYS, type ContractRow,
  hashToken, logContractEvent, newInviteToken, renderContractHtml, sha256,
} from "./contracts.js";
import { enrichPayments, invoiceTaxCents, syncRecentRefunds, syncRefundsForCharge } from "./ledger.js";
import { isReelmotionEvent, isReelmotionInvoice, isReelmotionSubscription } from "./stripeScope.js";
import { uploadFile, getPublicUrl, getSignedDownloadUrl, listFiles, logStorageError, STORAGE_VERSION } from "./storage.js";
import { getCached, invalidateCache, redis } from "./redis.js";
import { runMigrations } from "./migrate.js";
import cron from "node-cron";
import { createHmac, randomBytes, randomUUID } from "node:crypto";

// ─── Device activation helpers ───────────────────────────────────────────────

function base64urlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input) : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function signDeviceToken(payload: Record<string, unknown>): string {
  const secret = process.env.DEVICE_JWT_SECRET ?? process.env.CLERK_SECRET_KEY!;
  const header = base64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64urlEncode(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest();
  return `${header}.${body}.${base64urlEncode(sig)}`;
}

function verifyDeviceToken(token: string): Record<string, unknown> {
  const secret = process.env.DEVICE_JWT_SECRET ?? process.env.CLERK_SECRET_KEY!;
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid token format");
  const [header, payload, signature] = parts;
  const expectedSig = base64urlEncode(
    createHmac("sha256", secret).update(`${header}.${payload}`).digest()
  );
  if (signature !== expectedSig) throw new Error("Invalid signature");
  const data = JSON.parse(Buffer.from(payload, "base64").toString()) as Record<string, unknown>;
  if (typeof data.exp === "number" && data.exp < Math.floor(Date.now() / 1000)) {
    throw new Error("Token expired");
  }
  return data;
}

function generateActivationCode(): string {
  // Excludes easily confused characters (0/O, 1/I)
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(6);
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[bytes[i] % chars.length];
  return code;
}

async function checkActivateRateLimit(ip: string): Promise<boolean> {
  const key = `device_activate_ratelimit:${ip}`;
  try {
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, 3600);
    return count <= 10;
  } catch {
    return true; // fail open if Redis unavailable
  }
}

async function checkPollRateLimit(deviceToken: string): Promise<boolean> {
  const key = `device_poll_ratelimit:${deviceToken}`;
  try {
    const existing = await redis.get(key);
    if (existing) return false;
    await redis.setex(key, 5, "1");
    return true;
  } catch {
    return true; // fail open if Redis unavailable
  }
}

// ─── Browse-data helpers ─────────────────────────────────────────────────────

function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatVideoForBrowse(v: Record<string, unknown>) {
  return {
    id: v.id,
    title: v.title,
    thumbnail: v.thumbnail_url,
    rating: v.content_rating ?? null,
    duration: formatDuration(v.mux_duration as number | null),
    mux_playback_id: v.mux_playback_id,
    is_free: v.is_free,
    series_id: v.series_id ?? null,
  };
}

const app = new Hono();

// ─── Global error handler — always return JSON ───────────────────────────────
app.onError((err, c) => {
  console.error(`[${c.req.method}] ${c.req.path}`, err);
  return c.json({ error: err.message || "Internal server error" }, 500);
});

// ─── Static files ───────────────────────────────────────────────────────────
app.use("/assets/*", serveStatic({ root: "./dist/client" }));
app.use("/manifest.json", serveStatic({ root: "./dist/client" }));

// ─── Universal Links / App Links (deep linking back into the native app) ────
// Apple requires this served with no extension and Content-Type: application/json
app.get("/.well-known/apple-app-site-association", async (c) => {
  const fs = await import("node:fs");
  const data = fs.readFileSync("./dist/client/.well-known/apple-app-site-association", "utf-8");
  return c.body(data, 200, { "Content-Type": "application/json" });
});
app.get("/.well-known/assetlinks.json", async (c) => {
  const fs = await import("node:fs");
  const data = fs.readFileSync("./dist/client/.well-known/assetlinks.json", "utf-8");
  return c.body(data, 200, { "Content-Type": "application/json" });
});

// ─── Clerk Webhook ──────────────────────────────────────────────────────────
app.post("/api/webhooks/clerk", async (c) => {
  const payload = await c.req.text();
  const headers = {
    "svix-id": c.req.header("svix-id") ?? "",
    "svix-timestamp": c.req.header("svix-timestamp") ?? "",
    "svix-signature": c.req.header("svix-signature") ?? "",
  };

  try {
    if (!process.env.CLERK_WEBHOOK_SECRET) {
      console.error("CLERK_WEBHOOK_SECRET is not set");
      return c.json({ error: "Webhook secret not configured" }, 500);
    }
    const wh = new Webhook(process.env.CLERK_WEBHOOK_SECRET);
    const evt = wh.verify(payload, headers) as {
      type: string;
      data: {
        id: string;
        email_addresses: Array<{ email_address: string; id: string }>;
        primary_email_address_id: string;
        first_name: string | null;
        last_name: string | null;
        image_url: string | null;
      };
    };

    const { type, data } = evt;
    console.log("Clerk webhook received:", type);

    // Deleted through Clerk itself (e.g. its profile screen or dashboard), not through the app.
    if (type === "user.deleted") {
      const existing = await query<{ id: number; email: string | null; display_name: string | null }>(
        "SELECT id, email, display_name FROM users WHERE clerk_user_id = $1",
        [data.id]
      );
      const u = existing.rows[0];
      if (u) {
        const subs = await query<{ stripe_subscription_id: string }>(
          `SELECT stripe_subscription_id FROM subscriptions
           WHERE user_id = $1 AND stripe_subscription_id IS NOT NULL AND status IN ('active', 'trialing', 'past_due')`,
          [u.id]
        );
        for (const s of subs.rows) {
          await stripe.subscriptions.cancel(s.stripe_subscription_id).catch((err) =>
            console.error("[clerk-webhook] couldn't cancel Stripe subscription:", err));
        }
        await recordAccountDeletion(u.id, "clerk");
        await query("DELETE FROM users WHERE id = $1", [u.id]);
        email.notifyAdmin(`Account deleted: ${u.email ?? data.id}`, "ACCOUNT DELETED", "A member deleted their account", [
          ["Email", u.email],
          ["Name", u.display_name],
          ["Deleted via", "Clerk account settings"],
          ["Subscription canceled", subs.rows.length ? "Yes" : "No subscription"],
        ], "warning").catch(() => {});
      }
      return c.json({ success: true });
    }

    // Only handle user events — other event types (email.created, session.*, etc.) have different shapes
    if (type !== "user.created" && type !== "user.updated") {
      return c.json({ success: true });
    }

    const primaryEmail = data.email_addresses?.find(
      (e) => e.id === data.primary_email_address_id
    )?.email_address;

    const ADMIN_EMAILS = ["romediastudios@gmail.com"];
    const role = ADMIN_EMAILS.includes(primaryEmail ?? "") ? "admin" : "viewer";

    if (type === "user.created") {
      const displayName = [data.first_name, data.last_name].filter(Boolean).join(" ") || null;
      await query(
        `INSERT INTO users (clerk_user_id, email, role, display_name, avatar_url)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (clerk_user_id) DO UPDATE SET role = $3`,
        [data.id, primaryEmail, role, displayName, data.image_url]
      );
      if (primaryEmail) {
        email.sendWelcomeEmail(primaryEmail, data.first_name ?? "").catch(() => {});
        email.notifyAdminNewUser(primaryEmail, displayName).catch(() => {});
      }
    } else if (type === "user.updated") {
      await query(
        `UPDATE users SET email = $2, role = CASE WHEN email = ANY($5::text[]) THEN 'admin' ELSE role END,
         display_name = $3, avatar_url = $4, updated_at = NOW()
         WHERE clerk_user_id = $1`,
        [
          data.id,
          primaryEmail,
          [data.first_name, data.last_name].filter(Boolean).join(" ") || null,
          data.image_url,
          ADMIN_EMAILS,
        ]
      );
      await invalidateCache(`user:${data.id}`);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error("Clerk webhook error:", err);
    return c.json({ error: "Invalid webhook" }, 400);
  }
});

// Saves who is being deleted, before their row is removed. Never blocks the deletion.
async function recordAccountDeletion(userId: number, source: "self" | "admin" | "clerk", deletedBy?: string) {
  try {
    await query(
      `INSERT INTO account_deletions (user_id, email, display_name, joined_at, source, deleted_by,
         membership_status, plan, lifetime_paid_cents, watch_seconds)
       SELECT u.id, u.email, u.display_name, u.created_at, $2, $3,
         ls.status, ls.plan,
         COALESCE((SELECT SUM(amount_cents) FROM payments p WHERE p.user_id = u.id), 0),
         COALESCE((SELECT SUM(last_position_seconds) FROM playback_history ph WHERE ph.user_id = u.id), 0)
       FROM users u
       LEFT JOIN LATERAL (
         SELECT status, plan FROM subscriptions s WHERE s.user_id = u.id AND s.stripe_subscription_id IS NOT NULL
         ORDER BY (s.status IN ('active', 'trialing', 'past_due')) DESC, s.updated_at DESC LIMIT 1
       ) ls ON TRUE
       WHERE u.id = $1`,
      [userId, source, deletedBy ?? null]
    );
  } catch (err) {
    console.error("[account-deletion] couldn't record deletion:", err);
  }
}

// ─── Stripe Webhook ─────────────────────────────────────────────────────────

// Since Stripe API 2025-03-31.basil the billing period lives on the subscription item, not the subscription.
function subscriptionPeriod(sub: Stripe.Subscription): { start: string; end: string } {
  const item = sub.items.data[0] as (Stripe.SubscriptionItem & { current_period_start?: number; current_period_end?: number }) | undefined;
  const legacy = sub as unknown as { current_period_start?: number; current_period_end?: number };
  const startSec = item?.current_period_start ?? legacy.current_period_start ?? sub.start_date;
  const endSec = item?.current_period_end ?? legacy.current_period_end ?? sub.trial_end ?? startSec;
  const toDate = (s: number) => new Date(s * 1000).toISOString().split("T")[0];
  return { start: toDate(startSec), end: toDate(endSec) };
}

function subscriptionPeriodEndSec(sub: Stripe.Subscription): number | null {
  const item = sub.items.data[0] as (Stripe.SubscriptionItem & { current_period_end?: number }) | undefined;
  return sub.trial_end ?? item?.current_period_end ?? null;
}

function fmtLongDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

// Prefers the app account's email; falls back to the Stripe customer record.
async function emailForStripeCustomer(customer: string | Stripe.Customer | Stripe.DeletedCustomer): Promise<string> {
  const customerId = typeof customer === "string" ? customer : customer.id;
  const row = await query<{ email: string }>(
    `SELECT u.email FROM subscriptions s JOIN users u ON u.id = s.user_id
     WHERE s.stripe_customer_id = $1 ORDER BY s.updated_at DESC LIMIT 1`,
    [customerId]
  );
  if (row.rows[0]?.email) return row.rows[0].email;
  try {
    const c = await stripe.customers.retrieve(customerId);
    return ("email" in c && c.email) || customerId;
  } catch {
    return customerId;
  }
}

function subscriptionPlan(sub: Stripe.Subscription): "monthly" | "yearly" {
  return sub.items.data[0]?.price.id === process.env.STRIPE_MONTHLY_PRICE_ID ? "monthly" : "yearly";
}

// Writes the user's subscription row from a Stripe subscription (update-then-insert;
// subscriptions.user_id has no unique constraint, so ON CONFLICT (user_id) can't be used).
async function saveSubscriptionFromStripe(userId: number | string, sub: Stripe.Subscription) {
  const period = subscriptionPeriod(sub);
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const params = [
    userId,
    subscriptionPlan(sub),
    sub.status,
    customerId,
    sub.id,
    sub.items.data[0]?.price.id ?? null,
    period.start,
    period.end,
    sub.cancel_at_period_end,
    sub.canceled_at ? new Date(sub.canceled_at * 1000).toISOString() : null,
    sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
    new Date(sub.start_date * 1000).toISOString(),
    sub.ended_at ? new Date(sub.ended_at * 1000).toISOString() : null,
  ];
  const updated = await query(
    `UPDATE subscriptions SET
       plan = $2, status = $3, stripe_customer_id = $4,
       stripe_subscription_id = $5, stripe_price_id = $6,
       period_start_date = $7, period_end_date = $8,
       cancel_at_period_end = $9, canceled_at = $10, trial_end = $11, started_at = $12, ended_at = $13,
       updated_at = NOW()
     WHERE id = COALESCE(
       (SELECT id FROM subscriptions WHERE stripe_subscription_id = $5 LIMIT 1),
       (SELECT id FROM subscriptions WHERE user_id = $1 AND stripe_subscription_id IS NULL ORDER BY updated_at DESC LIMIT 1)
     )
     RETURNING id`,
    params
  );
  if (updated.rows.length === 0) {
    await query(
      `INSERT INTO subscriptions (user_id, plan, status, stripe_customer_id, stripe_subscription_id, stripe_price_id,
         period_start_date, period_end_date, cancel_at_period_end, canceled_at, trial_end, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      params
    );
  }
  await invalidateCache(`subscription:${userId}`);
  return period;
}

// Subscriptions from our checkout carry metadata.user_id; ones from Stripe Payment Links don't,
// so fall back to matching the Stripe customer's email to an app account.
async function findUserIdForSubscription(userIdMeta: string | undefined, email: string | null | undefined): Promise<number | null> {
  const metaId = Number(userIdMeta);
  if (metaId) {
    const byId = await query<{ id: number }>("SELECT id FROM users WHERE id = $1", [metaId]);
    if (byId.rows[0]) return byId.rows[0].id;
  }
  if (email) {
    const byEmail = await query<{ id: number }>(
      "SELECT id FROM users WHERE LOWER(email) = LOWER($1) ORDER BY id LIMIT 1",
      [email.trim()]
    );
    if (byEmail.rows[0]) return byEmail.rows[0].id;
  }
  return null;
}

function invoiceSubscriptionId(inv: Stripe.Invoice): string | null {
  const legacy = (inv as unknown as { subscription?: string | { id: string } | null }).subscription;
  const fromParent = inv.parent?.subscription_details?.subscription;
  const id = legacy ?? fromParent ?? null;
  return typeof id === "string" ? id : id?.id ?? null;
}

// Records a paid invoice (idempotent). $0 invoices, e.g. a trial starting, are ignored.
async function recordPayment(inv: Stripe.Invoice) {
  if (!inv.id || !inv.amount_paid || inv.amount_paid <= 0) return;
  if (!(await isReelmotionInvoice(inv))) return;
  const subId = invoiceSubscriptionId(inv);
  const email = inv.customer_email ?? null;

  let userId: number | null = null;
  if (subId) {
    const row = await query<{ user_id: number }>(
      "SELECT user_id FROM subscriptions WHERE stripe_subscription_id = $1 LIMIT 1",
      [subId]
    );
    userId = row.rows[0]?.user_id ?? null;
  }
  if (!userId) userId = await findUserIdForSubscription(undefined, email);

  // The first paid invoice of a subscription that had a trial is a trial conversion.
  let isConversion = false;
  if (subId && inv.billing_reason === "subscription_cycle") {
    const earlier = await query("SELECT 1 FROM payments WHERE stripe_subscription_id = $1 LIMIT 1", [subId]);
    if (!earlier.rows.length) {
      const sub = await stripe.subscriptions.retrieve(subId);
      isConversion = !!sub.trial_start && sub.metadata?.bonus_month_granted !== "true";
    }
  }

  const paidAtSec = inv.status_transitions?.paid_at ?? inv.created;
  const insertPayment = (uid: number | null) => query(
    `INSERT INTO payments (stripe_invoice_id, stripe_subscription_id, user_id, customer_email, amount_cents,
       currency, billing_reason, is_trial_conversion, paid_at, tax_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (stripe_invoice_id) DO NOTHING`,
    [inv.id, subId, uid, email, inv.amount_paid, inv.currency ?? "usd", inv.billing_reason ?? null,
      isConversion, new Date(paidAtSec * 1000).toISOString(), invoiceTaxCents(inv)]
  );
  try {
    await insertPayment(userId);
  } catch (err) {
    // 23503 = the linked account no longer exists; keep the payment, unlinked.
    if ((err as { code?: string }).code !== "23503") throw err;
    console.warn(`Payment ${inv.id}: account ${userId} not found, saved without an account link`);
    await insertPayment(null);
  }
}

async function syncStripePayments() {
  const since = Math.floor(Date.now() / 1000) - 366 * 86_400;
  const invoices: Stripe.Invoice[] = [];
  for await (const inv of stripe.invoices.list({ status: "paid", created: { gte: since }, limit: 100 })) {
    invoices.push(inv);
  }
  // Oldest first, so a subscription's first paid invoice is seen before its renewals.
  invoices.sort((a, b) => a.created - b.created);
  const before = await query<{ n: number }>("SELECT COUNT(*)::int AS n FROM payments");
  const errors: string[] = [];
  let otherBusiness = 0;
  for (const inv of invoices) {
    try {
      if (!(await isReelmotionInvoice(inv))) {
        // Earlier versions recorded every invoice on the shared account; drop those.
        await query("DELETE FROM payments WHERE stripe_invoice_id = $1", [inv.id]);
        otherBusiness++;
        continue;
      }
      await recordPayment(inv);
    } catch (err) {
      errors.push(`${inv.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const after = await query<{ n: number }>("SELECT COUNT(*)::int AS n FROM payments");
  // Actual Stripe fees, tax and refunds for the revenue-share ledger.
  const fees = await enrichPayments().catch((err) => ({ checked: 0, enriched: 0, errors: [String(err)] }));
  const refundsChecked = await syncRecentRefunds().catch((err) => {
    errors.push(`refunds: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  });
  errors.push(...fees.errors);
  const result = {
    checked: invoices.length,
    otherBusiness,
    newlyRecorded: after.rows[0].n - before.rows[0].n,
    totalRecorded: after.rows[0].n,
    feesRecorded: fees.enriched,
    refundsChecked,
    errors,
  };
  console.log(`[stripe-sync] payments: checked ${result.checked}, new ${result.newlyRecorded}, errors ${errors.length}`);
  for (const e of errors.slice(0, 5)) console.error(`[stripe-sync] payment error ${e}`);
  return result;
}

// Backfills subscribers whose checkout webhook failed or who paid via a Payment Link.
// Idempotent; runs at startup and hourly.
async function syncStripeSubscriptions() {
  let synced = 0;
  let unmatched = 0;
  const errors: string[] = [];
  for (const status of ["active", "trialing", "past_due", "canceled"] as const) {
    for await (const sub of stripe.subscriptions.list({ status, limit: 100, expand: ["data.customer"] })) {
      if (!(await isReelmotionSubscription(sub))) {
        // Earlier versions could link another business's subscription by email; remove it.
        await query("DELETE FROM subscriptions WHERE stripe_subscription_id = $1", [sub.id]);
        continue;
      }
      const customer = typeof sub.customer === "string" ? null : (sub.customer as Stripe.Customer);
      const userId = await findUserIdForSubscription(sub.metadata?.user_id, customer?.email);
      if (!userId) {
        unmatched++;
        continue;
      }
      try {
        await saveSubscriptionFromStripe(userId, sub);
        synced++;
      } catch (err) {
        errors.push(`${sub.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  console.log(`[stripe-sync] synced ${synced} subscription(s); ${unmatched} had no matching app account; ${errors.length} error(s)`);
  for (const e of errors.slice(0, 5)) console.error(`[stripe-sync] subscription error ${e}`);
  return { synced, unmatched, errors };
}

app.post("/api/billing/stripe-webhook", async (c) => {
  const sig = c.req.header("stripe-signature");
  const body = await c.req.text();

  let event;
  try {
    event = stripe.webhooks.constructEvent(body, sig!, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch (err) {
    console.error("Stripe webhook signature error:", err);
    return c.json({ error: "Invalid signature" }, 400);
  }

  // The Stripe account is shared with other businesses; acknowledge and ignore their events.
  try {
    if (!(await isReelmotionEvent(event))) return c.json({ received: true, ignored: true });
  } catch (err) {
    console.error("[stripe-webhook] couldn't check whether event belongs to ReelMotion:", err);
    return c.json({ error: "Scope check failed" }, 500); // Stripe will retry
  }

  // Stripe retries deliveries; skip events we've already processed. If the dedupe table is
  // unavailable, process anyway rather than block billing.
  try {
    const firstDelivery = await query(
      "INSERT INTO stripe_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING RETURNING id",
      [event.id, event.type]
    );
    if (firstDelivery.rows.length === 0) return c.json({ received: true, duplicate: true });
  } catch (err) {
    console.error("stripe_events dedupe unavailable:", err);
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as {
          id: string;
          customer: string;
          subscription: string;
          metadata: { user_id?: string; billing_period?: string; type?: string; date_id?: string };
          customer_email?: string;
          customer_details?: { email?: string; name?: string };
          custom_fields?: Array<{ key: string; text?: { value?: string } }>;
        };

        // Acting class registration
        if (session.metadata?.type === "acting_class" && session.metadata?.date_id) {
          const dateId = Number(session.metadata.date_id);
          const custEmail = session.customer_details?.email ?? session.customer_email ?? "";
          const custName = session.customer_details?.name ??
            session.custom_fields?.find(f => f.key === "full_name")?.text?.value ?? null;
          await query(
            `UPDATE acting_class_registrations
             SET status = 'confirmed', customer_email = $1, customer_name = COALESCE($2, customer_name)
             WHERE stripe_session_id = $3`,
            [custEmail, custName, session.id]
          );
          // Decrement shared session pool (primary) and individual date as fallback
          await query(
            `UPDATE acting_class_sessions s
             SET spots_remaining = GREATEST(s.spots_remaining - 1, 0), updated_at = NOW()
             FROM acting_class_dates d
             WHERE d.id = $1 AND d.session_id = s.id`,
            [dateId]
          );
          await query(
            `UPDATE acting_class_dates SET spots_remaining = GREATEST(spots_remaining - 1, 0)
             WHERE id = $1`,
            [dateId]
          );

          // Fetch full registration details for emails
          const regDetails = await query<{
            customer_email: string; customer_name: string | null;
            package_name: string; class_date: string; class_time: string; price_cents: number;
          }>(
            `SELECT r.customer_email, r.customer_name, p.name AS package_name,
                    d.date AS class_date, d.time AS class_time, p.price_cents
             FROM acting_class_registrations r
             JOIN acting_class_dates d ON d.id = r.date_id
             JOIN acting_class_packages p ON p.id = d.package_id
             WHERE r.stripe_session_id = $1`,
            [session.id]
          );
          if (regDetails.rows[0]) {
            const reg = regDetails.rows[0];
            const dateStr = new Date(reg.class_date.slice(0, 10) + "T12:00:00")
              .toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
            const price = `$${(reg.price_cents / 100).toFixed(2)}`;
            await Promise.all([
              sendClassRegistrationConfirmation(
                reg.customer_email, reg.customer_name ?? "", reg.package_name,
                dateStr, reg.class_time, price
              ),
              notifyAdminClassRegistration(
                reg.customer_email, reg.customer_name ?? "", reg.package_name,
                dateStr, reg.class_time, price
              ),
            ]);
          }
          break;
        }

        if (!session.subscription) break;
        const userId = await findUserIdForSubscription(
          session.metadata?.user_id,
          session.customer_details?.email ?? session.customer_email
        );
        if (!userId) {
          console.warn(`[stripe-webhook] no app account for checkout ${session.id}; hourly sync will retry`);
          break;
        }

        const sub = await stripe.subscriptions.retrieve(session.subscription as string);
        const plan = subscriptionPlan(sub);
        const period = await saveSubscriptionFromStripe(userId, sub);
        const periodEnd = new Date(period.end + "T12:00:00Z");

        await query(
          `UPDATE subscription_attempts SET status = 'completed', completed_at = NOW()
           WHERE stripe_session_id = $1`,
          [session.id]
        );

        // Send subscription confirmation + admin alert
        const userRow = await query<{ email: string; display_name: string | null }>(
          "SELECT email, display_name FROM users WHERE id = $1",
          [userId]
        );
        if (userRow.rows[0]) {
          const { email: userEmail, display_name } = userRow.rows[0];
          const firstName = display_name?.split(" ")[0] ?? "";
          const amount = plan === "yearly" ? "$24.99/year" : "$4.99/month";
          const renewDate = periodEnd.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
          email.sendSubscriptionConfirmationEmail(userEmail, firstName, plan, amount, renewDate).catch(() => {});
          if (sub.status === "trialing") {
            email.notifyAdmin(`Free trial started: ${userEmail}`, "FREE TRIAL", "New free trial started", [
              ["Email", userEmail],
              ["Name", display_name],
              ["Plan after trial", `${plan === "yearly" ? "Annual" : "Monthly"} — ${amount}`],
              ["First charge", renewDate],
            ]).catch(() => {});
          } else {
            email.notifyAdminNewSubscription(userEmail, plan, amount).catch(() => {});
          }
        }
        break;
      }

      case "customer.subscription.trial_will_end": {
        const sub = event.data.object as Stripe.Subscription;
        const userEmail = await emailForStripeCustomer(sub.customer);
        email.notifyAdmin(`Trial ending soon: ${userEmail}`, "TRIAL ENDING", "Free trial ends in 3 days", [
          ["Email", userEmail],
          ["Plan", subscriptionPlan(sub) === "yearly" ? "Annual" : "Monthly"],
          ["Trial ends", sub.trial_end ? fmtLongDate(sub.trial_end) : null],
        ]).catch(() => {});
        break;
      }

      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        // Record the refund for the ledger; it is deducted in the month it happened.
        await enrichPayments(25);
        await syncRefundsForCharge(charge.id);
        const userEmail = charge.billing_details?.email ?? (charge.customer ? await emailForStripeCustomer(charge.customer) : null);
        email.notifyAdmin(`Refund issued: ${userEmail ?? "customer"}`, "REFUND", "Refund issued", [
          ["Email", userEmail],
          ["Refunded", `$${(charge.amount_refunded / 100).toFixed(2)} of $${(charge.amount / 100).toFixed(2)}`],
        ], "warning").catch(() => {});
        break;
      }

      case "charge.dispute.created": {
        const dispute = event.data.object as Stripe.Dispute;
        email.notifyAdmin("Payment disputed (chargeback)", "DISPUTE", "A customer disputed a payment", [
          ["Amount", `$${(dispute.amount / 100).toFixed(2)}`],
          ["Reason", dispute.reason],
          ["Respond by", dispute.evidence_details?.due_by ? fmtLongDate(dispute.evidence_details.due_by) : null],
        ], "warning").catch(() => {});
        break;
      }

      case "customer.subscription.updated": {
        // Stores Stripe's real status; access is decided by subscriptionGrantsAccess().
        const sub = event.data.object as Stripe.Subscription;
        const existing = await query<{ user_id: number }>(
          "SELECT user_id FROM subscriptions WHERE stripe_subscription_id = $1 LIMIT 1",
          [sub.id]
        );
        const userId = existing.rows[0]?.user_id ?? Number(sub.metadata?.user_id);
        if (userId) await saveSubscriptionFromStripe(userId, sub);

        const prev = (event.data as { previous_attributes?: Partial<Stripe.Subscription> }).previous_attributes ?? {};
        if ("cancel_at_period_end" in prev && prev.cancel_at_period_end !== sub.cancel_at_period_end) {
          const userEmail = await emailForStripeCustomer(sub.customer);
          const endsOn = fmtLongDate(Number(subscriptionPeriodEndSec(sub)));
          if (sub.cancel_at_period_end) {
            email.notifyAdmin(`Cancellation scheduled: ${userEmail}`, "CANCEL SCHEDULED", "Member turned off auto-renew", [
              ["Email", userEmail],
              ["Access ends", endsOn],
            ]).catch(() => {});
          } else {
            email.notifyAdmin(`Cancellation undone: ${userEmail}`, "RENEWAL ON", "Member turned auto-renew back on", [
              ["Email", userEmail],
              ["Next charge", endsOn],
            ]).catch(() => {});
          }
        }
        if ("items" in prev) {
          const userEmail = await emailForStripeCustomer(sub.customer);
          email.notifyAdmin(`Plan changed: ${userEmail}`, "PLAN CHANGE", "Member changed plans", [
            ["Email", userEmail],
            ["New plan", subscriptionPlan(sub) === "yearly" ? "Annual" : "Monthly"],
          ]).catch(() => {});
        }
        break;
      }

      case "customer.subscription.deleted": {
        const sub = event.data.object as unknown as Stripe.Subscription & { current_period_end: number };
        const result = await query<{ user_id: number; period_end_date: string }>(
          `UPDATE subscriptions SET status = 'canceled', ended_at = NOW(),
             canceled_at = COALESCE(canceled_at, NOW()), cancel_at_period_end = false, updated_at = NOW()
           WHERE stripe_subscription_id = $1 RETURNING user_id, period_end_date`,
          [sub.id]
        );
        if (result.rows[0]) {
          await invalidateCache(`subscription:${result.rows[0].user_id}`);
          const userRow = await query<{ email: string; display_name: string | null }>(
            "SELECT email, display_name FROM users WHERE id = $1",
            [result.rows[0].user_id]
          );
          if (userRow.rows[0]) {
            const { email: userEmail, display_name } = userRow.rows[0];
            const firstName = display_name?.split(" ")[0] ?? "";
            const accessUntil = result.rows[0].period_end_date
              ? new Date(result.rows[0].period_end_date).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
              : "the end of your billing period";
            email.sendCancellationEmail(userEmail, firstName, accessUntil).catch(() => {});
            email.notifyAdminCancellation(userEmail).catch(() => {});
          }
        }
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object as unknown as { subscription?: string | null; parent?: { subscription_details?: { subscription?: string | null } } };
        const subId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription ?? null;
        if (!subId) break;
        const result = await query<{ user_id: number }>(
          `UPDATE subscriptions SET status = 'past_due', updated_at = NOW()
           WHERE stripe_subscription_id = $1 RETURNING user_id`,
          [subId]
        );
        if (result.rows[0]) {
          await invalidateCache(`subscription:${result.rows[0].user_id}`);
          const userRow = await query<{ email: string; display_name: string | null }>(
            "SELECT email, display_name FROM users WHERE id = $1",
            [result.rows[0].user_id]
          );
          if (userRow.rows[0]) {
            const { email: userEmail, display_name } = userRow.rows[0];
            const firstName = display_name?.split(" ")[0] ?? "";
            email.sendPaymentFailedEmail(userEmail, firstName).catch(() => {});
            email.notifyAdminPaymentFailed(userEmail).catch(() => {});
          }
        }
        break;
      }

      case "invoice.payment_succeeded": {
        const invoice = event.data.object as unknown as {
          subscription?: string | null;
          amount_paid?: number;
          currency?: string;
          billing_reason?: string;
          parent?: { subscription_details?: { subscription?: string | null } };
        };
        await recordPayment(event.data.object as Stripe.Invoice);
        // Only send receipt on renewals (not the initial checkout — that gets the confirmation email)
        if (invoice.billing_reason === "subscription_create") break;
        const subId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription ?? null;
        if (!subId) break;
        const subRow = await query<{ user_id: number; plan: string; period_end_date: string }>(
          "SELECT user_id, plan, period_end_date FROM subscriptions WHERE stripe_subscription_id = $1",
          [subId]
        );
        if (subRow.rows[0]) {
          const userRow = await query<{ email: string; display_name: string | null }>(
            "SELECT email, display_name FROM users WHERE id = $1",
            [subRow.rows[0].user_id]
          );
          if (userRow.rows[0]) {
            const { email: userEmail, display_name } = userRow.rows[0];
            const firstName = display_name?.split(" ")[0] ?? "";
            const plan = subRow.rows[0].plan as "monthly" | "yearly";
            const amountNum = (invoice.amount_paid ?? 0) / 100;
            const currency = (invoice.currency ?? "usd").toUpperCase();
            const amount = `$${amountNum.toFixed(2)} ${currency}`;
            const nextDate = subRow.rows[0].period_end_date
              ? new Date(subRow.rows[0].period_end_date).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
              : "—";
            email.sendPaymentReceiptEmail(userEmail, firstName, plan, amount, nextDate).catch(() => {});

            if ((invoice.amount_paid ?? 0) > 0) {
              // The first paid invoice right after a trial means the trial converted.
              const sub = await stripe.subscriptions.retrieve(subId);
              const createdSec = (invoice as { created?: number }).created ?? Math.floor(Date.now() / 1000);
              // Bonus free months from Email Station also use a Stripe trial; those are renewals, not conversions.
              const converted = !!sub.trial_end && Math.abs(createdSec - sub.trial_end) < 2 * 86_400
                && sub.metadata?.bonus_month_granted !== "true";
              email.notifyAdmin(
                converted ? `Trial converted to paid: ${userEmail}` : `Payment received: ${userEmail}`,
                converted ? "TRIAL CONVERTED" : "RENEWAL",
                converted ? "Free trial turned into a paid membership" : "Membership renewed",
                [
                  ["Email", userEmail],
                  ["Plan", plan === "yearly" ? "Annual" : "Monthly"],
                  ["Amount", amount],
                  ["Next charge", nextDate],
                ]
              ).catch(() => {});
            }
          }
        }
        break;
      }
    }
  } catch (err) {
    console.error("Stripe webhook handler error:", err);
    // Forget the event and fail so Stripe retries the delivery.
    await query("DELETE FROM stripe_events WHERE id = $1", [event.id]).catch(() => {});
    return c.json({ error: "Webhook handler failed" }, 500);
  }

  return c.json({ received: true });
});

// ─── Public Routes ───────────────────────────────────────────────────────────

app.get("/api/categories", async (c) => {
  const result = await query(
    "SELECT * FROM categories ORDER BY sort_order ASC, name ASC"
  );
  return c.json(result.rows);
});

app.get("/api/carousel", async (c) => {
  const result = await query(
    "SELECT * FROM carousel_items WHERE is_active = true ORDER BY display_order ASC"
  );
  return c.json(result.rows);
});

app.get("/api/browse-data", async (c) => {
  try {
    // Static data (categories+videos, series, carousel) cached 5 minutes
    const staticData = await getCached("browse-data", 300, async () => {
      const [videos, comingSoon, series, categories, carousel] = await Promise.all([
        query(
          `SELECT v.*, s.title as series_title
           FROM videos v
           LEFT JOIN series s ON v.series_id = s.id
           WHERE v.is_published = true
             AND (v.release_date IS NULL OR v.release_date <= CURRENT_DATE)
           ORDER BY v.release_date DESC NULLS LAST, v.created_at DESC`
        ),
        query(
          `SELECT v.*, s.title as series_title
           FROM videos v
           LEFT JOIN series s ON v.series_id = s.id
           WHERE v.is_published = true
             AND v.release_date > CURRENT_DATE
           ORDER BY v.release_date ASC`
        ),
        query(`SELECT * FROM series ORDER BY created_at DESC`),
        query(`SELECT id, name, slug FROM categories ORDER BY sort_order ASC, name ASC`)
          .catch(() => ({ rows: [] as { id: number; name: string; slug: string }[] })),
        query(`SELECT * FROM carousel_items WHERE is_active = true ORDER BY display_order ASC`)
          .catch(() => ({ rows: [] })),
      ]);

      const allVideos = videos.rows as Record<string, unknown>[];
      const categoriesWithVideos = (categories.rows as { id: number; name: string; slug: string }[]).map(cat => ({
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
        videos: allVideos.filter(v => v.category_id === cat.id).map(formatVideoForBrowse),
      }));

      const IMAGE_FIELDS_VIDEO = ["thumbnail_url", "hero_image_url", "carousel_image_url"];
      const IMAGE_FIELDS_SERIES = ["cover_image_url", "carousel_image_url", "hero_image_url"];
      const IMAGE_FIELDS_CAROUSEL = ["image_url"];

      return {
        videos: allVideos.map(v => proxyImages(v as Record<string, unknown>, IMAGE_FIELDS_VIDEO)),
        coming_soon: (comingSoon.rows as Record<string, unknown>[]).map(v => proxyImages(v, IMAGE_FIELDS_VIDEO)),
        categories: categoriesWithVideos,
        series: (series.rows as Record<string, unknown>[]).map(s => proxyImages(s, IMAGE_FIELDS_SERIES)),
        carousel: (carousel.rows as Record<string, unknown>[]).map(c => proxyImages(c, IMAGE_FIELDS_CAROUSEL)),
      };
    });

    // continue_watching — user-specific, fetched per request
    let continueWatching: unknown[] = [];
    const authHeader = c.req.header("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      try {
        const { verifyToken } = await import("@clerk/backend");
        const verified = await verifyToken(authHeader.slice(7), { secretKey: process.env.CLERK_SECRET_KEY! });
        const userResult = await query<{ id: number }>(
          "SELECT id FROM users WHERE clerk_user_id = $1",
          [verified.sub]
        );
        if (userResult.rows[0]) {
          const historyResult = await query(
            `SELECT v.id, v.title, v.thumbnail_url, v.content_rating, v.mux_duration,
                    v.mux_playback_id, v.is_free, v.series_id,
                    ph.last_position_seconds
             FROM playback_history ph
             JOIN videos v ON ph.video_id = v.id
             WHERE ph.user_id = $1 AND v.is_published = true AND ph.completed = false
             ORDER BY ph.updated_at DESC
             LIMIT 20`,
            [userResult.rows[0].id]
          );
          continueWatching = (historyResult.rows as Record<string, unknown>[]).map(v => ({
            ...formatVideoForBrowse(v),
            last_position_seconds: v.last_position_seconds,
          }));
        }
      } catch { /* unauthenticated or expired token — return empty */ }
    }

    return c.json({ continue_watching: continueWatching, ...staticData });
  } catch (err) {
    console.error("browse-data error:", err);
    return c.json({ continue_watching: [], videos: [], categories: [], series: [], carousel: [] });
  }
});

app.get("/api/series/:id", async (c) => {
  const id = c.req.param("id");
  const isSlug = isNaN(Number(id));
  const result = await query(
    `SELECT s.*, c.name as category_name
     FROM series s LEFT JOIN categories c ON s.category_id = c.id
     WHERE ${isSlug ? "s.slug = $1" : "s.id = $1"}`,
    [isSlug ? id : Number(id)]
  );
  if (!result.rows.length) return c.json({ error: "Not found" }, 404);
  return c.json(proxyImages(result.rows[0] as Record<string, unknown>, ["cover_image_url", "carousel_image_url", "hero_image_url"]));
});

app.get("/api/series/:id/episodes", async (c) => {
  const id = c.req.param("id");
  const isSlug = isNaN(Number(id));
  const seriesResult = await query(
    `SELECT id FROM series WHERE ${isSlug ? "slug = $1" : "id = $1"}`,
    [isSlug ? id : Number(id)]
  );
  if (!seriesResult.rows.length) return c.json({ error: "Not found" }, 404);

  const seriesId = seriesResult.rows[0].id;
  const result = await query(
    `SELECT * FROM videos
     WHERE series_id = $1 AND is_published = true
     ORDER BY season_number ASC NULLS LAST, episode_number ASC NULLS LAST, release_date ASC NULLS LAST`,
    [seriesId]
  );
  return c.json((result.rows as Record<string, unknown>[]).map(v => proxyImages(v, ["thumbnail_url", "hero_image_url", "carousel_image_url"])));
});

app.get("/api/watch/:id", async (c) => {
  const id = c.req.param("id");
  const isSlug = isNaN(Number(id));
  const videoResult = await query(
    `SELECT v.*, s.title as series_title, s.slug as series_slug
     FROM videos v
     LEFT JOIN series s ON v.series_id = s.id
     WHERE ${isSlug ? "v.slug = $1" : "v.id = $1"}`,
    [isSlug ? id : Number(id)]
  );

  if (!videoResult.rows.length) return c.json({ error: "Not found" }, 404);
  const video = videoResult.rows[0];

  const viewer = await getOptionalUser(c);
  const isStaff = viewer?.role === "admin" || viewer?.role === "creator";
  if (!video.is_published && !isStaff) return c.json({ error: "Not found" }, 404);

  const canWatch = video.is_free || (await userHasAccess(viewer));
  if (!canWatch) video.mux_playback_id = null;

  let nextEpisode = null;
  if (video.series_id && video.episode_number) {
    const nextResult = await query(
      `SELECT * FROM videos
       WHERE series_id = $1 AND is_published = true
         AND (season_number = $2 AND episode_number > $3
              OR season_number > $2)
       ORDER BY season_number ASC, episode_number ASC
       LIMIT 1`,
      [video.series_id, video.season_number ?? 1, video.episode_number]
    );
    nextEpisode = nextResult.rows[0] || null;
  }

  return c.json({ video, nextEpisode, can_watch: canWatch });
});

app.get("/api/public/cover-art", async (c) => {
  const result = await query(
    `SELECT id, title, thumbnail_url, content_type FROM videos
     WHERE is_published = true AND thumbnail_url IS NOT NULL
     LIMIT 50`
  );
  return c.json(result.rows);
});

app.get("/api/promo-popup", async (c) => {
  const data = await getCached("promo-popup", 30, async () => {
    const result = await query(
      `SELECT *, COALESCE(frequency, 'once_per_day') as frequency FROM promo_popups
       WHERE is_active = true
         AND (start_date IS NULL OR start_date <= CURRENT_DATE)
         AND (end_date IS NULL OR end_date >= CURRENT_DATE)
       ORDER BY created_at DESC LIMIT 1`
    );
    const row = result.rows[0];
    if (!row) return null;
    // Use proxy path instead of a signed URL so the link never expires in cache
    if (row.image_key) {
      row.image_url = `/api/images/${encodeURIComponent(row.image_key)}?v=${STORAGE_VERSION}`;
    }
    return row;
  });
  return c.json(data);
});

app.get("/api/images/*", async (c) => {
  const raw = c.req.path.slice("/api/images/".length);
  if (!raw) {
    c.header("Cache-Control", "no-store");
    return c.json({ error: "No key" }, 400);
  }
  const key = decodeURIComponent(raw);
  // Tax forms hold SSNs/EINs: never reachable through the public proxy.
  if (key.replace(/^\/+/, "").startsWith(TAX_FORM_PREFIX)) {
    c.header("Cache-Control", "no-store");
    return c.json({ error: "Not found" }, 404);
  }
  try {
    const url = await getSignedDownloadUrl(key);
    // Allow the browser to cache this redirect slightly under the signed URL's 1-hour TTL
    c.header("Cache-Control", "private, max-age=3300");
    // Range requests: the client follows the redirect and sends Range directly to storage,
    // which supports it natively. Signal that to clients.
    c.header("Accept-Ranges", "bytes");
    return c.redirect(url, 302);
  } catch (err) {
    logStorageError(err);
    c.header("Cache-Control", "no-store");
    const e = err as Record<string, unknown>;
    const status = (e?.$metadata as Record<string, unknown>)?.httpStatusCode ?? (e?.statusCode);
    if (status === 403 || (e?.name as string) === "AccessDenied") {
      return c.json({ error: "Storage credentials error" }, 502);
    }
    return c.json({ error: "Not found" }, 404);
  }
});

app.get("/api/brand-assets/public", async (c) => {
  const assets: Record<string, string> = {};

  // First, pull anything uploaded directly to the brand/ folder in storage
  // (files uploaded via Railway UI won't have DB records)
  try {
    const storageFiles = await listFiles("brand/");
    for (const f of storageFiles) {
      if (f.name) assets[f.name] = `/api/images/${f.key}?v=${STORAGE_VERSION}`;
    }
  } catch { /* storage unavailable — continue */ }

  // DB records override storage so renamed assets take precedence
  const result = await query("SELECT name, file_key FROM brand_assets ORDER BY created_at ASC");
  for (const row of result.rows) {
    assets[row.name] = `/api/images/${row.file_key}?v=${STORAGE_VERSION}`;
  }

  return c.json(assets);
});

// Old share-image address, kept for links already shared; the image now ships as a static file.
app.get("/api/og-image", (c) => c.redirect("/og-image.jpg", 301));

app.post("/api/contest", async (c) => {
  const body = await c.req.json<{
    film_title: string;
    runtime: string;
    genre: string;
    viewing_link: string;
    password?: string;
    trailer_link?: string;
    director_name: string;
    email: string;
  }>();

  await query(
    `INSERT INTO contest_submissions (film_title, runtime, genre, viewing_link, password, trailer_link, director_name, email)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      body.film_title,
      body.runtime,
      body.genre,
      body.viewing_link,
      body.password || null,
      body.trailer_link || null,
      body.director_name,
      body.email,
    ]
  );

  email.notifyAdminContestEntry(body.email, body.director_name).catch(() => {});

  return c.json({ success: true });
});

// ─── Authenticated Routes ────────────────────────────────────────────────────

app.get("/api/users/me", clerkAuth, async (c) => {
  const user = c.get("user");
  const sub = await query(
    "SELECT plan, status, period_end_date FROM subscriptions WHERE user_id = $1",
    [user.id]
  );
  return c.json({ ...user, subscription: sub.rows[0] || null });
});

app.put("/api/users/profile", clerkAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ display_name?: string }>();
  await query(
    "UPDATE users SET display_name = $2, updated_at = NOW() WHERE id = $1",
    [user.id, body.display_name]
  );
  await invalidateCache(`user:${user.clerk_user_id}`);
  return c.json({ success: true });
});

app.post("/api/users/profile-picture", clerkAuth, async (c) => {
  const user = c.get("user");
  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  if (!file) return c.json({ error: "No file" }, 400);

  const buffer = Buffer.from(await file.arrayBuffer());
  const key = await uploadFile(buffer, file.name, file.type, "avatars");
  const url = getPublicUrl(key);

  await query(
    "UPDATE users SET avatar_url = $2, updated_at = NOW() WHERE id = $1",
    [user.id, url]
  );
  await invalidateCache(`user:${user.clerk_user_id}`);
  return c.json({ url });
});

app.delete("/api/users/delete-account", clerkAuth, async (c) => {
  const user = c.get("user");

  const sub = await query(
    "SELECT stripe_subscription_id, stripe_customer_id FROM subscriptions WHERE user_id = $1",
    [user.id]
  );

  if (sub.rows[0]?.stripe_subscription_id) {
    try {
      await stripe.subscriptions.cancel(sub.rows[0].stripe_subscription_id);
    } catch {
      // ignore
    }
  }

  await recordAccountDeletion(user.id, "self");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM watchlist WHERE user_id = $1", [user.id]);
    await client.query("DELETE FROM playback_history WHERE user_id = $1", [user.id]);
    await client.query("DELETE FROM subscriptions WHERE user_id = $1", [user.id]);
    await client.query("DELETE FROM users WHERE id = $1", [user.id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  email.notifyAdmin(`Account deleted: ${user.email}`, "ACCOUNT DELETED", "A member deleted their account", [
    ["Email", user.email],
    ["Name", user.display_name],
    ["Had subscription", sub.rows[0]?.stripe_subscription_id ? "Yes (canceled in Stripe)" : "No"],
  ], "warning").catch(() => {});

  try {
    await clerk.users.deleteUser(user.clerk_user_id);
  } catch {
    // ignore
  }

  await invalidateCache(`user:${user.clerk_user_id}`);
  await invalidateCache(`subscription:${user.id}`);
  return c.json({ success: true });
});

// Watchlist
app.get("/api/watchlist", clerkAuth, async (c) => {
  const user = c.get("user");
  const result = await query(
    `SELECT v.id, v.title, v.slug, v.thumbnail_url, v.mux_playback_id, v.is_free,
            v.content_type, v.series_id, v.episode_number, v.season_number,
            w.created_at as added_at
     FROM watchlist w JOIN videos v ON w.video_id = v.id
     WHERE w.user_id = $1
     ORDER BY w.created_at DESC`,
    [user.id]
  );
  return c.json(result.rows);
});

app.post("/api/watchlist", clerkAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ video_id: number }>();
  await query(
    "INSERT INTO watchlist (user_id, video_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [user.id, body.video_id]
  );
  return c.json({ success: true });
});

app.delete("/api/watchlist/:videoId", clerkAuth, async (c) => {
  const user = c.get("user");
  const videoId = Number(c.req.param("videoId"));
  await query("DELETE FROM watchlist WHERE user_id = $1 AND video_id = $2", [
    user.id,
    videoId,
  ]);
  return c.json({ success: true });
});

// Playback History
app.get("/api/playback-history", clerkAuth, async (c) => {
  const user = c.get("user");
  const result = await query(
    `SELECT ph.video_id AS id, ph.video_id, ph.last_position_seconds, ph.completed,
            v.title, v.thumbnail_url, v.mux_playback_id, v.mux_duration, v.series_id, v.slug,
            v.episode_number, v.season_number
     FROM playback_history ph JOIN videos v ON ph.video_id = v.id
     WHERE ph.user_id = $1 AND ph.completed = false AND ph.last_position_seconds > 5
     ORDER BY ph.updated_at DESC
     LIMIT 20`,
    [user.id]
  );
  return c.json(result.rows);
});

app.post("/api/playback-history", clerkAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{
    video_id: number;
    last_position_seconds: number;
    completed?: boolean;
    mux_duration?: number;
    session_id?: string;
    segment_start?: number;
  }>();

  // Qualified viewing for the filmmaker revenue pool (paying viewers, 3-minute minimum, no rewatches).
  if (typeof body.session_id === "string" && typeof body.segment_start === "number") {
    await recordQualifiedViewing({
      userId: user.id,
      videoId: Number(body.video_id),
      sessionId: body.session_id.slice(0, 64),
      segmentStart: body.segment_start,
      segmentEnd: Number(body.last_position_seconds),
      durationSeconds: body.mux_duration,
    }).catch((err) => console.error("qualified viewing record failed:", err));
  }

  // Count real viewing time: forward progress since the previous save, if that save was recent.
  // Seeks and resumed sessions add nothing; the player saves about every 15 seconds.
  const prev = await query<{ last_position_seconds: number; last_watched_at: string | null }>(
    "SELECT last_position_seconds, last_watched_at FROM playback_history WHERE user_id = $1 AND video_id = $2",
    [user.id, body.video_id]
  );
  const prevRow = prev.rows[0];
  if (prevRow?.last_watched_at) {
    const sinceLastSave = (Date.now() - new Date(prevRow.last_watched_at).getTime()) / 1000;
    const progressed = Number(body.last_position_seconds) - Number(prevRow.last_position_seconds);
    if (progressed > 0 && sinceLastSave <= 120 && progressed <= sinceLastSave + 5) {
      await query(
        `INSERT INTO watch_daily (user_id, video_id, day, seconds) VALUES ($1, $2, CURRENT_DATE, $3)
         ON CONFLICT (user_id, video_id, day) DO UPDATE SET seconds = watch_daily.seconds + EXCLUDED.seconds`,
        [user.id, body.video_id, progressed]
      ).catch((err) => console.error("watch_daily insert failed:", err));
    }
  }

  await query(
    `INSERT INTO playback_history (user_id, video_id, last_position_seconds, completed, last_watched_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id, video_id) DO UPDATE SET
       last_position_seconds = $3, completed = $4, updated_at = NOW(), last_watched_at = NOW()`,
    [user.id, body.video_id, body.last_position_seconds, body.completed ?? false]
  );

  // Backfill mux_duration on the video record if the player reported it and it was missing
  if (body.mux_duration && body.mux_duration > 0) {
    await query(
      `UPDATE videos SET mux_duration = $1 WHERE id = $2 AND (mux_duration IS NULL OR mux_duration = 0)`,
      [body.mux_duration, body.video_id]
    );
  }

  return c.json({ success: true });
});

// Billing
app.get("/api/billing/subscription", clerkAuth, async (c) => {
  const user = c.get("user");
  if (user.role === "admin" || user.role === "creator") {
    return c.json({ plan: "yearly", status: "active", period_end_date: "2099-12-31" });
  }
  const data = await getCached(`subscription:${user.id}`, 120, async () => {
    const result = await query(
      "SELECT * FROM subscriptions WHERE user_id = $1",
      [user.id]
    );
    return result.rows[0] || null;
  });
  return c.json(data);
});

// One trial per person: anyone who has ever had a Stripe subscription pays from day one.
async function isTrialEligible(userId: number): Promise<boolean> {
  if (!isTrialPromoActive()) return false;
  const prior = await query(
    `SELECT 1 FROM subscriptions WHERE user_id = $1 AND ${HAD_SERVICE_SQL} LIMIT 1`,
    [userId]
  );
  return prior.rows.length === 0;
}

app.get("/api/billing/offer", async (c) => {
  const viewer = await getOptionalUser(c);
  const eligible = viewer ? await isTrialEligible(viewer.id) : isTrialPromoActive();
  return c.json({
    trial_days: eligible ? TRIAL_DAYS : 0,
    promo_ends_at: TRIAL_PROMO_ENDS_AT.toISOString(),
  });
});

app.post("/api/billing/create-checkout-session", clerkAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ billingPeriod: "monthly" | "yearly" }>();

  const existing = await query(
    "SELECT stripe_customer_id FROM subscriptions WHERE user_id = $1",
    [user.id]
  );
  const customerId = existing.rows[0]?.stripe_customer_id;
  const withTrial = await isTrialEligible(user.id);

  // Track attempt
  await query(
    `INSERT INTO subscription_attempts (user_id, email, billing_period, status, checkout_started_at)
     VALUES ($1, $2, $3, 'started', NOW())`,
    [user.id, user.email, body.billingPeriod]
  );

  try {
    const url = await createCheckoutSession(
      user.id,
      user.email,
      body.billingPeriod,
      customerId,
      withTrial
    );
    return c.json({ url });
  } catch (err: any) {
    console.error("Stripe checkout error:", err);
    return c.json({ error: err?.message ?? "Payment service unavailable. Please try again." }, 502);
  }
});

app.post("/api/billing/create-portal-session", clerkAuth, async (c) => {
  const user = c.get("user");
  const sub = await query(
    "SELECT stripe_customer_id FROM subscriptions WHERE user_id = $1",
    [user.id]
  );

  if (!sub.rows[0]?.stripe_customer_id) {
    return c.json({ error: "No active subscription" }, 400);
  }

  try {
    const url = await createPortalSession(sub.rows[0].stripe_customer_id);
    return c.json({ url });
  } catch (err: any) {
    console.error("Stripe portal error:", err);
    return c.json({ error: err?.message ?? "Payment service unavailable. Please try again." }, 502);
  }
});

// ─── Admin Routes ────────────────────────────────────────────────────────────

// Videos
app.get("/api/admin/videos", clerkAuth, adminAuth, async (c) => {
  try {
    const result = await query(
      `SELECT v.*, s.title as series_title
       FROM videos v
       LEFT JOIN series s ON v.series_id = s.id
       ORDER BY v.created_at DESC`
    );
    return c.json(result.rows);
  } catch (err) {
    console.error("GET /api/admin/videos error:", err);
    return c.json([]);
  }
});

app.post("/api/admin/videos", clerkAuth, adminAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<Record<string, unknown>>();
  try {
    const result = await query(
      `INSERT INTO videos (title, slug, description, content_type, mux_asset_id, mux_playback_id,
        mux_duration, thumbnail_url, hero_image_url, carousel_image_url, category_id, series_id,
        episode_number, season_number, is_published, is_free, subtitles_enabled, release_date,
        intro_start_seconds, intro_end_seconds, content_rating, genre, "cast", director,
        created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
       RETURNING *`,
      [
        body.title, body.slug || null, body.description || null, body.content_type ?? "movie",
        body.mux_asset_id || null, body.mux_playback_id || null, body.mux_duration || null,
        body.thumbnail_url || null, body.hero_image_url || null, body.carousel_image_url || null,
        body.category_id || null, body.series_id || null, body.episode_number || null, body.season_number || null,
        body.is_published ?? false, body.is_free ?? false, body.subtitles_enabled ?? true, body.release_date || null,
        body.intro_start_seconds || null, body.intro_end_seconds || null, body.content_rating || null,
        body.genre || null, body.cast || null, body.director || null, user.id,
      ]
    );
    await invalidateCache("browse-data");
    return c.json(result.rows[0], 201);
  } catch (err) {
    console.error("POST /api/admin/videos error:", err);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.put("/api/admin/videos/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<Record<string, unknown>>();
  try {
    const result = await query(
      `UPDATE videos SET title=$1, slug=$2, description=$3, content_type=$4, mux_asset_id=$5,
        mux_playback_id=$6, mux_duration=$7, thumbnail_url=$8, hero_image_url=$9,
        carousel_image_url=$10, category_id=$11, series_id=$12, episode_number=$13,
        season_number=$14, is_published=$15, is_free=$16, subtitles_enabled=$17, release_date=$18,
        intro_start_seconds=$19, intro_end_seconds=$20, content_rating=$21,
        genre=$22, "cast"=$23, director=$24, updated_at=NOW()
       WHERE id=$25 RETURNING *`,
      [
        body.title, body.slug || null, body.description || null, body.content_type,
        body.mux_asset_id || null, body.mux_playback_id || null, body.mux_duration || null,
        body.thumbnail_url || null, body.hero_image_url || null, body.carousel_image_url || null,
        body.category_id || null, body.series_id || null, body.episode_number || null, body.season_number || null,
        body.is_published ?? false, body.is_free ?? false, body.subtitles_enabled ?? true, body.release_date || null,
        body.intro_start_seconds || null, body.intro_end_seconds || null, body.content_rating || null,
        body.genre || null, body.cast || null, body.director || null, id,
      ]
    );
    await invalidateCache("browse-data");
    return c.json(result.rows[0]);
  } catch (err) {
    console.error("PUT /api/admin/videos error:", err);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.delete("/api/admin/videos/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await query("DELETE FROM videos WHERE id = $1", [id]);
  await invalidateCache("browse-data");
  return c.json({ success: true });
});

// Series
app.get("/api/admin/series", clerkAuth, adminAuth, async (c) => {
  try {
    const result = await query(
      `SELECT s.*,
       (SELECT COUNT(*) FROM videos v WHERE v.series_id = s.id) as episode_count
       FROM series s
       ORDER BY s.created_at DESC`
    );
    return c.json(result.rows);
  } catch (err) {
    console.error("GET /api/admin/series error:", err);
    return c.json([]);
  }
});

app.post("/api/admin/series", clerkAuth, adminAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<Record<string, unknown>>();
  try {
    const result = await query(
      `INSERT INTO series (title, slug, description, cover_image_url, carousel_image_url,
        hero_image_url, release_date, "cast", director, content_rating, category_id, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        body.title, body.slug || null, body.description || null, body.cover_image_url || null,
        body.carousel_image_url || null, body.hero_image_url || null, body.release_date || null,
        body.cast || null, body.director || null, body.content_rating || null,
        body.category_id || null, user.id,
      ]
    );
    await invalidateCache("browse-data");
    return c.json(result.rows[0], 201);
  } catch (err) {
    console.error("POST /api/admin/series error:", err);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.put("/api/admin/series/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<Record<string, unknown>>();
  try {
    const result = await query(
      `UPDATE series SET title=$1, slug=$2, description=$3, cover_image_url=$4,
        carousel_image_url=$5, hero_image_url=$6, release_date=$7, "cast"=$8,
        director=$9, content_rating=$10, category_id=$11, updated_at=NOW()
       WHERE id=$12 RETURNING *`,
      [
        body.title, body.slug || null, body.description || null, body.cover_image_url || null,
        body.carousel_image_url || null, body.hero_image_url || null, body.release_date || null,
        body.cast || null, body.director || null, body.content_rating || null,
        body.category_id || null, id,
      ]
    );
    await invalidateCache("browse-data");
    return c.json(result.rows[0]);
  } catch (err) {
    console.error("PUT /api/admin/series error:", err);
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.delete("/api/admin/series/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await query("DELETE FROM series WHERE id = $1", [id]);
  await invalidateCache("browse-data");
  return c.json({ success: true });
});

// Carousel
app.get("/api/admin/carousel", clerkAuth, adminAuth, async (c) => {
  const result = await query("SELECT * FROM carousel_items ORDER BY display_order ASC");
  return c.json(result.rows);
});

app.post("/api/admin/carousel", clerkAuth, adminAuth, async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  const result = await query(
    `INSERT INTO carousel_items (title, description, image_url, display_order, is_active, video_id, series_id, release_date, trailer_mux_playback_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [
      body.title, body.description, body.image_url, body.display_order ?? 0,
      body.is_active ?? true, body.video_id, body.series_id, body.release_date,
      body.trailer_mux_playback_id ?? null,
    ]
  );
  await invalidateCache("browse-data");
  return c.json(result.rows[0], 201);
});

app.put("/api/admin/carousel/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<Record<string, unknown>>();
  const result = await query(
    `UPDATE carousel_items SET title=$1, description=$2, image_url=$3, display_order=$4,
      is_active=$5, video_id=$6, series_id=$7, release_date=$8,
      trailer_mux_playback_id=$9, updated_at=NOW()
     WHERE id=$10 RETURNING *`,
    [
      body.title, body.description, body.image_url, body.display_order,
      body.is_active, body.video_id, body.series_id, body.release_date,
      body.trailer_mux_playback_id ?? null, id,
    ]
  );
  await invalidateCache("browse-data");
  return c.json(result.rows[0]);
});

app.delete("/api/admin/carousel/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await query("DELETE FROM carousel_items WHERE id = $1", [id]);
  await invalidateCache("browse-data");
  return c.json({ success: true });
});

// Brand Assets
app.get("/api/admin/brand-assets", clerkAuth, adminAuth, async (c) => {
  const dbResult = await query("SELECT * FROM brand_assets ORDER BY created_at DESC");
  const dbKeys = new Set(dbResult.rows.map((r: any) => r.file_key));

  // Also surface files in the brand/ folder that were uploaded directly to storage
  const storageRows: any[] = [];
  try {
    const storageFiles = await listFiles("brand/");
    for (const f of storageFiles) {
      if (!dbKeys.has(f.key) && f.name) {
        storageRows.push({
          id: `storage-${f.key}`,
          name: f.name,
          file_key: f.key,
          content_type: f.name.match(/\.png$/i) ? "image/png" : f.name.match(/\.jpe?g$/i) ? "image/jpeg" : "image/png",
          file_size: null,
          created_at: null,
          updated_at: null,
        });
      }
    }
  } catch { /* storage unavailable */ }

  return c.json([...storageRows, ...dbResult.rows]);
});

// Upload Image
app.post("/api/admin/upload-image", clerkAuth, adminAuth, async (c) => {
  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  const folder = (formData.get("folder") as string) || "images";
  if (!file) return c.json({ error: "No file" }, 400);

  const buffer = Buffer.from(await file.arrayBuffer());
  const key = await uploadFile(buffer, file.name, file.type, folder);
  // Always return proxy URL — works whether bucket is public or private
  const url = `/api/images/${key}`;

  if (folder === "brand") {
    const name = (formData.get("name") as string) || file.name;
    await query(
      `INSERT INTO brand_assets (name, file_key, content_type, file_size)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET file_key=$2, content_type=$3, file_size=$4, updated_at=NOW()`,
      [name, key, file.type, file.size]
    );
  }

  return c.json({ key, url });
});

// Subscribers
app.get("/api/admin/subscribers", clerkAuth, adminAuth, async (c) => {
  const result = await query(
    `SELECT * FROM (
       SELECT DISTINCT ON (u.id) u.id, u.email, u.display_name, u.avatar_url, u.created_at,
         s.plan, s.status, s.stripe_customer_id, s.stripe_subscription_id,
         s.period_start_date, s.period_end_date, s.cancel_at_period_end, s.trial_end
       FROM users u
       JOIN subscriptions s ON s.user_id = u.id
       ORDER BY u.id,
         (s.status IN ('active', 'trialing', 'past_due')) DESC,
         s.updated_at DESC
     ) latest
     ORDER BY created_at DESC`
  );
  return c.json(result.rows);
});

// Billing and bulk email are admin-only; adminAuth also admits creators.
const requireAdmin: MiddlewareHandler = async (c, next) => {
  if (c.get("user")?.role !== "admin") return c.json({ error: "Admins only" }, 403);
  await next();
};

// Connects a paying Stripe customer to an app account when their emails differ.
app.post("/api/admin/subscribers/link", clerkAuth, requireAdmin, async (c) => {
  const body = await c.req.json<{ app_email?: string; stripe_email?: string }>().catch(() => ({} as { app_email?: string; stripe_email?: string }));
  const appEmail = body.app_email?.trim();
  const stripeEmail = body.stripe_email?.trim();
  if (!appEmail || !stripeEmail) return c.json({ error: "Enter both the app account email and the Stripe email." }, 400);

  const userRow = await query<{ id: number }>(
    "SELECT id FROM users WHERE LOWER(email) = LOWER($1) ORDER BY id LIMIT 1",
    [appEmail]
  );
  const userId = userRow.rows[0]?.id;
  if (!userId) return c.json({ error: `No app account found for ${appEmail}.` }, 404);

  try {
    const customers = await stripe.customers.list({ email: stripeEmail, limit: 10 });
    let linked = 0;
    for (const customer of customers.data) {
      const subs = await stripe.subscriptions.list({ customer: customer.id, status: "all", limit: 20 });
      for (const sub of subs.data) {
        if (!["active", "trialing", "past_due"].includes(sub.status)) continue;
        const updated = await stripe.subscriptions.update(sub.id, {
          metadata: { ...sub.metadata, user_id: String(userId) },
        });
        await saveSubscriptionFromStripe(userId, updated);
        linked++;
      }
    }
    if (linked === 0) return c.json({ error: `No active Stripe subscription found for ${stripeEmail}.` }, 404);
    email.notifyAdmin(`Stripe customer linked: ${appEmail}`, "ACCOUNT LINKED", "Stripe customer linked to an app account", [
      ["App account", appEmail],
      ["Stripe email", stripeEmail],
      ["Subscriptions linked", linked],
      ["Linked by", c.get("user").email],
    ]).catch(() => {});
    return c.json({ linked });
  } catch (err) {
    console.error("[admin] link Stripe customer failed:", err);
    return c.json({ error: "Couldn't reach Stripe. Try again." }, 502);
  }
});

// Runs the Stripe sync on demand and reports exactly what happened.
app.post("/api/admin/stripe/sync", clerkAuth, requireAdmin, async (c) => {
  const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const [subscriptions, payments] = await Promise.all([
    syncStripeSubscriptions().catch((err) => ({ synced: 0, unmatched: 0, errors: [errorText(err)] })),
    syncStripePayments().catch((err) => ({ checked: 0, otherBusiness: 0, newlyRecorded: 0, totalRecorded: 0, errors: [errorText(err)] })),
  ]);
  return c.json({ subscriptions, payments });
});

// ─── Content acquisition: contracts and e-signature ─────────────────────────

const clientIp = (c: Context) => (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim() || null;

interface ContractInput {
  company_name?: string; contact_email?: string; contact_name?: string;
  revenue_share_percent?: number; effective_date?: string | null; term_years?: number;
  territory?: string; exclusivity?: string; governing_state?: string; payment_method?: string;
  minimum_payout_cents?: number;
}

function validateContractInput(b: ContractInput, requireLicensor: boolean): string | null {
  if (requireLicensor) {
    if (!b.contact_email?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.contact_email.trim())) return "Enter a valid contact email.";
  }
  if (b.revenue_share_percent !== undefined && !(b.revenue_share_percent > 0 && b.revenue_share_percent < 100)) {
    return "Revenue share must be between 1 and 99%.";
  }
  if (b.term_years !== undefined && !(Number.isInteger(b.term_years) && b.term_years >= 1 && b.term_years <= 10)) return "Term must be 1–10 years.";
  if (b.effective_date && !/^\d{4}-\d{2}-\d{2}$/.test(b.effective_date)) return "Effective date must look like 2026-12-01.";
  if (b.minimum_payout_cents !== undefined && !(b.minimum_payout_cents >= 0)) return "Minimum payout can't be negative.";
  return null;
}

async function loadContract(id: number): Promise<ContractRow | null> {
  const r = await query<ContractRow>(`${CONTRACT_SELECT} WHERE c.id = $1`, [id]);
  return r.rows[0] ?? null;
}

app.get("/api/admin/contracts", clerkAuth, requireAdmin, async (c) => {
  const r = await query<ContractRow>(`${CONTRACT_SELECT} ORDER BY c.created_at DESC`);
  return c.json(r.rows);
});

app.post("/api/admin/contracts", clerkAuth, requireAdmin, async (c) => {
  const b = await c.req.json<ContractInput>().catch(() => ({} as ContractInput));
  const invalid = validateContractInput(b, true);
  if (invalid) return c.json({ error: invalid }, 400);
  const licensor = await query<{ id: number }>(
    "INSERT INTO licensors (company_name, contact_email, contact_name) VALUES ($1, $2, $3) RETURNING id",
    [b.company_name?.trim() || null, b.contact_email!.trim().toLowerCase(), b.contact_name?.trim() || null]
  );
  const contract = await query<{ id: number }>(
    `INSERT INTO licensing_contracts (licensor_id, template_version, revenue_share_percent, effective_date, term_years,
       territory, exclusivity, governing_state, payment_method, minimum_payout_cents, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [licensor.rows[0].id, CONTRACT_TEMPLATE_VERSION, b.revenue_share_percent ?? 60, b.effective_date || null, b.term_years ?? 2,
      b.territory?.trim() || "Worldwide", b.exclusivity?.trim() || "Non-exclusive", b.governing_state?.trim() || "California",
      b.payment_method?.trim() || "ACH", b.minimum_payout_cents ?? 2500, c.get("user").email]
  );
  await logContractEvent(contract.rows[0].id, "created", c.get("user").email);
  return c.json({ id: contract.rows[0].id }, 201);
});

app.get("/api/admin/contracts/:id", clerkAuth, requireAdmin, async (c) => {
  const contract = await loadContract(Number(c.req.param("id")));
  if (!contract) return c.json({ error: "Not found" }, 404);
  const [events, signed] = await Promise.all([
    query("SELECT action, actor, details, ip, created_at FROM contract_events WHERE contract_id = $1 ORDER BY created_at DESC", [contract.id]),
    query<{ signed_html: string | null; signer_ip: string | null }>("SELECT signed_html, signer_ip FROM licensing_contracts WHERE id = $1", [contract.id]),
  ]);
  return c.json({
    contract,
    html: signed.rows[0]?.signed_html ?? renderContractHtml(contract),
    signerIp: signed.rows[0]?.signer_ip ?? null,
    events: events.rows,
  });
});

app.put("/api/admin/contracts/:id", clerkAuth, requireAdmin, async (c) => {
  const contract = await loadContract(Number(c.req.param("id")));
  if (!contract) return c.json({ error: "Not found" }, 404);
  if (contract.status === "signed" || contract.status === "void") return c.json({ error: "Signed or voided contracts can't be edited." }, 409);
  const b = await c.req.json<ContractInput>().catch(() => ({} as ContractInput));
  const invalid = validateContractInput(b, false);
  if (invalid) return c.json({ error: invalid }, 400);
  await query(
    `UPDATE licensors SET company_name = COALESCE($2, company_name), contact_email = COALESCE($3, contact_email),
       contact_name = COALESCE($4, contact_name), updated_at = NOW() WHERE id = $1`,
    [contract.licensor_id, b.company_name?.trim() || null, b.contact_email?.trim().toLowerCase() || null, b.contact_name?.trim() || null]
  );
  await query(
    `UPDATE licensing_contracts SET revenue_share_percent = COALESCE($2, revenue_share_percent),
       effective_date = CASE WHEN $3::text = 'clear' THEN NULL ELSE COALESCE($3::date, effective_date) END,
       term_years = COALESCE($4, term_years), territory = COALESCE($5, territory), exclusivity = COALESCE($6, exclusivity),
       governing_state = COALESCE($7, governing_state), payment_method = COALESCE($8, payment_method),
       minimum_payout_cents = COALESCE($9, minimum_payout_cents), updated_at = NOW()
     WHERE id = $1`,
    [contract.id, b.revenue_share_percent ?? null, b.effective_date === null ? "clear" : b.effective_date || null,
      b.term_years ?? null, b.territory?.trim() || null, b.exclusivity?.trim() || null, b.governing_state?.trim() || null,
      b.payment_method?.trim() || null, b.minimum_payout_cents ?? null]
  );
  await logContractEvent(contract.id, "edited", c.get("user").email, b);
  return c.json({ updated: true });
});

app.post("/api/admin/contracts/:id/send", clerkAuth, requireAdmin, async (c) => {
  const contract = await loadContract(Number(c.req.param("id")));
  if (!contract) return c.json({ error: "Not found" }, 404);
  if (contract.status === "signed" || contract.status === "void") return c.json({ error: "This contract is already signed or voided." }, 409);
  const invite = newInviteToken();
  await query(
    `UPDATE licensing_contracts SET status = 'sent', invite_token_hash = $2, invite_expires_at = $3, sent_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [contract.id, invite.hash, invite.expiresAt.toISOString()]
  );
  const link = `${APP_URL}/sign/${invite.token}`;
  const emailed = await email.send(
    contract.contact_email,
    `ReelMotion content agreement${contract.company_name ? ` for ${contract.company_name}` : ""}`,
    email.layout(`
      <div class="card">
        <h1>Your ReelMotion content agreement</h1>
        <p>ReelMotion has prepared a content acquisition agreement for ${(contract.company_name ?? "your company").replace(/[<>&"]/g, "")} with a ${Number(contract.revenue_share_percent)}% revenue share.</p>
        <p>Review the agreement, add your company details and sign online. This private link expires in ${INVITE_DAYS} days.</p>
        <a class="btn" href="${link}">Review and sign</a>
      </div>`)
  );
  await logContractEvent(contract.id, "sent", c.get("user").email, { to: contract.contact_email, emailed, expires: invite.expiresAt });
  return c.json({ link, emailed, expiresAt: invite.expiresAt });
});

app.post("/api/admin/contracts/:id/void", clerkAuth, requireAdmin, async (c) => {
  const contract = await loadContract(Number(c.req.param("id")));
  if (!contract) return c.json({ error: "Not found" }, 404);
  if (contract.status === "signed") return c.json({ error: "Signed contracts can't be voided here; terminate under the agreement instead." }, 409);
  await query("UPDATE licensing_contracts SET status = 'void', voided_at = NOW(), invite_token_hash = NULL, updated_at = NOW() WHERE id = $1", [contract.id]);
  await logContractEvent(contract.id, "voided", c.get("user").email);
  return c.json({ voided: true });
});

// ── Licensor catalog: ReelMotion adds, removes or swaps titles (notice only, per the agreement) ──

async function sendCatalogNotice(contract: ContractRow, change: "added" | "removed", titles: string[]) {
  const list = titles.map((t) => `<li>${t.replace(/[<>&"]/g, "")}</li>`).join("");
  const date = new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  const verb = change === "added" ? "added to" : "removed from";
  return email.send(
    contract.contact_email,
    `ReelMotion catalog update: ${titles.length} title${titles.length === 1 ? "" : "s"} ${verb} the service`,
    email.layout(`
      <div class="card">
        <h1>Catalog update</h1>
        <p>Under section 2.5 of your ReelMotion Content Acquisition Agreement (contract #${contract.id}), the following
        title${titles.length === 1 ? " was" : "s were"} ${verb} the ReelMotion service on ${date}:</p>
        <ul>${list}</ul>
        <p>${change === "added"
          ? `${titles.length === 1 ? "It earns" : "They earn"} your ${Number(contract.revenue_share_percent)}% revenue share from today.`
          : "Amounts already earned are not affected."}</p>
        <a class="btn" href="${APP_URL}/portal">View your catalog</a>
      </div>`)
  );
}

app.get("/api/admin/contracts/:id/titles", clerkAuth, requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  const [entries, videos] = await Promise.all([
    query(
      `SELECT ct.id, ct.video_id, v.title, s.title AS series_title, v.season_number, v.episode_number, v.is_published,
         ct.added_at, ct.removed_at, ct.added_by, ct.removed_by, ct.added_notice_sent_at, ct.removed_notice_sent_at
       FROM contract_titles ct JOIN videos v ON v.id = ct.video_id LEFT JOIN series s ON s.id = v.series_id
       WHERE ct.contract_id = $1
       ORDER BY ct.removed_at IS NOT NULL, s.title NULLS LAST, v.season_number NULLS LAST, v.episode_number NULLS LAST, v.title`,
      [id]
    ),
    query(
      `SELECT v.id, v.title, v.series_id, s.title AS series_title, v.season_number, v.episode_number, v.is_published,
         active.contract_id AS active_contract_id, l.company_name AS active_company
       FROM videos v LEFT JOIN series s ON s.id = v.series_id
       LEFT JOIN contract_titles active ON active.video_id = v.id AND active.removed_at IS NULL
       LEFT JOIN licensing_contracts lc ON lc.id = active.contract_id
       LEFT JOIN licensors l ON l.id = lc.licensor_id
       ORDER BY s.title NULLS FIRST, v.season_number NULLS LAST, v.episode_number NULLS LAST, v.title`
    ),
  ]);
  return c.json({ entries: entries.rows, videos: videos.rows });
});

app.post("/api/admin/contracts/:id/titles", clerkAuth, requireAdmin, async (c) => {
  const contract = await loadContract(Number(c.req.param("id")));
  if (!contract) return c.json({ error: "Not found" }, 404);
  if (contract.status !== "signed") return c.json({ error: "Titles can only be added to a signed contract." }, 409);
  const b = await c.req.json<{ video_ids?: number[]; series_id?: number }>().catch(() => ({} as { video_ids?: number[]; series_id?: number }));
  let ids = Array.isArray(b.video_ids) ? b.video_ids.map(Number).filter(Number.isInteger) : [];
  if (b.series_id) {
    const eps = await query<{ id: number }>("SELECT id FROM videos WHERE series_id = $1", [Number(b.series_id)]);
    ids = [...new Set([...ids, ...eps.rows.map((r) => r.id)])];
  }
  if (!ids.length) return c.json({ error: "Pick at least one title." }, 400);

  const actor = c.get("user").email;
  const added: { id: number; title: string }[] = [];
  const skipped: string[] = [];
  for (const videoId of ids) {
    const v = await query<{ title: string; active_contract_id: number | null }>(
      `SELECT v.title, ct.contract_id AS active_contract_id FROM videos v
       LEFT JOIN contract_titles ct ON ct.video_id = v.id AND ct.removed_at IS NULL WHERE v.id = $1`, [videoId]);
    if (!v.rows[0]) continue;
    if (v.rows[0].active_contract_id) {
      skipped.push(`${v.rows[0].title}: already in contract #${v.rows[0].active_contract_id}`);
      continue;
    }
    try {
      await query("INSERT INTO contract_titles (contract_id, video_id, added_by) VALUES ($1, $2, $3)", [contract.id, videoId, actor]);
      added.push({ id: videoId, title: v.rows[0].title });
    } catch {
      skipped.push(`${v.rows[0].title}: already in a catalog`); // lost a race to the one-active index
    }
  }
  if (added.length) {
    const emailed = await sendCatalogNotice(contract, "added", added.map((a) => a.title));
    if (emailed) {
      await query(
        "UPDATE contract_titles SET added_notice_sent_at = NOW() WHERE contract_id = $1 AND video_id = ANY($2::int[]) AND removed_at IS NULL",
        [contract.id, added.map((a) => a.id)]
      );
    }
    await logContractEvent(contract.id, "titles_added", actor, { titles: added.map((a) => a.title), noticeEmailed: emailed });
  }
  return c.json({ added: added.length, skipped });
});

app.post("/api/admin/contracts/:id/titles/:entryId/remove", clerkAuth, requireAdmin, async (c) => {
  const contract = await loadContract(Number(c.req.param("id")));
  if (!contract) return c.json({ error: "Not found" }, 404);
  const actor = c.get("user").email;
  const removed = await query<{ video_id: number }>(
    `UPDATE contract_titles SET removed_at = NOW(), removed_by = $3
     WHERE id = $2 AND contract_id = $1 AND removed_at IS NULL RETURNING video_id`,
    [contract.id, Number(c.req.param("entryId")), actor]
  );
  if (!removed.rows.length) return c.json({ error: "That title isn't active in this contract." }, 404);
  const title = (await query<{ title: string }>("SELECT title FROM videos WHERE id = $1", [removed.rows[0].video_id])).rows[0]?.title ?? "A title";
  const emailed = await sendCatalogNotice(contract, "removed", [title]);
  if (emailed) await query("UPDATE contract_titles SET removed_notice_sent_at = NOW() WHERE id = $1", [Number(c.req.param("entryId"))]);
  await logContractEvent(contract.id, "title_removed", actor, { title, noticeEmailed: emailed });
  return c.json({ removed: true });
});

registerPortalRoutes(app, clientIp);

// ── Licensor tax forms (admin) ──
app.get("/api/admin/licensors/:id/tax-forms", clerkAuth, requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  const [forms, log] = await Promise.all([
    query(
      `SELECT id, form_type, file_name, content_type, size_bytes, status, review_note, uploaded_at, uploaded_by, reviewed_at, reviewed_by
       FROM tax_forms WHERE licensor_id = $1 ORDER BY uploaded_at DESC`, [id]),
    query(
      `SELECT a.tax_form_id, a.action, a.actor, a.ip, a.created_at FROM tax_form_access_log a
       JOIN tax_forms t ON t.id = a.tax_form_id WHERE t.licensor_id = $1 ORDER BY a.created_at DESC LIMIT 50`, [id]),
  ]);
  return c.json({ forms: forms.rows, log: log.rows });
});

// A 60-second link to view one form; every request is logged.
app.get("/api/admin/tax-forms/:id/download", clerkAuth, requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  const f = await query<{ file_key: string }>("SELECT file_key FROM tax_forms WHERE id = $1", [id]);
  if (!f.rows[0]) return c.json({ error: "Not found" }, 404);
  await logTaxFormAccess(id, "viewed", c.get("user").email, clientIp(c));
  c.header("Cache-Control", "no-store");
  return c.json({ url: await getSignedDownloadUrl(f.rows[0].file_key, 60) });
});

app.post("/api/admin/tax-forms/:id/review", clerkAuth, requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  const b = await c.req.json<{ status?: string; note?: string }>().catch(() => ({} as { status?: string; note?: string }));
  if (b.status !== "accepted" && b.status !== "rejected") return c.json({ error: "Choose accept or reject." }, 400);
  const note = (b.note ?? "").trim().slice(0, 500) || null;
  if (b.status === "rejected" && !note) return c.json({ error: "Tell the licensor what needs fixing." }, 400);
  const actor = c.get("user").email;
  const r = await query<{ licensor_id: number; form_type: string }>(
    `UPDATE tax_forms SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = NOW() WHERE id = $1 RETURNING licensor_id, form_type`,
    [id, b.status, note, actor]
  );
  if (!r.rows[0]) return c.json({ error: "Not found" }, 404);
  await logTaxFormAccess(id, b.status, actor, clientIp(c));
  if (b.status === "rejected") {
    const l = (await query<{ contact_email: string }>("SELECT contact_email FROM licensors WHERE id = $1", [r.rows[0].licensor_id])).rows[0];
    if (l) {
      email.send(l.contact_email, `Please re-upload your ${r.rows[0].form_type}`, email.layout(`
        <div class="card">
          <h1>Your tax form needs an update</h1>
          <p>ReelMotion couldn't accept the ${r.rows[0].form_type} you uploaded: ${note!.replace(/[<>&"]/g, "")}</p>
          <p>Please upload a corrected form in your licensor portal. Payments can't be sent until it's on file.</p>
          <a class="btn" href="${APP_URL}/portal">Open licensor portal</a>
        </div>`)).catch(() => {});
    }
  }
  return c.json({ reviewed: true });
});

// ── Licensor bank accounts (admin) ──
app.get("/api/admin/licensors/:id/bank-accounts", clerkAuth, requireAdmin, async (c) => {
  const id = Number(c.req.param("id"));
  const [accounts, log] = await Promise.all([
    query(
      `SELECT id, holder_name, bank_name, account_type, account_last4, status, submitted_by, submitted_ip, submitted_at,
         verified_by, verified_at, superseded_at
       FROM bank_accounts WHERE licensor_id = $1 ORDER BY submitted_at DESC`, [id]),
    query(
      `SELECT a.bank_account_id, a.action, a.actor, a.ip, a.created_at FROM bank_access_log a
       JOIN bank_accounts b ON b.id = a.bank_account_id WHERE b.licensor_id = $1 ORDER BY a.created_at DESC LIMIT 50`, [id]),
  ]);
  return c.json({ configured: bankEncryptionConfigured(), accounts: accounts.rows, log: log.rows });
});

app.post("/api/admin/bank-accounts/:id/reveal", clerkAuth, requireAdmin, async (c) => {
  c.header("Cache-Control", "no-store");
  try {
    const details = await revealBankAccount(Number(c.req.param("id")), c.get("user").email, clientIp(c));
    return details ? c.json(details) : c.json({ error: "Not found" }, 404);
  } catch {
    return c.json({ error: "Couldn't decrypt. Check BANK_DETAILS_ENCRYPTION_KEY in Railway." }, 500);
  }
});

app.post("/api/admin/bank-accounts/:id/verify", clerkAuth, requireAdmin, async (c) => {
  const ok = await verifyBankAccount(Number(c.req.param("id")), c.get("user").email, clientIp(c));
  return ok ? c.json({ verified: true }) : c.json({ error: "Only the current, unverified account can be verified." }, 409);
});

// ── Payouts (sent manually from Relay, recorded here) ──
app.get("/api/admin/payouts", clerkAuth, requireAdmin, async (c) => {
  const [payees, batches] = await Promise.all([payeeBalances(), listPayoutBatches()]);
  return c.json({ payees, batches });
});

app.post("/api/admin/payouts/batches", clerkAuth, requireAdmin, async (c) => {
  const b = await c.req.json<{ licensor_ids?: number[] }>().catch(() => ({} as { licensor_ids?: number[] }));
  const ids = (b.licensor_ids ?? []).map(Number).filter(Number.isInteger);
  if (!ids.length) return c.json({ error: "Pick at least one licensor." }, 400);
  return c.json(await createPayoutBatch(ids, c.get("user").email));
});

app.post("/api/admin/payouts/:id/paid", clerkAuth, requireAdmin, async (c) => {
  const b = await c.req.json<{ reference?: string; paid_on?: string }>().catch(() => ({} as { reference?: string; paid_on?: string }));
  const reference = (b.reference ?? "").trim().slice(0, 120);
  if (!reference) return c.json({ error: "Enter the Relay transfer reference or confirmation number." }, 400);
  if (!b.paid_on || !/^\d{4}-\d{2}-\d{2}$/.test(b.paid_on)) return c.json({ error: "Enter the date the transfer was sent." }, 400);
  try {
    await markPayoutPaid(Number(c.req.param("id")), { reference, paidOn: b.paid_on, actor: c.get("user").email });
    return c.json({ paid: true });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Couldn't record the payment." }, 409);
  }
});

app.post("/api/admin/payouts/:id/failed", clerkAuth, requireAdmin, async (c) => {
  const b = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  const reason = (b.reason ?? "").trim().slice(0, 300);
  if (!reason) return c.json({ error: "Say why the payment failed." }, 400);
  try {
    await markPayoutFailed(Number(c.req.param("id")), { reason, actor: c.get("user").email });
    return c.json({ failed: true });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Couldn't update the payout." }, 409);
  }
});

app.post("/api/admin/payouts/batches/:id/cancel", clerkAuth, requireAdmin, async (c) => {
  const ok = await cancelPayoutBatch(Number(c.req.param("id")));
  return ok ? c.json({ canceled: true }) : c.json({ error: "A batch with a recorded payment can't be canceled." }, 409);
});

// Public signing endpoints: the private link's token is the only credential.
async function contractForToken(token: string) {
  if (!token || token.length < 20) return null;
  const r = await query<ContractRow & { invite_expires_at: string | null; signed_html: string | null }>(
    `${CONTRACT_SELECT.replace("SELECT c.id,", "SELECT c.invite_expires_at, c.signed_html, c.id,")} WHERE c.invite_token_hash = $1`,
    [hashToken(token)]
  );
  return r.rows[0] ?? null;
}

app.get("/api/contracts/sign/:token", async (c) => {
  const contract = await contractForToken(c.req.param("token"));
  if (!contract || contract.status === "void") return c.json({ error: "This link isn't valid. Ask ReelMotion for a new one." }, 404);
  if (contract.status === "signed") {
    return c.json({ status: "signed", signedAt: contract.signed_at, signerName: contract.signer_name, hash: contract.signed_hash, html: contract.signed_html });
  }
  if (contract.invite_expires_at && new Date(contract.invite_expires_at) < new Date()) {
    return c.json({ error: "This link has expired. Ask ReelMotion to send a new one." }, 410);
  }
  if (!contract.first_viewed_at) {
    await query("UPDATE licensing_contracts SET first_viewed_at = NOW() WHERE id = $1", [contract.id]);
    await logContractEvent(contract.id, "viewed", contract.contact_email, null, clientIp(c));
    email.notifyAdmin(`Contract viewed: ${contract.company_name ?? contract.contact_email}`, "CONTRACT VIEWED", "A licensor opened their agreement", [
      ["Company", contract.company_name ?? "(name pending)"],
      ["Email", contract.contact_email],
      ["Contract", `#${contract.id}`],
    ]).catch(() => {});
  }
  return c.json({
    status: "awaiting_signature",
    companyName: contract.company_name,
    contactEmail: contract.contact_email,
    contactName: contract.contact_name,
    entityDescription: contract.entity_description,
    address: contract.address,
    revenueSharePercent: Number(contract.revenue_share_percent),
    html: renderContractHtml(contract),
  });
});

app.post("/api/contracts/sign/:token", async (c) => {
  const contract = await contractForToken(c.req.param("token"));
  if (!contract || contract.status !== "sent") return c.json({ error: "This contract can't be signed with this link." }, 404);
  if (contract.invite_expires_at && new Date(contract.invite_expires_at) < new Date()) {
    return c.json({ error: "This link has expired. Ask ReelMotion to send a new one." }, 410);
  }
  const b = await c.req.json<{
    company_name?: string; entity_description?: string; address?: string; contact_name?: string;
    signer_name?: string; signer_title?: string; agree?: boolean;
  }>().catch(() => ({} as Record<string, never>));
  const need = (v: string | undefined) => (v ?? "").trim().slice(0, 300);
  const fields = {
    company: need(b.company_name), entity: need(b.entity_description), address: need(b.address), contact: need(b.contact_name),
    signer: need(b.signer_name), title: need(b.signer_title),
  };
  if (!fields.company || !fields.entity || !fields.address || !fields.contact) return c.json({ error: "Fill in your company details." }, 400);
  if (!fields.signer || !fields.title) return c.json({ error: "Type your full name and title to sign." }, 400);
  if (b.agree !== true) return c.json({ error: "Agree to sign electronically to continue." }, 400);

  await query(
    "UPDATE licensors SET company_name = $5, entity_description = $2, address = $3, contact_name = $4, updated_at = NOW() WHERE id = $1",
    [contract.licensor_id, fields.entity, fields.address, fields.contact, fields.company]
  );
  const today = new Date().toISOString().slice(0, 10);
  await query("UPDATE licensing_contracts SET effective_date = COALESCE(effective_date, $2::date) WHERE id = $1", [contract.id, today]);
  const fresh = (await loadContract(contract.id))!;
  const signedHtml = renderContractHtml(fresh);
  const hash = sha256(signedHtml);
  const ip = clientIp(c);
  const ua = (c.req.header("user-agent") ?? "").slice(0, 500);

  // Guarded on status so a double submit can't sign twice.
  const signed = await query(
    `UPDATE licensing_contracts SET status = 'signed', signed_at = NOW(), signer_name = $2, signer_title = $3,
       signer_email = $4, signer_ip = $5, signer_user_agent = $6, signed_html = $7, signed_hash = $8, updated_at = NOW()
     WHERE id = $1 AND status = 'sent' RETURNING signed_at`,
    [contract.id, fields.signer, fields.title, contract.contact_email, ip, ua, signedHtml, hash]
  );
  if (!signed.rows.length) return c.json({ error: "This contract was already signed." }, 409);

  // The licensor becomes a rights holder so the royalty engine can pay them.
  const holder = await query<{ rights_holder_id: number | null }>("SELECT rights_holder_id FROM licensors WHERE id = $1", [contract.licensor_id]);
  if (!holder.rows[0]?.rights_holder_id) {
    const rh = await query<{ id: number }>(
      "INSERT INTO rights_holders (name, email, payment_method, notes) VALUES ($1, $2, $3, $4) RETURNING id",
      [fresh.company_name!, fresh.contact_email, fresh.payment_method, `Licensor under contract #${contract.id}`]
    );
    await query("UPDATE licensors SET rights_holder_id = $2 WHERE id = $1", [contract.licensor_id, rh.rows[0].id]);
  }

  await logContractEvent(contract.id, "signed", fields.signer, { title: fields.title, hash, userAgent: ua }, ip);

  const signedAt = new Date(signed.rows[0].signed_at).toUTCString();
  const certificate = `<div class="card"><h1 style="font-size:16px;">Signature record</h1>
    <div class="row"><span class="label">Signed by</span><span>${fields.signer.replace(/[<>&"]/g, "")}, ${fields.title.replace(/[<>&"]/g, "")}</span></div>
    <div class="row"><span class="label">Email</span><span>${fresh.contact_email}</span></div>
    <div class="row"><span class="label">Signed at</span><span>${signedAt}</span></div>
    <div class="row"><span class="label">Document fingerprint (SHA-256)</span><span style="word-break:break-all">${hash}</span></div></div>`;
  const copy = email.layout(`<div class="card"><h1>Signed: ReelMotion Content Acquisition Agreement</h1>
    <p>Contract #${contract.id} with ${fresh.company_name!.replace(/[<>&"]/g, "")} is signed. Keep this email as your copy.</p>
    <p>You can see your agreement, your titles on ReelMotion and your monthly statements anytime in your licensor portal.</p>
    <a class="btn" href="${APP_URL}/portal">Open licensor portal</a></div>
    ${certificate}<div class="card">${signedHtml}</div>`);
  email.send(fresh.contact_email, "Your signed ReelMotion content agreement", copy).catch(() => {});
  email.notifyAdmin(`Contract signed: ${fresh.company_name!}`, "CONTRACT SIGNED", "A content agreement was signed", [
    ["Company", fresh.company_name!],
    ["Signed by", `${fields.signer}, ${fields.title}`],
    ["Revenue share", `${Number(fresh.revenue_share_percent)}%`],
    ["Contract", `#${contract.id}`],
  ]).catch(() => {});

  return c.json({ status: "signed", signedAt: signed.rows[0].signed_at, hash });
});

// ─── Email Station ───────────────────────────────────────────────────────────

app.get("/api/admin/email-campaigns", clerkAuth, requireAdmin, async (c) => {
  return c.json(await listCampaigns());
});

app.post("/api/admin/email-campaigns/:id/test", clerkAuth, requireAdmin, async (c) => {
  const user = c.get("user");
  const ok = await sendTestCampaign(c.req.param("id"), user.email, user.id);
  return ok ? c.json({ sent_to: user.email }) : c.json({ error: "Test email failed to send." }, 502);
});

app.post("/api/admin/email-campaigns/:id/send", clerkAuth, requireAdmin, async (c) => {
  try {
    const result = await sendCampaign(c.req.param("id"));
    email.notifyAdmin(`Email Station send finished: ${c.req.param("id")}`, "EMAIL STATION", "Bulk email finished sending", [
      ["Email", c.req.param("id")],
      ["Sent", result.sent],
      ["Skipped", result.skipped],
      ["Failed", result.failed],
      ["Sent by", c.get("user").email],
    ]).catch(() => {});
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Send failed" }, 400);
  }
});

app.get("/api/email/unsubscribe", async (c) => {
  const userId = Number(c.req.query("u"));
  const token = c.req.query("t") ?? "";
  const page = (msg: string) =>
    c.html(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:#000;color:#fff;font-family:-apple-system,Arial,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center;padding:24px"><div><h1 style="font-size:20px">${msg}</h1><a href="/" style="color:#E8001D">Back to ReelMotion</a></div></body>`);
  if (!userId || !verifyUnsubscribeToken(userId, token)) return page("This unsubscribe link isn't valid.");
  await query("UPDATE users SET email_opt_out = true WHERE id = $1", [userId]);
  return page("You've been unsubscribed from ReelMotion updates.");
});

app.put("/api/admin/subscribers/:id/subscription", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{ plan?: string; status?: string }>();
  await query(
    "UPDATE subscriptions SET plan = COALESCE($1, plan), status = COALESCE($2, status), updated_at = NOW() WHERE user_id = $3",
    [body.plan, body.status, id]
  );
  return c.json({ success: true });
});

app.delete("/api/admin/subscribers/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await recordAccountDeletion(id, "admin", c.get("user").email);
  await query("DELETE FROM users WHERE id = $1", [id]);
  return c.json({ success: true });
});

// Abandoned signups
app.get("/api/admin/subscription-attempts", clerkAuth, adminAuth, async (c) => {
  const result = await query(
    "SELECT * FROM subscription_attempts ORDER BY created_at DESC LIMIT 200"
  );
  return c.json(result.rows);
});

app.get("/api/admin/abandoned-signups", clerkAuth, adminAuth, async (c) => {
  const result = await query(
    `SELECT * FROM subscription_attempts
     WHERE status = 'started'
       AND checkout_started_at < NOW() - INTERVAL '1 hour'
     ORDER BY checkout_started_at DESC LIMIT 200`
  );
  return c.json(result.rows);
});

app.delete("/api/admin/users/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const user = await query("SELECT clerk_user_id FROM users WHERE id = $1", [id]);
  await recordAccountDeletion(id, "admin", c.get("user").email);
  // Remove the row first so the resulting Clerk user.deleted webhook finds nothing to log twice.
  await query("DELETE FROM users WHERE id = $1", [id]);
  if (user.rows[0]?.clerk_user_id) {
    try {
      await clerk.users.deleteUser(user.rows[0].clerk_user_id);
    } catch {
      // ignore
    }
  }
  return c.json({ success: true });
});

// Contest Submissions
app.get("/api/admin/contest-submissions", clerkAuth, adminAuth, async (c) => {
  const result = await query(
    "SELECT * FROM contest_submissions ORDER BY created_at DESC"
  );
  return c.json(result.rows);
});

app.put("/api/admin/contest-submissions/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{ status: string }>();
  await query(
    "UPDATE contest_submissions SET status = $1, updated_at = NOW() WHERE id = $2",
    [body.status, id]
  );
  return c.json({ success: true });
});

// Promo Popups
app.get("/api/admin/promo-popups", clerkAuth, adminAuth, async (c) => {
  const result = await query("SELECT *, COALESCE(frequency, 'once_per_day') as frequency FROM promo_popups ORDER BY created_at DESC");
  return c.json(result.rows);
});

app.post("/api/admin/promo-popups", clerkAuth, adminAuth, async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  const result = await query(
    `INSERT INTO promo_popups (title, image_key, link_type, link_video_id, link_series_id,
      link_custom_url, frequency, is_active, start_date, end_date)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [
      body.title, body.image_key, body.link_type, body.link_video_id,
      body.link_series_id, body.link_custom_url, body.frequency ?? "once_per_day",
      body.is_active ?? false, body.start_date, body.end_date,
    ]
  );
  await invalidateCache("promo-popup");
  return c.json(result.rows[0], 201);
});

app.patch("/api/admin/promo-popups/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<Record<string, unknown>>();
  const result = await query(
    `UPDATE promo_popups
     SET title = CASE WHEN $1::text IS NOT NULL THEN $1::text ELSE title END,
         image_key = CASE WHEN $2::text IS NOT NULL THEN $2::text ELSE image_key END,
         link_type = $3::text,
         link_video_id = $4::integer,
         link_series_id = $5::integer,
         link_custom_url = $6::text,
         frequency = CASE WHEN $7::text IS NOT NULL THEN $7::text ELSE frequency END,
         is_active = CASE WHEN $8::boolean IS NOT NULL THEN $8::boolean ELSE is_active END,
         updated_at = NOW()
     WHERE id = $9
     RETURNING *`,
    [
      body.title ?? null,
      body.image_key ?? null,
      body.link_type ?? null,
      body.link_video_id ?? null,
      body.link_series_id ?? null,
      body.link_custom_url ?? null,
      body.frequency ?? null,
      body.is_active ?? null,
      id,
    ]
  );
  if (!result.rows[0]) return c.json({ error: "Not found" }, 404);
  await invalidateCache("promo-popup");
  return c.json(result.rows[0]);
});

app.delete("/api/admin/promo-popups/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await query("DELETE FROM promo_popups WHERE id = $1", [id]);
  await invalidateCache("promo-popup");
  return c.json({ success: true });
});

// ─── Analytics ───────────────────────────────────────────────────────────────

app.get("/api/admin/analytics/kpis", clerkAuth, adminAuth, async (c) => {
  const MONTHLY_PRICE = 4.99;
  const YEARLY_PRICE = 24.99;

  const [subStats, watchStats, contentStats, signupStats, churnStats] = await Promise.all([
    query<{ total: string; active: string; monthly_count: string; yearly_count: string; new_this_month: string }>(`
      SELECT
        COUNT(*)::text AS total,
        COUNT(*) FILTER (WHERE status = 'active')::text AS active,
        COUNT(*) FILTER (WHERE status = 'active' AND plan = 'monthly')::text AS monthly_count,
        COUNT(*) FILTER (WHERE status = 'active' AND plan = 'yearly')::text AS yearly_count,
        COUNT(*) FILTER (WHERE status = 'active' AND created_at >= date_trunc('month', NOW()))::text AS new_this_month
      FROM subscriptions
    `),
    query<{ total_seconds: string; avg_seconds: string }>(`
      SELECT
        COALESCE(SUM(last_position_seconds), 0)::text AS total_seconds,
        COALESCE(AVG(last_position_seconds), 0)::text AS avg_seconds
      FROM playback_history
    `),
    query<{ videos: string; series: string }>(`
      SELECT
        (SELECT COUNT(*)::text FROM videos WHERE is_published = true) AS videos,
        (SELECT COUNT(*)::text FROM series) AS series
    `),
    query<{ count: string }>(`
      SELECT COUNT(*)::text AS count FROM users
      WHERE created_at >= date_trunc('month', NOW())
    `),
    query<{ churned: string }>(`
      SELECT COUNT(*)::text AS churned FROM subscriptions
      WHERE status = 'canceled'
      AND updated_at >= date_trunc('month', NOW())
    `),
  ]);

  const activeMonthly = Number(subStats.rows[0].monthly_count);
  const activeYearly = Number(subStats.rows[0].yearly_count);
  const mrr = activeMonthly * MONTHLY_PRICE + (activeYearly * YEARLY_PRICE) / 12;
  const arr = mrr * 12;
  const totalWatchHours = Number(watchStats.rows[0].total_seconds) / 3600;
  const avgWatchMinutes = Number(watchStats.rows[0].avg_seconds) / 60;
  const activeSubs = Number(subStats.rows[0].active);
  const churnedThisMonth = Number(churnStats.rows[0].churned);
  const churnRate = activeSubs + churnedThisMonth > 0
    ? (churnedThisMonth / (activeSubs + churnedThisMonth)) * 100
    : 0;

  return c.json({
    totalSubscribers: Number(subStats.rows[0].total),
    activeSubscribers: activeSubs,
    newSubscribersThisMonth: Number(subStats.rows[0].new_this_month),
    newSignupsThisMonth: Number(signupStats.rows[0].count),
    mrr: Math.round(mrr * 100) / 100,
    arr: Math.round(arr * 100) / 100,
    totalWatchHours: Math.round(totalWatchHours * 10) / 10,
    avgWatchMinutes: Math.round(avgWatchMinutes * 10) / 10,
    totalVideos: Number(contentStats.rows[0].videos),
    totalSeries: Number(contentStats.rows[0].series),
    churnRate: Math.round(churnRate * 10) / 10,
  });
});

app.get("/api/admin/analytics/overview", clerkAuth, adminAuth, async (c) => {
  const days = parseRange(c.req.query("days")) ?? 30;
  return c.json(await overview(days));
});

app.get("/api/admin/analytics/details/:metric", clerkAuth, adminAuth, async (c) => {
  const metric = c.req.param("metric") as DetailMetric;
  if (!DETAIL_METRICS.includes(metric)) return c.json({ error: "Unknown metric" }, 404);
  return c.json(await details(metric, parseRange(c.req.query("days"))));
});

app.get("/api/admin/analytics/charts", clerkAuth, adminAuth, async (c) => {
  const MONTHLY_PRICE = 4.99;
  const YEARLY_PRICE = 24.99;

  const [subGrowth, signups, watchHours] = await Promise.all([
    query<{ day: string; new_monthly: string; new_yearly: string }>(`
      SELECT
        TO_CHAR(created_at::date, 'YYYY-MM-DD') AS day,
        COUNT(*) FILTER (WHERE plan = 'monthly')::text AS new_monthly,
        COUNT(*) FILTER (WHERE plan = 'yearly')::text AS new_yearly
      FROM subscriptions
      WHERE created_at >= NOW() - INTERVAL '30 days'
      GROUP BY day ORDER BY day
    `),
    query<{ day: string; count: string }>(`
      SELECT
        TO_CHAR(created_at::date, 'YYYY-MM-DD') AS day,
        COUNT(*)::text AS count
      FROM users
      WHERE created_at >= NOW() - INTERVAL '30 days'
      GROUP BY day ORDER BY day
    `),
    query<{ day: string; hours: string }>(`
      SELECT
        TO_CHAR(last_watched_at::date, 'YYYY-MM-DD') AS day,
        ROUND(SUM(last_position_seconds)::numeric / 3600.0, 2)::text AS hours
      FROM playback_history
      WHERE last_watched_at >= NOW() - INTERVAL '30 days'
      GROUP BY day ORDER BY day
    `),
  ]);

  const subscriberChart = subGrowth.rows.map(r => ({
    date: r.day,
    monthly: Number(r.new_monthly),
    yearly: Number(r.new_yearly),
    revenue: Number(r.new_monthly) * MONTHLY_PRICE + Number(r.new_yearly) * YEARLY_PRICE,
  }));

  const signupsChart = signups.rows.map(r => ({
    date: r.day,
    signups: Number(r.count),
  }));

  const watchChart = watchHours.rows.map(r => ({
    date: r.day,
    hours: Number(r.hours),
  }));

  return c.json({ subscriberChart, signupsChart, watchChart });
});

app.get("/api/admin/analytics/content", clerkAuth, adminAuth, async (c) => {
  const [videos, series] = await Promise.all([
    query<{
      video_id: string; title: string; slug: string; content_type: string;
      thumbnail_url: string | null; mux_playback_id: string | null; mux_duration: string | null;
      views: string; unique_viewers: string; completions: string; total_seconds: string;
    }>(`
      SELECT
        v.id::text AS video_id,
        v.title,
        v.slug,
        v.content_type,
        v.thumbnail_url,
        v.mux_playback_id,
        v.mux_duration::text,
        COUNT(ph.id)::text AS views,
        COUNT(DISTINCT ph.user_id)::text AS unique_viewers,
        COUNT(*) FILTER (WHERE ph.completed = true)::text AS completions,
        COALESCE(SUM(ph.last_position_seconds), 0)::text AS total_seconds
      FROM videos v
      LEFT JOIN playback_history ph ON ph.video_id = v.id
      WHERE v.is_published = true
      GROUP BY v.id, v.title, v.slug, v.content_type, v.thumbnail_url, v.mux_playback_id, v.mux_duration
      ORDER BY views DESC
      LIMIT 50
    `),
    query<{
      series_id: string; title: string; slug: string;
      cover_image_url: string | null; episode_count: string;
      views: string; unique_viewers: string; completions: string; total_seconds: string;
    }>(`
      SELECT
        s.id::text AS series_id,
        s.title,
        s.slug,
        s.cover_image_url,
        COUNT(DISTINCT v.id)::text AS episode_count,
        COUNT(ph.id)::text AS views,
        COUNT(DISTINCT ph.user_id)::text AS unique_viewers,
        COUNT(*) FILTER (WHERE ph.completed = true)::text AS completions,
        COALESCE(SUM(ph.last_position_seconds), 0)::text AS total_seconds
      FROM series s
      LEFT JOIN videos v ON v.series_id = s.id AND v.is_published = true
      LEFT JOIN playback_history ph ON ph.video_id = v.id
      GROUP BY s.id, s.title, s.slug, s.cover_image_url
      ORDER BY views DESC
      LIMIT 30
    `),
  ]);

  const toContent = (r: typeof videos.rows[0]) => ({
    videoId: Number(r.video_id),
    title: r.title,
    slug: r.slug,
    contentType: r.content_type,
    thumbnailUrl: r.thumbnail_url,
    muxPlaybackId: r.mux_playback_id,
    muxDuration: r.mux_duration ? Number(r.mux_duration) : null,
    views: Number(r.views),
    uniqueViewers: Number(r.unique_viewers),
    completionRate: Number(r.views) > 0
      ? Math.round((Number(r.completions) / Number(r.views)) * 1000) / 10
      : 0,
    watchHours: Math.round(Number(r.total_seconds) / 360) / 10,
  });

  const toSeriesContent = (r: typeof series.rows[0]) => ({
    seriesId: Number(r.series_id),
    title: r.title,
    slug: r.slug,
    coverImageUrl: r.cover_image_url,
    episodeCount: Number(r.episode_count),
    views: Number(r.views),
    uniqueViewers: Number(r.unique_viewers),
    completionRate: Number(r.views) > 0
      ? Math.round((Number(r.completions) / Number(r.views)) * 1000) / 10
      : 0,
    watchHours: Math.round(Number(r.total_seconds) / 360) / 10,
  });

  return c.json({
    videos: videos.rows.map(toContent),
    series: series.rows.map(toSeriesContent),
  });
});

app.get("/api/admin/analytics/acquisition", clerkAuth, adminAuth, async (c) => {
  // Videos that converted subscribers: watched within 7 days before subscribing
  const [converters, freeTouch, funnel] = await Promise.all([
    query<{
      video_id: string; title: string; slug: string; content_type: string;
      series_title: string | null; thumbnail_url: string | null;
      mux_playback_id: string | null; mux_duration: string | null;
      conversions: string; unique_converters: string;
    }>(`
      SELECT
        v.id::text AS video_id,
        v.title,
        v.slug,
        v.content_type,
        s.title AS series_title,
        v.thumbnail_url,
        v.mux_playback_id,
        v.mux_duration::text,
        COUNT(DISTINCT sub.id)::text AS conversions,
        COUNT(DISTINCT ph.user_id)::text AS unique_converters
      FROM playback_history ph
      JOIN subscriptions sub
        ON sub.user_id = ph.user_id
        AND ph.last_watched_at >= (sub.created_at - INTERVAL '7 days')
        AND ph.last_watched_at <= sub.created_at
      JOIN videos v ON v.id = ph.video_id
      LEFT JOIN series s ON s.id = v.series_id
      GROUP BY v.id, v.title, v.slug, v.content_type, s.title, v.thumbnail_url, v.mux_playback_id, v.mux_duration
      ORDER BY conversions DESC
      LIMIT 30
    `),
    // Free content that gets the most views from non-subscribers (top of funnel)
    query<{
      video_id: string; title: string; slug: string; content_type: string;
      thumbnail_url: string | null; mux_playback_id: string | null; mux_duration: string | null;
      free_views: string; non_sub_viewers: string;
    }>(`
      SELECT
        v.id::text AS video_id,
        v.title,
        v.slug,
        v.content_type,
        v.thumbnail_url,
        v.mux_playback_id,
        v.mux_duration::text,
        COUNT(ph.id)::text AS free_views,
        COUNT(DISTINCT ph.user_id)::text AS non_sub_viewers
      FROM videos v
      JOIN playback_history ph ON ph.video_id = v.id
      LEFT JOIN subscriptions sub
        ON sub.user_id = ph.user_id AND sub.status = 'active'
      WHERE v.is_free = true AND v.is_published = true AND sub.id IS NULL
      GROUP BY v.id, v.title, v.slug, v.content_type, v.thumbnail_url, v.mux_playback_id, v.mux_duration
      ORDER BY free_views DESC
      LIMIT 20
    `),
    // Subscription funnel: signups → subscription attempts → conversions
    // Each person who started checkout falls in exactly one bucket: became a member (trial or paid),
    // still in checkout (last attempt under an hour ago), or abandoned. Staff and sample accounts are excluded.
    query<{
      total_users: string; attempted: string; converted: string; converted_trial: string; converted_paid: string;
      in_progress: string; abandoned: string;
    }>(`
      WITH real_users AS (
        SELECT id FROM users WHERE role NOT IN ('admin', 'creator') AND clerk_user_id NOT LIKE 'seed_viewer_%'
      ),
      attempters AS (
        SELECT a.user_id, MAX(a.checkout_started_at) AS last_attempt
        FROM subscription_attempts a JOIN real_users r ON r.id = a.user_id
        GROUP BY a.user_id
      ),
      classified AS (
        SELECT at.user_id,
          CASE
            WHEN EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = at.user_id AND s.${HAD_SERVICE_SQL}) THEN 'converted'
            WHEN at.last_attempt > NOW() - INTERVAL '1 hour' THEN 'in_progress'
            ELSE 'abandoned'
          END AS bucket,
          EXISTS (SELECT 1 FROM payments p WHERE p.user_id = at.user_id) AS has_paid
        FROM attempters at
      )
      SELECT
        (SELECT COUNT(*) FROM real_users)::text AS total_users,
        COUNT(*)::text AS attempted,
        COUNT(*) FILTER (WHERE bucket = 'converted')::text AS converted,
        COUNT(*) FILTER (WHERE bucket = 'converted' AND NOT has_paid)::text AS converted_trial,
        COUNT(*) FILTER (WHERE bucket = 'converted' AND has_paid)::text AS converted_paid,
        COUNT(*) FILTER (WHERE bucket = 'in_progress')::text AS in_progress,
        COUNT(*) FILTER (WHERE bucket = 'abandoned')::text AS abandoned
      FROM classified
    `),
  ]);

  const f = funnel.rows[0];
  const totalUsers = Number(f.total_users);
  const attempted = Number(f.attempted);
  const converted = Number(f.converted);
  const abandoned = Number(f.abandoned);
  const inProgress = Number(f.in_progress);

  return c.json({
    convertingContent: converters.rows.map(r => ({
      videoId: Number(r.video_id),
      title: r.title,
      slug: r.slug,
      contentType: r.content_type,
      seriesTitle: r.series_title,
      thumbnailUrl: r.thumbnail_url,
      muxPlaybackId: r.mux_playback_id,
      muxDuration: r.mux_duration ? Number(r.mux_duration) : null,
      conversions: Number(r.conversions),
      uniqueConverters: Number(r.unique_converters),
    })),
    topOfFunnel: freeTouch.rows.map(r => ({
      videoId: Number(r.video_id),
      title: r.title,
      slug: r.slug,
      contentType: r.content_type,
      thumbnailUrl: r.thumbnail_url,
      muxPlaybackId: r.mux_playback_id,
      muxDuration: r.mux_duration ? Number(r.mux_duration) : null,
      freeViews: Number(r.free_views),
      nonSubViewers: Number(r.non_sub_viewers),
    })),
    funnel: {
      totalUsers,
      attempted,
      converted,
      convertedTrial: Number(f.converted_trial),
      convertedPaid: Number(f.converted_paid),
      inProgress,
      abandoned,
      signupToAttemptRate: totalUsers > 0 ? Math.round((attempted / totalUsers) * 1000) / 10 : 0,
      attemptToConvertRate: attempted > 0 ? Math.round((converted / attempted) * 1000) / 10 : 0,
      abandonRate: attempted > 0 ? Math.round((abandoned / attempted) * 1000) / 10 : 0,
    },
  });
});

// ─── Royalty Engine ──────────────────────────────────────────────────────────

// Rights holders CRUD
app.get("/api/admin/rights-holders", clerkAuth, adminAuth, async (c) => {
  const result = await query(`
    SELECT rh.*,
      COUNT(DISTINCT vr.video_id)::int AS video_count,
      COALESCE(SUM(rs.net_amount) FILTER (WHERE rs.status = 'pending'), 0)::real AS pending_amount,
      COALESCE(SUM(rs.net_amount) FILTER (WHERE rs.status = 'paid'), 0)::real AS paid_amount
    FROM rights_holders rh
    LEFT JOIN video_rights vr ON vr.rights_holder_id = rh.id
    LEFT JOIN royalty_statements rs ON rs.rights_holder_id = rh.id
    GROUP BY rh.id
    ORDER BY rh.name
  `);
  return c.json(result.rows);
});

app.post("/api/admin/rights-holders", clerkAuth, adminAuth, async (c) => {
  const body = await c.req.json<{
    name: string; email?: string; payment_method?: string;
    payment_details?: string; notes?: string;
  }>();
  const result = await query(
    `INSERT INTO rights_holders (name, email, payment_method, payment_details, notes)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [body.name, body.email ?? null, body.payment_method ?? null,
     body.payment_details ?? null, body.notes ?? null]
  );
  return c.json(result.rows[0]);
});

app.put("/api/admin/rights-holders/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{
    name: string; email?: string; payment_method?: string;
    payment_details?: string; notes?: string;
  }>();
  const result = await query(
    `UPDATE rights_holders SET name=$1, email=$2, payment_method=$3,
     payment_details=$4, notes=$5, updated_at=NOW() WHERE id=$6 RETURNING *`,
    [body.name, body.email ?? null, body.payment_method ?? null,
     body.payment_details ?? null, body.notes ?? null, id]
  );
  return c.json(result.rows[0]);
});

app.delete("/api/admin/rights-holders/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await query("DELETE FROM rights_holders WHERE id=$1", [id]);
  return c.json({ success: true });
});

// Video rights assignments
app.get("/api/admin/video-rights", clerkAuth, adminAuth, async (c) => {
  const result = await query(`
    SELECT vr.*, v.title AS video_title, v.content_type, v.series_id,
           s.title AS series_title, rh.name AS rights_holder_name
    FROM video_rights vr
    JOIN videos v ON v.id = vr.video_id
    JOIN rights_holders rh ON rh.id = vr.rights_holder_id
    LEFT JOIN series s ON s.id = v.series_id
    ORDER BY v.title, rh.name
  `);
  return c.json(result.rows);
});

app.post("/api/admin/video-rights", clerkAuth, adminAuth, async (c) => {
  const body = await c.req.json<{ video_id: number; rights_holder_id: number; royalty_percent: number }>();
  const result = await query(
    `INSERT INTO video_rights (video_id, rights_holder_id, royalty_percent)
     VALUES ($1,$2,$3)
     ON CONFLICT (video_id, rights_holder_id) DO UPDATE SET royalty_percent=$3
     RETURNING *`,
    [body.video_id, body.rights_holder_id, body.royalty_percent]
  );
  return c.json(result.rows[0]);
});

app.delete("/api/admin/video-rights/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  await query("DELETE FROM video_rights WHERE id=$1", [id]);
  return c.json({ success: true });
});

// Assign rights holder to all published episodes of a series at once
app.post("/api/admin/video-rights/series", clerkAuth, adminAuth, async (c) => {
  const body = await c.req.json<{ series_id: number; rights_holder_id: number; royalty_percent: number }>();
  const episodes = await query<{ id: number }>(
    "SELECT id FROM videos WHERE series_id=$1 AND is_published=true",
    [body.series_id]
  );
  if (episodes.rows.length === 0) {
    return c.json({ error: "No published episodes found for this series" }, 404);
  }
  const inserted: unknown[] = [];
  for (const ep of episodes.rows) {
    const r = await query(
      `INSERT INTO video_rights (video_id, rights_holder_id, royalty_percent)
       VALUES ($1,$2,$3)
       ON CONFLICT (video_id, rights_holder_id) DO UPDATE SET royalty_percent=$3
       RETURNING *`,
      [ep.id, body.rights_holder_id, body.royalty_percent]
    );
    inserted.push(r.rows[0]);
  }
  return c.json({ assigned: inserted.length, records: inserted });
});

// Royalty overview: payout totals plus this month's catalog figures.
app.get("/api/admin/royalties/overview", clerkAuth, adminAuth, async (c) => {
  const [catalog, statements] = await Promise.all([
    computeCatalog(parsePeriod(undefined)),
    query<{ status: string; total: string; count: string }>(`
      SELECT status, SUM(net_amount)::real AS total, COUNT(*)::text AS count
      FROM royalty_statements GROUP BY status
    `),
  ]);
  const pending = statements.rows.find(r => r.status === "pending");
  const paid = statements.rows.find(r => r.status === "paid");

  return c.json({
    revenuePool: catalog.revenuePool,
    totalWatchHours: catalog.totalWatchHours,
    pendingStatements: Number(pending?.count ?? 0),
    pendingAmount: Math.round((Number(pending?.total ?? 0)) * 100) / 100,
    paidStatements: Number(paid?.count ?? 0),
    paidAmount: Math.round((Number(paid?.total ?? 0)) * 100) / 100,
  });
});

// Every video grouped by series, with its revenue share and attached rights holders.
app.get("/api/admin/royalties/catalog", clerkAuth, adminAuth, async (c) => {
  const catalog = await computeCatalog(parsePeriod(c.req.query("period")));
  const { allVideos: _all, ...rest } = catalog;
  return c.json(rest);
});

// Generate royalty statements for current period
// ── Monthly close (revenue-share specification) ──

// The month's calculation: the finalized snapshot if closed, otherwise live.
app.get("/api/admin/royalties/periods/:period/calculation", clerkAuth, adminAuth, async (c) => {
  const period = c.req.param("period");
  if (!isMonth(period)) return c.json({ error: "Period must look like 2026-12" }, 400);
  return c.json(await periodCalculation(period));
});

app.post("/api/admin/royalties/periods/:period/finalize", clerkAuth, requireAdmin, async (c) => {
  const period = c.req.param("period");
  if (!isMonth(period)) return c.json({ error: "Period must look like 2026-12" }, 400);
  if (!monthHasEnded(period)) return c.json({ error: "A month can only be finalized after it ends." }, 400);
  const body = await c.req.json<{ acknowledgeIssues?: boolean }>().catch(() => ({} as { acknowledgeIssues?: boolean }));
  const actor = c.get("user").email;

  const existing = await query<{ status: string }>("SELECT status FROM revenue_periods WHERE period = $1", [period]);
  if (existing.rows[0]?.status === "finalized") return c.json({ error: `${period} is already finalized.` }, 409);
  const paid = await query("SELECT 1 FROM royalty_statements WHERE period = $1 AND status = 'paid' LIMIT 1", [period]);
  if (paid.rows.length) return c.json({ error: `${period} already has paid statements; corrections belong in the next month.` }, 409);

  const calc = await computePeriod(period);
  const blocking = calc.issues.filter((i) => i.level === "blocking");
  if (blocking.length && !body.acknowledgeIssues) {
    return c.json({ error: "This month has issues that need review.", issues: blocking }, 422);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM royalty_statements WHERE period = $1 AND status = 'pending'", [period]);
    let statements = 0;
    for (const t of calc.titles) {
      if (!t.eligible || t.attributed_cents <= 0) continue;
      for (const r of t.rights) {
        await client.query(
          `INSERT INTO royalty_statements
           (period, rights_holder_id, video_id, video_title, watch_hours, watch_share_percent,
            revenue_pool, gross_amount, royalty_percent, net_amount, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending')`,
          [period, r.rights_holder_id, t.id, t.title,
            Math.round((t.qualified_seconds / 3600) * 10000) / 10000,
            Math.round(t.share * 100000) / 1000,
            calc.waterfall.netCents / 100, t.attributed_cents / 100, r.royalty_percent, r.payout_cents / 100]
        );
        statements++;
      }
    }
    await client.query(
      `INSERT INTO revenue_periods (period, status, snapshot, finalized_at, finalized_by, updated_at)
       VALUES ($1, 'finalized', $2, NOW(), $3, NOW())
       ON CONFLICT (period) DO UPDATE SET status = 'finalized', snapshot = $2, finalized_at = NOW(), finalized_by = $3, updated_at = NOW()`,
      [period, JSON.stringify(calc), actor]
    );
    await client.query(
      "INSERT INTO revenue_period_events (period, action, actor, details) VALUES ($1, 'finalized', $2, $3)",
      [period, actor, JSON.stringify({
        netCents: calc.waterfall.netCents, filmmakerCents: calc.filmmakerCents, statements,
        acknowledgedIssues: blocking.map((i) => i.message),
      })]
    );
    await client.query("COMMIT");
    return c.json({ finalized: true, statements });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
});

app.post("/api/admin/royalties/periods/:period/reopen", clerkAuth, requireAdmin, async (c) => {
  const period = c.req.param("period");
  if (!isMonth(period)) return c.json({ error: "Period must look like 2026-12" }, 400);
  const body = await c.req.json<{ reason?: string }>().catch(() => ({} as { reason?: string }));
  const paid = await query("SELECT 1 FROM royalty_statements WHERE period = $1 AND status = 'paid' LIMIT 1", [period]);
  if (paid.rows.length) {
    return c.json({ error: `${period} has paid statements, so it can't be reopened. Record corrections in the next month.` }, 409);
  }
  await query("DELETE FROM royalty_statements WHERE period = $1 AND status = 'pending'", [period]);
  await query(
    `INSERT INTO revenue_periods (period, status, updated_at) VALUES ($1, 'reopened', NOW())
     ON CONFLICT (period) DO UPDATE SET status = 'reopened', snapshot = NULL, finalized_at = NULL, finalized_by = NULL, updated_at = NOW()`,
    [period]
  );
  await query(
    "INSERT INTO revenue_period_events (period, action, actor, details) VALUES ($1, 'reopened', $2, $3)",
    [period, c.get("user").email, JSON.stringify({ reason: body.reason ?? null })]
  );
  return c.json({ reopened: true });
});

// Compensation type and agreement for one title, or every episode of a series.
async function setCompensation(c: Context, where: string, id: number) {
  const body = await c.req.json<{ compensation_type?: string | null; agreement_signed_at?: string | null; agreement_reference?: string | null }>()
    .catch(() => ({} as Record<string, never>));
  const type = body.compensation_type ?? null;
  if (type !== null && !(COMPENSATION_TYPES as readonly string[]).includes(type)) {
    return c.json({ error: "Unknown compensation type" }, 400);
  }
  const signed = body.agreement_signed_at ?? null;
  if (signed !== null && !/^\d{4}-\d{2}-\d{2}$/.test(signed)) return c.json({ error: "Agreement date must look like 2026-12-01" }, 400);
  const result = await query(
    `UPDATE videos SET compensation_type = $2, agreement_signed_at = $3, agreement_reference = $4, updated_at = NOW()
     WHERE ${where} RETURNING id`,
    [id, type, signed, body.agreement_reference?.trim() || null]
  );
  return c.json({ updated: result.rows.length });
}

app.put("/api/admin/videos/:id/compensation", clerkAuth, requireAdmin, (c) =>
  setCompensation(c, "id = $1", Number(c.req.param("id"))));
app.put("/api/admin/series/:id/compensation", clerkAuth, requireAdmin, (c) =>
  setCompensation(c, "series_id = $1", Number(c.req.param("id"))));

// List statements
app.get("/api/admin/royalties/statements", clerkAuth, adminAuth, async (c) => {
  const period = c.req.query("period");
  const holderId = c.req.query("rights_holder_id");

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (period) { conditions.push(`rs.period=$${params.length + 1}`); params.push(period); }
  if (holderId) { conditions.push(`rs.rights_holder_id=$${params.length + 1}`); params.push(Number(holderId)); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const result = await query(`
    SELECT rs.*, rh.name AS rights_holder_name, rh.email AS rights_holder_email,
           rh.payment_method, rh.payment_details
    FROM royalty_statements rs
    JOIN rights_holders rh ON rh.id = rs.rights_holder_id
    ${where}
    ORDER BY rs.period DESC, rh.name, rs.video_title
  `, params);

  return c.json(result.rows);
});

// Get available statement periods
app.get("/api/admin/royalties/periods", clerkAuth, adminAuth, async (c) => {
  const result = await query(`
    SELECT DISTINCT period, SUM(net_amount)::real AS total_owed,
           COUNT(*) FILTER (WHERE status='pending')::int AS pending_count,
           COUNT(*) FILTER (WHERE status='paid')::int AS paid_count
    FROM royalty_statements
    GROUP BY period ORDER BY period DESC
  `);
  return c.json(result.rows);
});

// Mark statement(s) paid
app.put("/api/admin/royalties/statements/:id/pay", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{ notes?: string }>().catch(() => ({}));
  const result = await query(
    `UPDATE royalty_statements SET status='paid', paid_at=NOW(),
     notes=COALESCE($2, notes), updated_at=NOW() WHERE id=$1 RETURNING *`,
    [id, (body as { notes?: string }).notes ?? null]
  );
  return c.json(result.rows[0]);
});

// Mark all pending statements for a period paid
app.put("/api/admin/royalties/periods/:period/pay-all", clerkAuth, adminAuth, async (c) => {
  const period = c.req.param("period");
  const result = await query(
    `UPDATE royalty_statements SET status='paid', paid_at=NOW(), updated_at=NOW()
     WHERE period=$1 AND status='pending' RETURNING id`,
    [period]
  );
  return c.json({ paid: result.rows.length });
});

// Delete statements for a period (to recalculate)
// ─── Comments ────────────────────────────────────────────────────────────────

// GET /api/videos/:id/comments — public, returns array directly
app.get("/api/videos/:id/comments", async (c) => {
  const videoId = Number(c.req.param("id"));

  const result = await query(
    `SELECT c.id, c.body, c.created_at, c.user_id,
            u.display_name, u.avatar_url
     FROM comments c
     JOIN users u ON c.user_id = u.id
     WHERE c.video_id = $1
     ORDER BY c.created_at DESC`,
    [videoId]
  );

  // Optional auth — mark which comments belong to the requesting user
  let currentUserId: number | null = null;
  const authHeader = c.req.header("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    try {
      const { verifyToken } = await import("@clerk/backend");
      const verified = await verifyToken(authHeader.slice(7), { secretKey: process.env.CLERK_SECRET_KEY! });
      const userResult = await query<{ id: number }>(
        "SELECT id FROM users WHERE clerk_user_id = $1",
        [verified.sub]
      );
      currentUserId = userResult.rows[0]?.id ?? null;
    } catch { /* unauthenticated or expired token */ }
  }

  const comments = (result.rows as Record<string, unknown>[]).map(row => ({
    ...row,
    is_owner: currentUserId !== null && row.user_id === currentUserId,
  }));

  return c.json(comments);
});

// POST /api/videos/:id/comments — authenticated + active subscription required
app.post("/api/videos/:id/comments", clerkAuth, async (c) => {
  const user = c.get("user");
  const videoId = Number(c.req.param("id"));
  const body = await c.req.json<{ body: string }>();
  const text = (body.body ?? "").trim();

  if (!text) return c.json({ error: "Comment cannot be empty." }, 400);
  if (text.length > 500) return c.json({ error: "Comment cannot exceed 500 characters." }, 400);
  if (containsBlockedContent(text)) return c.json({ error: "Comment contains prohibited content." }, 400);

  if (!(await userHasAccess(user))) {
    return c.json({ error: "An active subscription is required to comment." }, 403);
  }

  // Rate limit: max 5 comments per user per 60 seconds
  const rateLimitKey = `comment_rate:${user.id}`;
  try {
    const count = await redis.incr(rateLimitKey);
    if (count === 1) await redis.expire(rateLimitKey, 60);
    if (count > 5) return c.json({ error: "You're posting too fast. Please wait a moment." }, 429);
  } catch { /* Redis unavailable — allow through */ }

  const result = await query(
    `INSERT INTO comments (video_id, user_id, body)
     VALUES ($1, $2, $3)
     RETURNING id, body, created_at`,
    [videoId, user.id, text]
  );
  const comment = { ...result.rows[0], display_name: user.display_name, avatar_url: user.avatar_url, user_id: user.id, is_owner: true };
  return c.json(comment, 201);
});

// DELETE /api/comments/:id — owner or admin only
app.delete("/api/comments/:id", clerkAuth, async (c) => {
  const user = c.get("user");
  const commentId = Number(c.req.param("id"));
  const existing = await query("SELECT user_id FROM comments WHERE id = $1", [commentId]);
  if (!existing.rows[0]) return c.json({ error: "Not found" }, 404);
  if (existing.rows[0].user_id !== user.id && user.role !== "admin" && user.role !== "creator") {
    return c.json({ error: "Forbidden" }, 403);
  }
  await query("DELETE FROM comments WHERE id = $1", [commentId]);
  return c.json({ success: true });
});

// GET /api/admin/comments — all comments, admin only
app.get("/api/admin/comments", clerkAuth, adminAuth, async (c) => {
  const result = await query(
    `SELECT c.id, c.body, c.created_at,
            u.display_name, u.avatar_url,
            v.title AS video_title, v.id AS video_id
     FROM comments c
     JOIN users u ON c.user_id = u.id
     JOIN videos v ON c.video_id = v.id
     ORDER BY c.created_at DESC
     LIMIT 500`
  );
  return c.json(result.rows);
});

// ─── Password management (for TV device sign-in) ─────────────────────────────

// Check whether the signed-in user has a password set on their Clerk account
app.get("/api/auth/password-status", clerkAuth, async (c) => {
  const user = c.get("user");
  try {
    const clerkUser = await clerk.users.getUser(user.clerk_user_id);
    return c.json({ hasPassword: clerkUser.passwordEnabled });
  } catch (err) {
    console.error("password-status error:", err);
    return c.json({ error: "Failed to check password status" }, 500);
  }
});

// Set (or change) a password on the signed-in user's Clerk account
app.post("/api/auth/set-password", clerkAuth, async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ password?: string; confirmPassword?: string }>();
  const { password, confirmPassword } = body;

  if (!password || password.length < 8) {
    return c.json({ error: "Password must be at least 8 characters" }, 400);
  }
  if (password !== confirmPassword) {
    return c.json({ error: "Passwords do not match" }, 400);
  }

  try {
    await clerk.users.updateUser(user.clerk_user_id, { password });
    return c.json({ success: true, message: "Password set successfully" });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to set password";
    return c.json({ error: message }, 400);
  }
});

// Shared email + password sign-in logic for TV devices that can't do OAuth redirects
async function deviceSignIn(email: string | undefined, password: string | undefined) {
  if (!email || !password) {
    return { error: "Invalid email or password" as const };
  }

  // Look up user in our DB — same error for both "not found" and "wrong password"
  // to avoid leaking which emails are registered
  const userResult = await query<{
    id: number;
    clerk_user_id: string;
    display_name: string | null;
    email: string;
    role: string;
  }>(
    `SELECT id, clerk_user_id, display_name, email, role
     FROM users WHERE email = $1 LIMIT 1`,
    [email.toLowerCase().trim()]
  );

  if (userResult.rows.length === 0) {
    return { error: "Invalid email or password" as const };
  }

  const dbUser = userResult.rows[0];

  try {
    await clerk.users.verifyPassword({ userId: dbUser.clerk_user_id, password });
  } catch {
    return { error: "Invalid email or password" as const };
  }

  const now = Math.floor(Date.now() / 1000);
  const sessionToken = signDeviceToken({
    userId: dbUser.id,
    role: dbUser.role,
    type: "device",
    iat: now,
    exp: now + 90 * 24 * 60 * 60,
  });

  return {
    sessionToken,
    user: {
      id: dbUser.id,
      name: dbUser.display_name,
      display_name: dbUser.display_name,
      email: dbUser.email,
    },
  };
}

app.post("/api/auth/device/signin", async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>();
  const result = await deviceSignIn(body.email, body.password);
  if ("error" in result) return c.json({ error: result.error }, 401);
  return c.json(result);
});

// Roku contract: POST /api/auth/clerk-session — { email, password } -> { sessionToken }
app.post("/api/auth/clerk-session", async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>();
  const result = await deviceSignIn(body.email, body.password);
  if ("error" in result) return c.json({ error: result.error }, 401);
  return c.json(result);
});

// ─── TV Device Activation ────────────────────────────────────────────────────

// Called by TV app on launch — issues a short code and opaque device token
app.post("/api/auth/device/request-code", async (c) => {
  const code = generateActivationCode();
  const deviceToken = randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  await query(
    `INSERT INTO device_activation_codes (code, device_token, expires_at)
     VALUES ($1, $2, $3)`,
    [code, deviceToken, expiresAt.toISOString()]
  );

  return c.json({
    code,
    device_token: deviceToken,
    activation_url: "https://reelmotionapp.com/activate",
  });
});

// Called by TV app every 5 seconds while waiting for user to activate
async function handleDevicePoll(c: Context, deviceToken: string | undefined) {
  if (!deviceToken) return c.json({ error: "device_token required" }, 400);

  const allowed = await checkPollRateLimit(deviceToken);
  if (!allowed) return c.json({ error: "Too many requests" }, 429);

  const result = await query(
    `SELECT id, status, user_id, expires_at
     FROM device_activation_codes
     WHERE device_token = $1`,
    [deviceToken]
  );

  if (result.rows.length === 0) return c.json({ error: "Not found" }, 404);

  const record = result.rows[0] as {
    id: number;
    status: string;
    user_id: number | null;
    expires_at: string;
  };

  if (record.status === "pending" && new Date(record.expires_at) < new Date()) {
    return c.json({ status: "expired", codeExpired: true });
  }

  if (record.status === "pending") return c.json({ status: "pending" });
  if (record.status === "expired") return c.json({ status: "expired", codeExpired: true });

  if (record.status === "activated" && record.user_id) {
    const now = Math.floor(Date.now() / 1000);
    const userResult = await query<{ id: number; role: string }>(
      `SELECT id, role FROM users WHERE id = $1`,
      [record.user_id]
    );
    if (userResult.rows.length === 0) return c.json({ status: "pending" });
    const user = userResult.rows[0];

    const sessionToken = signDeviceToken({
      userId: user.id,
      role: user.role,
      type: "device",
      iat: now,
      exp: now + 90 * 24 * 60 * 60,
    });

    return c.json({ status: "activated", sessionToken, session_token: sessionToken });
  }

  return c.json({ status: record.status });
}

app.post("/api/auth/device/poll", async (c) => {
  const body = await c.req.json<{ device_token?: string; deviceToken?: string }>();
  return handleDevicePoll(c, body.device_token ?? body.deviceToken);
});

app.get("/api/auth/device/poll", async (c) => {
  const deviceToken = c.req.query("device_token") ?? c.req.query("deviceToken");
  return handleDevicePoll(c, deviceToken);
});

// Called by website when signed-in user enters the code shown on their TV
app.post("/api/auth/device/activate", clerkAuth, async (c) => {
  const user = c.get("user");
  const ip =
    c.req.header("x-forwarded-for")?.split(",")[0].trim() ??
    c.req.header("x-real-ip") ??
    "unknown";

  const allowed = await checkActivateRateLimit(ip);
  if (!allowed) {
    return c.json({ error: "Too many attempts. Try again later." }, 429);
  }

  const body = await c.req.json<{ code?: string }>();
  const code = body.code?.toUpperCase().trim();
  if (!code) return c.json({ error: "code required" }, 400);

  const result = await query(
    `SELECT id, status FROM device_activation_codes
     WHERE code = $1 AND expires_at > NOW()`,
    [code]
  );

  if (result.rows.length === 0) {
    return c.json({ error: "Code not found or expired" }, 404);
  }

  const record = result.rows[0] as { id: number; status: string };

  if (record.status === "activated") {
    return c.json({ error: "Code already used" }, 400);
  }

  await query(
    `UPDATE device_activation_codes SET user_id = $1, status = 'activated' WHERE id = $2`,
    [user.id, record.id]
  );

  return c.json({ success: true, message: "TV successfully linked to your account" });
});

// Called by TV app on every launch using the stored session token
app.get("/api/auth/device/verify", async (c) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  let payload: Record<string, unknown>;
  try {
    payload = verifyDeviceToken(authHeader.slice(7));
  } catch {
    return c.json({ error: "Invalid or expired token" }, 401);
  }

  if (payload.type !== "device") {
    return c.json({ error: "Invalid token type" }, 401);
  }

  const result = await query(
    `SELECT u.id, u.email, u.display_name, u.role,
            s.status AS subscription_status, s.period_end_date
     FROM users u
     LEFT JOIN subscriptions s ON s.user_id = u.id
     WHERE u.id = $1`,
    [payload.userId as number]
  );

  if (result.rows.length === 0) return c.json({ error: "User not found" }, 401);

  const u = result.rows[0] as {
    id: number;
    email: string;
    display_name: string | null;
    role: string;
    subscription_status: string | null;
    period_end_date: string | null;
  };

  const subscriptionActive =
    u.role === "admin" ||
    u.role === "creator" ||
    subscriptionGrantsAccess({ status: u.subscription_status, period_end_date: u.period_end_date });

  return c.json({
    user: {
      id: u.id,
      name: u.display_name,
      display_name: u.display_name,
      email: u.email,
    },
    subscription_active: subscriptionActive,
  });
});

// Cleanup expired pending codes every 15 minutes
try {
  cron.schedule("*/15 * * * *", async () => {
    try {
      await pool.query(
        `DELETE FROM device_activation_codes WHERE expires_at < NOW() AND status = 'pending'`
      );
    } catch (err) {
      console.error("Device code cleanup error:", err);
    }
  });
} catch (err) {
  console.error("Failed to register cron job:", err);
}

// Daily email jobs — run at 10am UTC
try {
  cron.schedule("0 10 * * *", async () => {
    try {
      // 7-day renewal reminder for yearly subscribers
      const renewals = await pool.query<{ email: string; display_name: string | null; plan: string; period_end_date: string }>(
        `SELECT u.email, u.display_name, s.plan, s.period_end_date
         FROM subscriptions s JOIN users u ON u.id = s.user_id
         WHERE s.status = 'active'
           AND s.period_end_date::date = (CURRENT_DATE + INTERVAL '7 days')::date`
      );
      for (const row of renewals.rows) {
        const firstName = row.display_name?.split(" ")[0] ?? "";
        const plan = row.plan as "monthly" | "yearly";
        const amount = plan === "yearly" ? "$24.99/year" : "$4.99/month";
        const renewalDate = new Date(row.period_end_date).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
        email.sendRenewalReminderEmail(row.email, firstName, plan, amount, renewalDate).catch(() => {});
      }

      // Access expiring tomorrow (canceled but period_end_date is tomorrow)
      const expiring = await pool.query<{ email: string; display_name: string | null; period_end_date: string }>(
        `SELECT u.email, u.display_name, s.period_end_date
         FROM subscriptions s JOIN users u ON u.id = s.user_id
         WHERE s.status = 'canceled'
           AND s.period_end_date::date = (CURRENT_DATE + INTERVAL '1 day')::date`
      );
      for (const row of expiring.rows) {
        const firstName = row.display_name?.split(" ")[0] ?? "";
        const expiryDate = new Date(row.period_end_date).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
        email.sendAccessExpiringEmail(row.email, firstName, expiryDate).catch(() => {});
      }

      // 3-day nudge: signed up 3 days ago, never subscribed
      const nudge = await pool.query<{ email: string; display_name: string | null }>(
        `SELECT u.email, u.display_name
         FROM users u
         LEFT JOIN subscriptions s ON s.user_id = u.id
         WHERE s.id IS NULL
           AND u.created_at::date = (CURRENT_DATE - INTERVAL '3 days')::date`
      );
      for (const row of nudge.rows) {
        const firstName = row.display_name?.split(" ")[0] ?? "";
        email.sendNeverSubscribedNudgeEmail(row.email, firstName).catch(() => {});
      }

      // 30-day win-back: canceled exactly 30 days ago
      const winback = await pool.query<{ email: string; display_name: string | null }>(
        `SELECT u.email, u.display_name
         FROM subscriptions s JOIN users u ON u.id = s.user_id
         WHERE s.status = 'canceled'
           AND s.updated_at::date = (CURRENT_DATE - INTERVAL '30 days')::date`
      );
      for (const row of winback.rows) {
        const firstName = row.display_name?.split(" ")[0] ?? "";
        email.sendWinBackEmail(row.email, firstName).catch(() => {});
      }

    } catch (err) {
      console.error("Daily email cron error:", err);
    }
  });
} catch (err) {
  console.error("Failed to register daily email cron:", err);
}

// ─── Dynamic OG tag injection ────────────────────────────────────────────────
// Social crawlers (Facebook, Twitter, iMessage, Slack, Discord) fetch the page
// server-side and read <meta> tags — they never run JavaScript. These routes
// intercept content pages, look up the title/image, and inject OG tags into
// the static index.html before returning it. All other routes fall through to
// the SPA catch-all below.

const APP_URL = process.env.APP_URL ?? "https://reelmotionapp.com";

function muxThumbnail(playbackId: string) {
  return `https://image.mux.com/${playbackId}/thumbnail.jpg?width=1200&height=630&fit_mode=smartcrop&time=2`;
}

async function injectOG(html: string, tags: {
  title: string;
  description: string;
  image: string;
  url: string;
}): Promise<string> {
  const { title, description, image, url } = tags;
  const escaped = (s: string) => s.replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const ogBlock = `
    <meta property="og:type" content="video.movie" />
    <meta property="og:site_name" content="ReelMotion" />
    <meta property="og:title" content="${escaped(title)}" />
    <meta property="og:description" content="${escaped(description)}" />
    <meta property="og:image" content="${image}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:url" content="${url}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escaped(title)}" />
    <meta name="twitter:description" content="${escaped(description)}" />
    <meta name="twitter:image" content="${image}" />
    <title>${escaped(title)} — ReelMotion</title>`;
  // Replace the static block between <!-- Open Graph --> and <!-- Twitter / X Card --> end
  return html
    .replace(/<title>[^<]*<\/title>/, "")
    .replace(/<!-- Open Graph[\s\S]*?<\/head>/, ogBlock + "\n  </head>");
}

async function getSpaHtml(): Promise<string> {
  const fs = await import("node:fs");
  return fs.readFileSync("./dist/client/index.html", "utf-8");
}

// Server-rendered preview page — no React/Clerk required, works in any browser
function previewPage(opts: {
  title: string;
  description: string;
  image: string;
  ogUrl: string;
  watchUrl: string;
  signInUrl: string;
  type: "movie" | "series";
}): string {
  const e = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${e(opts.title)} — ReelMotion</title>
  <meta property="og:type" content="video.movie" />
  <meta property="og:site_name" content="ReelMotion" />
  <meta property="og:title" content="${e(opts.title)}" />
  <meta property="og:description" content="${e(opts.description)}" />
  <meta property="og:image" content="${opts.image}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="${opts.ogUrl}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${e(opts.title)}" />
  <meta name="twitter:description" content="${e(opts.description)}" />
  <meta name="twitter:image" content="${opts.image}" />
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:#000;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;min-height:100vh;display:flex;flex-direction:column;align-items:center}
    .hero{position:relative;width:100%;max-height:60vh;overflow:hidden}
    .hero img{width:100%;height:100%;object-fit:cover;display:block;max-height:60vh}
    .hero-overlay{position:absolute;inset:0;background:linear-gradient(to top,#000 0%,transparent 60%)}
    .content{width:100%;max-width:480px;padding:24px 20px 48px;display:flex;flex-direction:column;gap:16px}
    h1{font-size:1.75rem;font-weight:900;line-height:1.2}
    .desc{color:rgba(255,255,255,0.6);font-size:.9rem;line-height:1.6}
    .badge{display:inline-block;padding:4px 10px;background:rgba(255,255,255,0.08);border-radius:4px;font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em}
    .actions{display:flex;flex-direction:column;gap:12px;margin-top:8px}
    .btn{display:block;width:100%;padding:16px;text-align:center;font-weight:800;font-size:.95rem;letter-spacing:.05em;text-transform:uppercase;text-decoration:none;border-radius:4px}
    .btn-primary{background:#E8001D;color:#fff}
    .btn-secondary{background:rgba(255,255,255,0.1);color:#fff;border:1px solid rgba(255,255,255,0.15)}
    .logo{color:rgba(255,255,255,0.3);font-size:.75rem;text-align:center;margin-top:24px;letter-spacing:.1em}
  </style>
</head>
<body>
  <div class="hero">
    <img src="${opts.image}" alt="${e(opts.title)}" />
    <div class="hero-overlay"></div>
  </div>
  <div class="content">
    <span class="badge">${opts.type === "series" ? "Series" : "Film"}</span>
    <h1>${e(opts.title)}</h1>
    ${opts.description ? `<p class="desc">${e(opts.description)}</p>` : ""}
    <div class="actions">
      <a href="${opts.signInUrl}" class="btn btn-primary">Sign Up or Sign In to Watch</a>
    </div>
    <p class="logo">REELMOTION</p>
  </div>
</body>
</html>`;
}

// /watch/:id — SPA with OG tags (user must be signed in; the SPA handles redirect)
app.get("/watch/:id", async (c) => {
  const id = c.req.param("id");
  const isSlug = isNaN(Number(id));
  try {
    const result = await query(
      `SELECT v.title, v.description, v.slug, v.thumbnail_url, v.hero_image_url,
              v.carousel_image_url, v.mux_playback_id, s.title as series_title
       FROM videos v LEFT JOIN series s ON v.series_id = s.id
       WHERE ${isSlug ? "v.slug = $1" : "v.id = $1"}`,
      [isSlug ? id : Number(id)]
    );
    if (!result.rows.length) return c.html(await getSpaHtml());
    const v = result.rows[0] as any;
    const image = v.hero_image_url || v.carousel_image_url || v.thumbnail_url ||
      (v.mux_playback_id ? muxThumbnail(v.mux_playback_id) : null) ||
      `${APP_URL}/og-image.jpg`;
    const title = v.series_title ? `${v.title} — ${v.series_title}` : v.title;
    const slug = v.slug || id;
    return c.html(await injectOG(await getSpaHtml(), {
      title,
      description: v.description || `Watch ${title} on ReelMotion`,
      image,
      url: `${APP_URL}/watch/${slug}`,
    }));
  } catch {
    return c.html(await getSpaHtml());
  }
});

// /movie-info/:id — server-rendered preview page, no JS/Clerk required
app.get("/movie-info/:id", async (c) => {
  const id = c.req.param("id");
  const isSlug = isNaN(Number(id));
  try {
    const result = await query(
      `SELECT v.title, v.description, v.slug, v.thumbnail_url, v.hero_image_url,
              v.carousel_image_url, v.mux_playback_id, s.title as series_title
       FROM videos v LEFT JOIN series s ON v.series_id = s.id
       WHERE ${isSlug ? "v.slug = $1" : "v.id = $1"}`,
      [isSlug ? id : Number(id)]
    );
    if (!result.rows.length) return c.html(await getSpaHtml());
    const v = result.rows[0] as any;
    const image = v.hero_image_url || v.carousel_image_url || v.thumbnail_url ||
      (v.mux_playback_id ? muxThumbnail(v.mux_playback_id) : null) ||
      `${APP_URL}/og-image.jpg`;
    const title = v.series_title ? `${v.title} — ${v.series_title}` : v.title;
    const slug = v.slug || id;
    const watchUrl = `${APP_URL}/watch/${slug}`;
    return c.html(previewPage({
      title,
      description: v.description || "",
      image,
      ogUrl: `${APP_URL}/movie-info/${slug}`,
      watchUrl,
      signInUrl: `${APP_URL}/?next=${encodeURIComponent(`/watch/${slug}`)}`,
      type: "movie",
    }));
  } catch {
    return c.html(await getSpaHtml());
  }
});

// /series/:id and /series-info/:id
for (const prefix of ["/series", "/series-info"]) {
  app.get(`${prefix}/:id`, async (c) => {
    const id = c.req.param("id");
    const isSlug = isNaN(Number(id));
    try {
      const result = await query(
        `SELECT title, description, slug, cover_image_url, carousel_image_url
         FROM series WHERE ${isSlug ? "slug = $1" : "id = $1"}`,
        [isSlug ? id : Number(id)]
      );
      if (!result.rows.length) return c.html(await getSpaHtml());
      const s = result.rows[0] as any;
      const image = s.cover_image_url || s.carousel_image_url || `${APP_URL}/og-image.jpg`;
      const slug = s.slug || id;
      const ogUrl = `${APP_URL}${prefix}/${slug}`;
      // series-info is the public share target — serve a preview page
      if (prefix === "/series-info") {
        return c.html(previewPage({
          title: s.title,
          description: s.description || "",
          image,
          ogUrl,
          watchUrl: `${APP_URL}/series/${slug}`,
          signInUrl: `${APP_URL}/?next=${encodeURIComponent(`/series/${slug}`)}`,
          type: "series",
        }));
      }
      return c.html(await injectOG(await getSpaHtml(), {
        title: s.title,
        description: s.description || `Watch ${s.title} on ReelMotion`,
        image,
        url: ogUrl,
      }));
    } catch {
      return c.html(await getSpaHtml());
    }
  });
}


// ─── SPA fallback ────────────────────────────────────────────────────────────
// Any unhandled /api/* request returns JSON 404 — never falls through to HTML
// ─── Acting Classes (Public) ─────────────────────────────────────────────────

app.get("/api/classes", async (c) => {
  const [pkgResult, dateResult] = await Promise.all([
    query(`SELECT * FROM acting_class_packages WHERE is_active = true ORDER BY sort_order, id`),
    query(`
      SELECT d.*, p.name AS package_name, p.price_cents, p.stripe_price_id,
             s.spots_remaining AS session_spots_remaining, s.total_capacity AS session_total_capacity
      FROM acting_class_dates d
      JOIN acting_class_packages p ON p.id = d.package_id
      LEFT JOIN acting_class_sessions s ON s.id = d.session_id
      WHERE d.is_active = true AND d.date >= CURRENT_DATE
      ORDER BY d.date
    `),
  ]);
  const datesByPackage: Record<number, typeof dateResult.rows> = {};
  for (const d of dateResult.rows) {
    if (!datesByPackage[d.package_id]) datesByPackage[d.package_id] = [];
    datesByPackage[d.package_id].push(d);
  }
  const result = pkgResult.rows.map(p => ({ ...p, dates: datesByPackage[p.id] ?? [] }));
  return c.json(result);
});

app.post("/api/classes/checkout", async (c) => {
  const body = await c.req.json<{ date_id: number; customer_name?: string; customer_email?: string }>();
  const dateRow = await query<{
    id: number; date: string; time: string; spots_remaining: number; session_id: number | null;
    package_id: number; stripe_price_id: string | null; name: string; price_cents: number;
  }>(
    `SELECT d.*, p.stripe_price_id, p.name, p.price_cents
     FROM acting_class_dates d JOIN acting_class_packages p ON p.id = d.package_id
     WHERE d.id = $1 AND d.is_active = true AND d.date >= CURRENT_DATE`,
    [body.date_id]
  );
  const slot = dateRow.rows[0];
  if (!slot) return c.json({ error: "Date not found or unavailable" }, 404);
  if (!slot.stripe_price_id) return c.json({ error: "Registration not yet available for this package" }, 503);

  // Check shared session capacity (with row lock to prevent race conditions)
  if (slot.session_id) {
    const sessionCheck = await query(
      `SELECT spots_remaining FROM acting_class_sessions WHERE id = $1 FOR UPDATE`,
      [slot.session_id]
    );
    if (!sessionCheck.rows[0] || sessionCheck.rows[0].spots_remaining <= 0) {
      return c.json({ error: "This day is fully booked" }, 409);
    }
  } else if (slot.spots_remaining <= 0) {
    return c.json({ error: "This session is full" }, 409);
  }

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    customer_email: body.customer_email || undefined,
    line_items: [{ price: slot.stripe_price_id, quantity: 1 }],
    success_url: `${process.env.APP_URL}/classes/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${process.env.APP_URL}/classes`,
    metadata: {
      type: "acting_class",
      date_id: String(slot.id),
      package_name: slot.name,
      class_date: slot.date,
    },
    custom_fields: body.customer_name ? undefined : [
      { key: "full_name", label: { type: "custom", custom: "Full name" }, type: "text" }
    ],
  });

  // Reserve a pending registration
  await query(
    `INSERT INTO acting_class_registrations (date_id, stripe_session_id, customer_email, customer_name, status)
     VALUES ($1, $2, $3, $4, 'pending')`,
    [slot.id, session.id, body.customer_email ?? "", body.customer_name ?? null]
  );

  return c.json({ url: session.url });
});

app.post("/api/classes/waitlist", async (c) => {
  const body = await c.req.json<{ email: string; name?: string }>();
  if (!body.email) return c.json({ error: "Email required" }, 400);
  await query(
    `INSERT INTO acting_class_waitlist (email, name) VALUES ($1, $2)`,
    [body.email.toLowerCase().trim(), body.name ?? null]
  );
  email.notifyAdmin(`Class waitlist: ${body.email.trim()}`, "CLASS WAITLIST", "Someone joined the acting class waitlist", [
    ["Email", body.email.trim()],
    ["Name", body.name],
  ]).catch(() => {});
  return c.json({ success: true });
});

// ─── Acting Classes (Admin) ──────────────────────────────────────────────────

app.get("/api/admin/classes/packages", clerkAuth, adminAuth, async (c) => {
  const result = await query(`SELECT * FROM acting_class_packages ORDER BY sort_order, id`);
  return c.json(result.rows);
});

app.post("/api/admin/classes/packages", clerkAuth, adminAuth, async (c) => {
  const b = await c.req.json<{ name: string; description?: string; price_cents: number; stripe_price_id?: string; sort_order?: number }>();
  const result = await query(
    `INSERT INTO acting_class_packages (name, description, price_cents, stripe_price_id, sort_order)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [b.name, b.description ?? null, b.price_cents, b.stripe_price_id ?? null, b.sort_order ?? 0]
  );
  return c.json(result.rows[0], 201);
});

app.patch("/api/admin/classes/packages/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const b = await c.req.json<Record<string, unknown>>();

  // Fetch the current package so we can compare price and name
  const current = await query<{ price_cents: number; stripe_price_id: string | null; name: string }>(
    `SELECT price_cents, stripe_price_id, name FROM acting_class_packages WHERE id = $1`, [id]
  );
  if (!current.rows[0]) return c.json({ error: "Not found" }, 404);

  const newPriceCents = (b.price_cents as number | undefined) ?? current.rows[0].price_cents;
  const newName = (b.name as string | undefined) ?? current.rows[0].name;
  const priceChanged = typeof b.price_cents === "number" && b.price_cents !== current.rows[0].price_cents;
  const explicitPriceId = typeof b.stripe_price_id === "string" ? b.stripe_price_id : null;

  // Auto-generate a Stripe Price whenever: no price ID yet, price changed, or caller didn't supply one
  let stripePriceId = explicitPriceId ?? current.rows[0].stripe_price_id;
  if (!stripePriceId || priceChanged) {
    try {
      // Create or reuse a Stripe Product named after the package
      const products = await stripe.products.search({ query: `name:"${newName.replace(/"/g, "")}"`, limit: 1 });
      let productId: string;
      if (products.data.length > 0) {
        productId = products.data[0].id;
      } else {
        const product = await stripe.products.create({ name: newName });
        productId = product.id;
      }
      const price = await stripe.prices.create({
        product: productId,
        unit_amount: newPriceCents,
        currency: "usd",
      });
      stripePriceId = price.id;
    } catch (err) {
      console.error("Stripe price creation error:", err);
      // Don't fail the save — admin can retry
    }
  }

  const result = await query(
    `UPDATE acting_class_packages SET
       name = COALESCE($1, name),
       description = CASE WHEN $2::text IS NOT NULL THEN $2 ELSE description END,
       price_cents = COALESCE($3, price_cents),
       stripe_price_id = CASE WHEN $4::text IS NOT NULL THEN $4 ELSE stripe_price_id END,
       sort_order = COALESCE($5, sort_order),
       is_active = COALESCE($6, is_active),
       updated_at = NOW()
     WHERE id = $7 RETURNING *`,
    [b.name ?? null, b.description ?? null, b.price_cents ?? null, stripePriceId, b.sort_order ?? null, b.is_active ?? null, id]
  );
  return c.json(result.rows[0]);
});

app.delete("/api/admin/classes/packages/:id", clerkAuth, adminAuth, async (c) => {
  await query(`DELETE FROM acting_class_packages WHERE id = $1`, [Number(c.req.param("id"))]);
  return c.json({ success: true });
});

app.get("/api/admin/classes/dates", clerkAuth, adminAuth, async (c) => {
  const result = await query(`
    SELECT d.*, p.name AS package_name, p.price_cents, p.stripe_price_id,
           s.spots_remaining AS session_spots_remaining, s.total_capacity AS session_total_capacity, s.id AS session_id
    FROM acting_class_dates d
    JOIN acting_class_packages p ON p.id = d.package_id
    LEFT JOIN acting_class_sessions s ON s.id = d.session_id
    ORDER BY d.date DESC, p.sort_order
  `);
  return c.json(result.rows);
});

app.post("/api/admin/classes/dates", clerkAuth, adminAuth, async (c) => {
  const b = await c.req.json<{ package_id: number; date: string; time?: string; capacity?: number; session_capacity?: number }>();
  const cap = b.capacity ?? 12;
  const sessionCap = b.session_capacity ?? 15;

  // Upsert a shared session for this date
  const sessionRes = await query(
    `INSERT INTO acting_class_sessions (date, total_capacity, spots_remaining)
     VALUES ($1, $2, $2)
     ON CONFLICT (date) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [b.date, sessionCap]
  );
  const session = sessionRes.rows[0];

  const result = await query(
    `INSERT INTO acting_class_dates (package_id, session_id, date, time, capacity, spots_remaining)
     VALUES ($1, $2, $3, $4, $5, $5) RETURNING *`,
    [b.package_id, session.id, b.date, b.time ?? "2:00 PM", cap]
  );
  return c.json({ ...result.rows[0], session_spots_remaining: session.spots_remaining, session_total_capacity: session.total_capacity }, 201);
});

app.patch("/api/admin/classes/sessions/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const b = await c.req.json<{ total_capacity?: number }>();
  if (b.total_capacity !== undefined) {
    const diff = b.total_capacity;
    await query(
      `UPDATE acting_class_sessions
       SET total_capacity = $1,
           spots_remaining = GREATEST(0, spots_remaining + ($1 - total_capacity)),
           updated_at = NOW()
       WHERE id = $2`,
      [diff, id]
    );
  }
  const res = await query(`SELECT * FROM acting_class_sessions WHERE id = $1`, [id]);
  return c.json(res.rows[0]);
});

app.patch("/api/admin/classes/dates/:id", clerkAuth, adminAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const b = await c.req.json<Record<string, unknown>>();
  const result = await query(
    `UPDATE acting_class_dates SET
       package_id = COALESCE($1, package_id),
       date = COALESCE($2, date),
       time = COALESCE($3, time),
       capacity = COALESCE($4, capacity),
       spots_remaining = COALESCE($5, spots_remaining),
       is_active = COALESCE($6, is_active),
       updated_at = NOW()
     WHERE id = $7 RETURNING *`,
    [b.package_id ?? null, b.date ?? null, b.time ?? null, b.capacity ?? null, b.spots_remaining ?? null, b.is_active ?? null, id]
  );
  if (!result.rows[0]) return c.json({ error: "Not found" }, 404);
  return c.json(result.rows[0]);
});

app.delete("/api/admin/classes/dates/:id", clerkAuth, adminAuth, async (c) => {
  await query(`DELETE FROM acting_class_dates WHERE id = $1`, [Number(c.req.param("id"))]);
  return c.json({ success: true });
});

app.get("/api/admin/classes/registrations", clerkAuth, adminAuth, async (c) => {
  const result = await query(`
    SELECT r.*, p.name AS package_name, d.date AS class_date, d.time AS class_time, p.price_cents
    FROM acting_class_registrations r
    JOIN acting_class_dates d ON d.id = r.date_id
    JOIN acting_class_packages p ON p.id = d.package_id
    ORDER BY r.created_at DESC
    LIMIT 200
  `);
  return c.json(result.rows);
});

app.get("/api/admin/classes/waitlist", clerkAuth, adminAuth, async (c) => {
  const result = await query(`SELECT * FROM acting_class_waitlist ORDER BY created_at DESC`);
  return c.json(result.rows);
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
app.use("/*", serveStatic({ root: "./dist/client" }));
app.get("/*", async (c) => {
  return c.html(
    (await import("node:fs")).readFileSync("./dist/client/index.html", "utf-8")
  );
});

// ─── Start server ────────────────────────────────────────────────────────────
const port = Number(process.env.PORT) || 3000;

async function startServer() {
  try {
    await runMigrations();
  } catch (err) {
    console.error("Migration error (non-fatal, continuing):", err);
  }

  // Independent, so a subscription sync failure can't stop payments from being recorded.
  const runStripeSync = () => {
    syncStripeSubscriptions().catch((err) => console.error("[stripe-sync] subscriptions failed (non-fatal):", err));
    syncStripePayments().catch((err) => console.error("[stripe-sync] payments failed (non-fatal):", err));  };
  runStripeSync();
  setInterval(runStripeSync, 60 * 60 * 1000);

  try {
    const ADMIN_EMAILS = ["romediastudios@gmail.com"];
    await query(
      `UPDATE users SET role = 'admin' WHERE email = ANY($1::text[]) AND role != 'admin'`,
      [ADMIN_EMAILS]
    );
  } catch (err) {
    console.error("Admin role sync error (non-fatal, continuing):", err);
  }

  try {
    serve({ fetch: app.fetch, port }, () => {
      console.log(`ReelMotion server running on port ${port}`);
    });
  } catch (err) {
    console.error("FATAL: Failed to start HTTP server:", err);
    process.exit(1);
  }
}

startServer();

export default app;
