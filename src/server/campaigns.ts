import crypto from "crypto";
import type Stripe from "stripe";
import { query } from "./db.js";
import { stripe, TRIAL_DAYS, TRIAL_PROMO_ENDS_AT, isTrialPromoActive } from "./stripe.js";
import { layout, send } from "./email.js";
import { HAD_SERVICE_SQL } from "./access.js";

const APP_URL = process.env.APP_URL ?? "https://reelmotionapp.com";
const BONUS_DAYS = 30;

interface Recipient {
  id: number;
  email: string;
  display_name: string | null;
  stripe_subscription_id?: string | null;
}

interface Campaign {
  id: string;
  name: string;
  description: string;
  subject: string;
  marketing: boolean;
  recipientsSql: string;
  breakdownSql?: string;
  available: () => boolean;
  html: (r: Recipient, ctx: { nextChargeDate?: string; unsubscribeUrl?: string }) => string;
  // Runs before the email is sent; return false to skip this recipient.
  prepare?: (r: Recipient) => Promise<{ ok: boolean; nextChargeDate?: string; reason?: string }>;
}

const fmtDate = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
const firstName = (r: Recipient) => r.display_name?.split(" ")[0] || "there";
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

// ─── Unsubscribe links (marketing emails only) ───────────────────────────────

function unsubscribeSecret(): string {
  return process.env.EMAIL_UNSUBSCRIBE_SECRET || process.env.CLERK_SECRET_KEY || "";
}

export function unsubscribeToken(userId: number): string {
  return crypto.createHmac("sha256", unsubscribeSecret()).update(`unsub:${userId}`).digest("hex").slice(0, 32);
}

export function verifyUnsubscribeToken(userId: number, token: string): boolean {
  const expected = Buffer.from(unsubscribeToken(userId));
  const given = Buffer.from(token);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function unsubscribeUrl(userId: number): string {
  return `${APP_URL}/api/email/unsubscribe?u=${userId}&t=${unsubscribeToken(userId)}`;
}

function marketingFooter(url: string): string {
  const address = process.env.EMAIL_POSTAL_ADDRESS;
  return `<p class="small">You're receiving this because you have a ReelMotion account.
    <a href="${url}" style="color:#E8001D;">Unsubscribe</a> from updates like this.${address ? `<br/>${escapeHtml(address)}` : ""}</p>`;
}

// ─── Stripe: add a free month to an active subscription ──────────────────────

async function grantBonusMonth(subscriptionId: string): Promise<{ ok: boolean; nextChargeDate?: string; reason?: string }> {
  const sub = (await stripe.subscriptions.retrieve(subscriptionId)) as Stripe.Subscription;
  const item = sub.items.data[0] as (Stripe.SubscriptionItem & { current_period_end?: number }) | undefined;

  if (sub.metadata?.bonus_month_granted === "true") {
    const end = sub.trial_end ?? item?.current_period_end;
    return { ok: true, nextChargeDate: end ? fmtDate(new Date(end * 1000)) : undefined };
  }
  // A dashboard "Add free trial" leaves a trial phase that ends at the current period end.
  const scheduledTrial = sub.status === "trialing" && !!sub.schedule;
  if (sub.status === "trialing" && !scheduledTrial) return { ok: false, reason: "already on a free trial" };
  if (sub.status !== "active" && !scheduledTrial) return { ok: false, reason: `subscription is ${sub.status}` };
  const periodEnd = sub.trial_end ?? item?.current_period_end;
  if (!periodEnd) return { ok: false, reason: "no billing period on subscription" };

  // Stripe rejects trial_end changes on a subscription controlled by a schedule. Releasing the
  // schedule detaches it and leaves the subscription exactly as it is now.
  if (sub.schedule) {
    const scheduleId = typeof sub.schedule === "string" ? sub.schedule : sub.schedule.id;
    await stripe.subscriptionSchedules.release(scheduleId);
  }

  // A trial on an active subscription defers the next invoice until trial_end, with no charge or credit now.
  const trialEnd = periodEnd + BONUS_DAYS * 86_400;
  await stripe.subscriptions.update(sub.id, {
    trial_end: trialEnd,
    proration_behavior: "none",
    metadata: { ...sub.metadata, bonus_month_granted: "true" },
  });
  return { ok: true, nextChargeDate: fmtDate(new Date(trialEnd * 1000)) };
}

// ─── Campaigns ───────────────────────────────────────────────────────────────

const CAMPAIGNS: Campaign[] = [
  {
    id: "paid-bonus-month",
    name: "Current subscribers: free month",
    description:
      "Adds a free month to every paying subscription in Stripe (next charge moves back 30 days), then emails them the new date. Members on the December free trial are skipped.",
    subject: "A thank-you from ReelMotion: your next month is on us",
    marketing: false,
    available: () => true,
    recipientsSql: `
      SELECT DISTINCT ON (u.id) u.id, u.email, u.display_name, s.stripe_subscription_id
      FROM users u
      JOIN subscriptions s ON s.user_id = u.id
      WHERE s.status IN ('active', 'trialing') AND s.stripe_subscription_id IS NOT NULL
        AND u.email IS NOT NULL AND u.email <> ''
      ORDER BY u.id, s.updated_at DESC`,
    prepare: (r) => grantBonusMonth(r.stripe_subscription_id!),
    html: (r, ctx) =>
      layout(`
        <div class="card">
          <div class="badge">FREE MONTH ADDED</div>
          <h1>Your next month is on us, ${escapeHtml(firstName(r))}.</h1>
          <p>This December every new ReelMotion member gets their first month free, and we didn't want you to miss out. So we've added a free month to your membership.</p>
          <p>Your next payment has moved to <strong>${ctx.nextChargeDate ?? "one month later"}</strong>. Your membership stays fully active the whole time.</p>
          <p>You can cancel anytime from your Account settings.</p>
          <a class="btn" href="${APP_URL}/browse">Keep Watching</a>
        </div>
        <p>Thanks for supporting independent film.<br/>The ReelMotion Team</p>
      `),
  },
  {
    id: "free-month-invite",
    name: "Signed-in users: come back for your free month",
    description:
      "Invites everyone with an account who has never subscribed to start their free month before the promo ends. Includes an unsubscribe link; people who unsubscribed are skipped.",
    subject: "Your free month of ReelMotion is waiting",
    marketing: true,
    available: isTrialPromoActive,
    recipientsSql: `
      SELECT u.id, u.email, u.display_name
      FROM users u
      WHERE u.role NOT IN ('admin', 'creator')
        AND u.email IS NOT NULL AND u.email <> ''
        AND u.clerk_user_id NOT LIKE 'seed_viewer_%'
        AND COALESCE(u.email_opt_out, false) = false
        AND NOT EXISTS (
          SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.${HAD_SERVICE_SQL}
        )`,
    // Explains who isn't in the list, so the count can be sanity-checked.
    breakdownSql: `
      SELECT
        COUNT(*)::int AS total_accounts,
        COUNT(*) FILTER (WHERE u.role IN ('admin', 'creator'))::int AS staff,
        COUNT(*) FILTER (WHERE u.clerk_user_id LIKE 'seed_viewer_%')::int AS sample_accounts,
        COUNT(*) FILTER (WHERE u.email IS NULL OR u.email = '')::int AS no_email,
        COUNT(*) FILTER (WHERE COALESCE(u.email_opt_out, false))::int AS unsubscribed,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status IN ('active', 'trialing', 'past_due')
        ))::int AS current_members,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.${HAD_SERVICE_SQL}
        ) AND NOT EXISTS (
          SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status IN ('active', 'trialing', 'past_due')
        ))::int AS former_members
      FROM users u`,
    html: (r, ctx) => {
      const lastDay = fmtDate(new Date(TRIAL_PROMO_ENDS_AT.getTime() - 86_400_000));
      return layout(`
        <div class="card">
          <div class="badge">LIMITED TIME</div>
          <h1>Your free month is waiting, ${escapeHtml(firstName(r))}.</h1>
          <p>Join ReelMotion by <strong>${lastDay}</strong> and get <strong>${TRIAL_DAYS} days free</strong>: every film, every series, and new releases as they drop.</p>
          <p>After your free month it's $4.99/month (or $24.99/year). Cancel anytime before your trial ends and you won't be charged.</p>
          <a class="btn" href="${APP_URL}/subscribe">Start My Free Month</a>
        </div>
        ${ctx.unsubscribeUrl ? marketingFooter(ctx.unsubscribeUrl) : ""}
      `);
    },
  },
];

function findCampaign(id: string): Campaign | undefined {
  return CAMPAIGNS.find((c) => c.id === id);
}

async function pendingRecipients(c: Campaign): Promise<{ eligible: number; pending: Recipient[] }> {
  const all = await query<Recipient>(c.recipientsSql);
  const sent = await query<{ user_id: number }>("SELECT user_id FROM email_campaign_sends WHERE campaign = $1", [c.id]);
  const sentIds = new Set(sent.rows.map((r) => r.user_id));
  return { eligible: all.rows.length, pending: all.rows.filter((r) => !sentIds.has(r.id)) };
}

export async function listCampaigns() {
  return Promise.all(
    CAMPAIGNS.map(async (c) => {
      const { eligible, pending } = await pendingRecipients(c);
      const sample: Recipient = { id: 0, email: "", display_name: "Jordan" };
      const breakdown = c.breakdownSql ? (await query(c.breakdownSql)).rows[0] ?? null : null;
      return {
        breakdown,
        recipients: pending.slice(0, 500).map((r) => ({ email: r.email, name: r.display_name })),
        id: c.id,
        name: c.name,
        description: c.description,
        subject: c.subject,
        available: c.available(),
        eligible,
        pending: pending.length,
        already_sent: eligible - pending.length,
        preview_html: c.html(sample, {
          nextChargeDate: fmtDate(new Date(Date.now() + 60 * 86_400_000)),
          unsubscribeUrl: c.marketing ? "#" : undefined,
        }),
      };
    })
  );
}

export async function sendTestCampaign(id: string, to: string, adminUserId: number): Promise<boolean> {
  const c = findCampaign(id);
  if (!c) return false;
  const sample: Recipient = { id: adminUserId, email: to, display_name: "Jordan" };
  return send(
    to,
    `[TEST] ${c.subject}`,
    c.html(sample, {
      nextChargeDate: fmtDate(new Date(Date.now() + 60 * 86_400_000)),
      unsubscribeUrl: c.marketing ? unsubscribeUrl(adminUserId) : undefined,
    })
  );
}

export async function sendCampaign(id: string) {
  const c = findCampaign(id);
  if (!c) throw new Error("Unknown campaign");
  if (!c.available()) throw new Error("This campaign isn't available right now");

  const { pending } = await pendingRecipients(c);
  const result = { sent: 0, skipped: 0, failed: 0, errors: [] as string[] };

  for (const r of pending) {
    try {
      let nextChargeDate: string | undefined;
      if (c.prepare) {
        const prep = await c.prepare(r);
        if (!prep.ok) {
          result.skipped++;
          result.errors.push(`${r.email}: ${prep.reason ?? "skipped"}`);
          continue;
        }
        nextChargeDate = prep.nextChargeDate;
      }
      const ok = await send(
        r.email,
        c.subject,
        c.html(r, { nextChargeDate, unsubscribeUrl: c.marketing ? unsubscribeUrl(r.id) : undefined })
      );
      if (!ok) {
        result.failed++;
        result.errors.push(`${r.email}: email provider rejected the send`);
        continue;
      }
      await query(
        "INSERT INTO email_campaign_sends (campaign, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [c.id, r.id]
      );
      result.sent++;
    } catch (err) {
      result.failed++;
      result.errors.push(`${r.email}: ${err instanceof Error ? err.message : "error"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return result;
}
