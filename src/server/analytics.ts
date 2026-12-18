import { query } from "./db.js";

const MONTHLY_PRICE = 4.99;
const YEARLY_PRICE = 24.99;

export const RANGE_OPTIONS = [7, 30, 60, 90, 365] as const;

export function parseRange(raw: string | undefined): number | null {
  if (raw === "all") return null;
  const n = Number(raw);
  return (RANGE_OPTIONS as readonly number[]).includes(n) ? n : 30;
}

// Each user's current subscription: a live one if they have it, otherwise the most recent.
const LATEST_SUB = `
  SELECT DISTINCT ON (s.user_id) s.*
  FROM subscriptions s
  WHERE s.stripe_subscription_id IS NOT NULL
  ORDER BY s.user_id, (s.status IN ('active', 'trialing', 'past_due')) DESC, s.updated_at DESC`;

// How a member's state reads in lists.
const MEMBER_STATE = `
  CASE
    WHEN ls.status = 'trialing' AND ls.cancel_at_period_end THEN 'Trial (canceling)'
    WHEN ls.status = 'trialing' THEN 'Free trial'
    WHEN ls.status = 'active' AND ls.cancel_at_period_end THEN 'Paying (canceling)'
    WHEN ls.status = 'active' THEN 'Paying'
    WHEN ls.status = 'past_due' THEN 'Past due'
    WHEN ls.status = 'canceled' THEN 'Canceled'
    WHEN ls.status IS NOT NULL THEN INITCAP(REPLACE(ls.status, '_', ' '))
    ELSE 'Free account'
  END`;

const num = (v: unknown) => Number(v ?? 0);
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

// ─── Overview ────────────────────────────────────────────────────────────────

export async function overview(days: number) {
  const snapshot = await query(`
    WITH ls AS (${LATEST_SUB})
    SELECT
      COUNT(*) FILTER (WHERE status = 'active')::int AS paying,
      COUNT(*) FILTER (WHERE status = 'active' AND plan = 'monthly')::int AS paying_monthly,
      COUNT(*) FILTER (WHERE status = 'active' AND plan = 'yearly')::int AS paying_yearly,
      COUNT(*) FILTER (WHERE status = 'trialing')::int AS trialing,
      COUNT(*) FILTER (WHERE status IN ('active', 'trialing') AND cancel_at_period_end)::int AS cancel_scheduled,
      COUNT(*) FILTER (WHERE status = 'active' AND cancel_at_period_end AND plan = 'monthly')::int AS at_risk_monthly,
      COUNT(*) FILTER (WHERE status = 'active' AND cancel_at_period_end AND plan = 'yearly')::int AS at_risk_yearly,
      COUNT(*) FILTER (WHERE status = 'trialing' AND NOT COALESCE(cancel_at_period_end, false) AND plan = 'monthly')::int AS trial_staying_monthly,
      COUNT(*) FILTER (WHERE status = 'trialing' AND NOT COALESCE(cancel_at_period_end, false) AND plan = 'yearly')::int AS trial_staying_yearly,
      COUNT(*) FILTER (WHERE status = 'past_due')::int AS past_due,
      COUNT(*) FILTER (WHERE status IN ('active', 'trialing', 'past_due', 'canceled', 'unpaid', 'paused'))::int AS ever_members
    FROM ls`);
  const totals = await query(`
    SELECT
      (SELECT COUNT(*)::int FROM users WHERE clerk_user_id NOT LIKE 'seed_viewer_%') AS accounts,
      (SELECT COUNT(*)::int FROM videos WHERE is_published = true) AS videos,
      (SELECT COUNT(*)::int FROM series) AS series,
      (SELECT COALESCE(SUM(last_position_seconds), 0) FROM playback_history) AS est_all_time_seconds`);

  // Activity for this period and the one before it, for comparison.
  const periodSql = `
    SELECT
      (SELECT COUNT(*)::int FROM users WHERE created_at >= $1 AND created_at < $2
         AND clerk_user_id NOT LIKE 'seed_viewer_%') AS signups,
      (SELECT COUNT(*)::int FROM subscriptions WHERE trial_end IS NOT NULL AND started_at >= $1 AND started_at < $2) AS trials_started,
      (SELECT COUNT(*)::int FROM payments WHERE billing_reason = 'subscription_create' AND paid_at >= $1 AND paid_at < $2) AS paid_starts,
      (SELECT COUNT(*)::int FROM payments WHERE is_trial_conversion AND paid_at >= $1 AND paid_at < $2) AS trial_conversions,
      (SELECT COUNT(*)::int FROM subscriptions WHERE trial_end >= $1 AND trial_end < LEAST($2, NOW())
         AND started_at IS NOT NULL) AS trials_ended,
      (SELECT COALESCE(SUM(amount_cents), 0)::int FROM payments WHERE paid_at >= $1 AND paid_at < $2) AS revenue_cents,
      (SELECT COUNT(DISTINCT COALESCE(user_id::text, customer_email))::int FROM payments WHERE paid_at >= $1 AND paid_at < $2) AS paying_customers,
      (SELECT COUNT(*)::int FROM subscriptions WHERE canceled_at >= $1 AND canceled_at < $2) AS cancel_requests,
      (SELECT COUNT(*)::int FROM subscriptions WHERE ended_at >= $1 AND ended_at < $2) AS churned,
      (SELECT COUNT(*)::int FROM account_deletions WHERE deleted_at >= $1 AND deleted_at < $2) AS deletions,
      (SELECT COALESCE(SUM(seconds), 0) FROM watch_daily WHERE day >= $1::date AND day < $2::date) AS watch_seconds,
      (SELECT COUNT(DISTINCT user_id)::int FROM watch_daily WHERE day >= $1::date AND day < $2::date) AS viewers,
      (SELECT COUNT(DISTINCT user_id)::int FROM playback_history WHERE last_watched_at >= $1 AND last_watched_at < $2) AS active_viewers`;
  const now = new Date();
  const start = new Date(now.getTime() - days * 86_400_000);
  const prevStart = new Date(start.getTime() - days * 86_400_000);
  // The current period ends tomorrow so today's watch_daily rows (dated today) are included;
  // nothing else has future timestamps, so other counts are unaffected.
  const end = new Date(now.getTime() + 86_400_000);
  const [cur, prev] = await Promise.all([
    query(periodSql, [start.toISOString(), end.toISOString()]),
    query(periodSql, [prevStart.toISOString(), start.toISOString()]),
  ]);

  const s = snapshot.rows[0];
  const t = totals.rows[0];
  const p = cur.rows[0];
  const q = prev.rows[0];

  const mrr = num(s.paying_monthly) * MONTHLY_PRICE + (num(s.paying_yearly) * YEARLY_PRICE) / 12;
  const atRiskMrr = num(s.at_risk_monthly) * MONTHLY_PRICE + (num(s.at_risk_yearly) * YEARLY_PRICE) / 12;
  // Projected ARR: paying members who will renew, for a full year, plus trial
  // members who haven't canceled, if they pay for one month (or the yearly plan
  // once) after the trial, and if they stay a full year after the trial.
  const renewingArr = (mrr - atRiskMrr) * 12;
  const trialMonthly = num(s.trial_staying_monthly);
  const trialYearly = num(s.trial_staying_yearly);
  const projectedArr1Month = renewingArr + trialMonthly * MONTHLY_PRICE + trialYearly * YEARLY_PRICE;
  const projectedArr1Year = renewingArr + trialMonthly * MONTHLY_PRICE * 12 + trialYearly * YEARLY_PRICE;
  const churnBase = num(s.paying) + num(p.churned);

  const period = (r: Record<string, unknown>) => ({
    signups: num(r.signups),
    trialsStarted: num(r.trials_started),
    paidStarts: num(r.paid_starts),
    trialConversions: num(r.trial_conversions),
    trialsEnded: num(r.trials_ended),
    revenue: round(num(r.revenue_cents) / 100),
    payingCustomers: num(r.paying_customers),
    cancelRequests: num(r.cancel_requests),
    churned: num(r.churned),
    deletions: num(r.deletions),
    watchHours: round(num(r.watch_seconds) / 3600, 1),
    viewers: num(r.viewers),
    activeViewers: num(r.active_viewers),
  });

  const current = period(p);
  return {
    days,
    snapshot: {
      paying: num(s.paying),
      payingMonthly: num(s.paying_monthly),
      payingYearly: num(s.paying_yearly),
      trialing: num(s.trialing),
      cancelScheduled: num(s.cancel_scheduled),
      pastDue: num(s.past_due),
      everMembers: num(s.ever_members),
      accounts: num(t.accounts),
      freeAccounts: Math.max(0, num(t.accounts) - num(s.paying) - num(s.trialing) - num(s.past_due)),
      mrr: round(mrr),
      arr: round(mrr * 12),
      atRiskMrr: round(atRiskMrr),
      renewingArr: round(renewingArr),
      trialsStaying: trialMonthly + trialYearly,
      trialsStayingMonthly: trialMonthly,
      trialsStayingYearly: trialYearly,
      projectedArr1Month: round(projectedArr1Month),
      projectedArr1Year: round(projectedArr1Year),
      videos: num(t.videos),
      series: num(t.series),
      estAllTimeWatchHours: round(num(t.est_all_time_seconds) / 3600, 1),
    },
    current,
    previous: period(q),
    rates: {
      // Of trials that reached their end date in this period, how many paid.
      trialConversion: current.trialsEnded > 0 ? round((current.trialConversions / current.trialsEnded) * 100, 1) : null,
      // New sign-ups who started a trial or paid in the same period.
      signupToMember: current.signups > 0
        ? round(((current.trialsStarted + current.paidStarts) / current.signups) * 100, 1)
        : null,
      churn: churnBase > 0 ? round((current.churned / churnBase) * 100, 1) : null,
      arpu: current.payingCustomers > 0 ? round(current.revenue / current.payingCustomers) : null,
      avgWatchMinutesPerViewer: current.viewers > 0 ? round((current.watchHours * 60) / current.viewers, 1) : null,
    },
    charts: await charts(days),
  };
}

async function charts(days: number) {
  const bucket = days > 90 ? "week" : "day";
  const result = await query(
    `WITH buckets AS (
       SELECT generate_series(date_trunc('${bucket}', NOW() - ($1 || ' days')::interval), date_trunc('${bucket}', NOW()), '1 ${bucket}') AS b
     )
     SELECT
       TO_CHAR(b, 'YYYY-MM-DD') AS date,
       (SELECT COUNT(*) FROM users u WHERE date_trunc('${bucket}', u.created_at) = b AND u.clerk_user_id NOT LIKE 'seed_viewer_%')::int AS signups,
       (SELECT COUNT(*) FROM subscriptions s WHERE s.trial_end IS NOT NULL AND date_trunc('${bucket}', s.started_at) = b)::int AS trials,
       (SELECT COUNT(*) FROM payments p WHERE p.billing_reason = 'subscription_create' AND date_trunc('${bucket}', p.paid_at) = b)::int AS paid_starts,
       (SELECT COUNT(*) FROM payments p WHERE p.is_trial_conversion AND date_trunc('${bucket}', p.paid_at) = b)::int AS conversions,
       (SELECT COALESCE(SUM(p.amount_cents), 0) FROM payments p WHERE date_trunc('${bucket}', p.paid_at) = b)::int AS revenue_cents,
       (SELECT COUNT(*) FROM subscriptions s WHERE date_trunc('${bucket}', s.canceled_at) = b)::int AS cancellations,
       (SELECT COALESCE(SUM(w.seconds), 0) FROM watch_daily w WHERE date_trunc('${bucket}', w.day::timestamptz) = b) AS watch_seconds
     FROM buckets ORDER BY b`,
    [String(days)]
  );
  return {
    bucket,
    series: result.rows.map((r) => ({
      date: r.date as string,
      signups: num(r.signups),
      trials: num(r.trials),
      paidStarts: num(r.paid_starts),
      conversions: num(r.conversions),
      revenue: round(num(r.revenue_cents) / 100),
      cancellations: num(r.cancellations),
      watchHours: round(num(r.watch_seconds) / 3600, 2),
    })),
  };
}

// ─── Detail lists ────────────────────────────────────────────────────────────

type ColumnType = "text" | "date" | "money" | "number" | "hours";
interface Table {
  title: string;
  columns: { key: string; label: string; type?: ColumnType }[];
  rows: Record<string, unknown>[];
}

const USER_COLUMNS: Table["columns"] = [
  { key: "email", label: "Email" },
  { key: "name", label: "Name" },
  { key: "state", label: "Status" },
  { key: "plan", label: "Plan" },
];

function since(days: number | null, column: string): string {
  return days === null ? "TRUE" : `${column} >= NOW() - INTERVAL '${days} days'`;
}

export const DETAIL_METRICS = [
  "signups", "paying", "trials", "cancellations", "past-due", "revenue", "conversions", "watch", "deletions",
] as const;
export type DetailMetric = (typeof DETAIL_METRICS)[number];

export async function details(metric: DetailMetric, days: number | null): Promise<{ title: string; description: string; tables: Table[] }> {
  switch (metric) {
    case "signups": {
      const rows = await query(`
        WITH ls AS (${LATEST_SUB})
        SELECT u.email, u.display_name AS name, ${MEMBER_STATE} AS state, ls.plan,
          u.created_at AS joined,
          (SELECT MAX(last_watched_at) FROM playback_history ph WHERE ph.user_id = u.id) AS last_watched,
          COALESCE((SELECT SUM(seconds) FROM watch_daily w WHERE w.user_id = u.id), 0) / 3600.0 AS watch_hours,
          CASE WHEN u.email_opt_out THEN 'Yes' ELSE '' END AS unsubscribed
        FROM users u
        LEFT JOIN ls ON ls.user_id = u.id
        WHERE u.clerk_user_id NOT LIKE 'seed_viewer_%' AND ${since(days, "u.created_at")}
        ORDER BY u.created_at DESC`);
      return {
        title: "Sign-ups",
        description: "Every account created in this period and where each person is now.",
        tables: [{
          title: `${rows.rows.length} accounts`,
          columns: [...USER_COLUMNS, { key: "joined", label: "Joined", type: "date" },
            { key: "last_watched", label: "Last watched", type: "date" },
            { key: "watch_hours", label: "Watch time", type: "hours" },
            { key: "unsubscribed", label: "Unsubscribed" }],
          rows: rows.rows,
        }],
      };
    }
    case "paying":
    case "trials":
    case "past-due": {
      const statusFilter = metric === "paying" ? "ls.status = 'active'" : metric === "trials" ? "ls.status = 'trialing'" : "ls.status = 'past_due'";
      const rows = await query(`
        WITH ls AS (${LATEST_SUB})
        SELECT u.email, u.display_name AS name, ${MEMBER_STATE} AS state, ls.plan,
          ls.started_at, ls.trial_end, ls.period_end_date AS next_charge,
          CASE WHEN ls.cancel_at_period_end THEN 'Yes' ELSE '' END AS canceling,
          COALESCE((SELECT SUM(amount_cents) FROM payments p WHERE p.user_id = u.id), 0) / 100.0 AS lifetime_paid
        FROM ls JOIN users u ON u.id = ls.user_id
        WHERE ${statusFilter}
        ORDER BY ls.started_at DESC NULLS LAST`);
      const title = metric === "paying" ? "Paying members" : metric === "trials" ? "Free trials" : "Past due";
      return {
        title,
        description: metric === "trials"
          ? "Members currently in a free trial and when it ends. These show their current state, not just this period."
          : "Current members in this state. These show their current state, not just this period.",
        tables: [{
          title: `${rows.rows.length} members`,
          columns: [...USER_COLUMNS, { key: "started_at", label: "Started", type: "date" },
            { key: "trial_end", label: "Trial ends", type: "date" },
            { key: "next_charge", label: "Next charge / ends", type: "date" },
            { key: "canceling", label: "Canceling" },
            { key: "lifetime_paid", label: "Paid to date", type: "money" }],
          rows: rows.rows,
        }],
      };
    }
    case "cancellations": {
      const [scheduled, ended] = await Promise.all([
        query(`
          WITH ls AS (${LATEST_SUB})
          SELECT u.email, u.display_name AS name, ${MEMBER_STATE} AS state, ls.plan,
            ls.canceled_at, ls.period_end_date AS access_ends
          FROM ls JOIN users u ON u.id = ls.user_id
          WHERE ls.status IN ('active', 'trialing') AND ls.cancel_at_period_end
          ORDER BY ls.canceled_at DESC NULLS LAST`),
        query(`
          SELECT u.email, u.display_name AS name, s.plan, s.canceled_at, s.ended_at,
            COALESCE((SELECT SUM(amount_cents) FROM payments p WHERE p.stripe_subscription_id = s.stripe_subscription_id), 0) / 100.0 AS lifetime_paid
          FROM subscriptions s JOIN users u ON u.id = s.user_id
          WHERE s.ended_at IS NOT NULL AND ${since(days, "s.ended_at")}
          ORDER BY s.ended_at DESC`),
      ]);
      return {
        title: "Cancellations",
        description: "Members who turned off auto-renew (still have access until their date), and memberships that have ended in this period.",
        tables: [
          {
            title: `Canceling, still active (${scheduled.rows.length})`,
            columns: [...USER_COLUMNS, { key: "canceled_at", label: "Canceled on", type: "date" },
              { key: "access_ends", label: "Access ends", type: "date" }],
            rows: scheduled.rows,
          },
          {
            title: `Ended (${ended.rows.length})`,
            columns: [{ key: "email", label: "Email" }, { key: "name", label: "Name" }, { key: "plan", label: "Plan" },
              { key: "canceled_at", label: "Canceled on", type: "date" },
              { key: "ended_at", label: "Ended", type: "date" },
              { key: "lifetime_paid", label: "Paid to date", type: "money" }],
            rows: ended.rows,
          },
        ],
      };
    }
    case "revenue":
    case "conversions": {
      const rows = await query(`
        SELECT COALESCE(u.email, p.customer_email) AS email, u.display_name AS name,
          p.amount_cents / 100.0 AS amount, p.paid_at,
          CASE
            WHEN p.is_trial_conversion THEN 'Trial converted'
            WHEN p.billing_reason = 'subscription_create' THEN 'New membership'
            WHEN p.billing_reason = 'subscription_cycle' THEN 'Renewal'
            WHEN p.billing_reason = 'subscription_update' THEN 'Plan change'
            ELSE INITCAP(REPLACE(COALESCE(p.billing_reason, 'payment'), '_', ' '))
          END AS kind
        FROM payments p LEFT JOIN users u ON u.id = p.user_id
        WHERE ${since(days, "p.paid_at")} ${metric === "conversions" ? "AND p.is_trial_conversion" : ""}
        ORDER BY p.paid_at DESC`);
      const total = rows.rows.reduce((sum, r) => sum + num(r.amount), 0);
      return {
        title: metric === "revenue" ? "Revenue" : "Trial conversions",
        description: metric === "revenue"
          ? `Every successful payment in this period. Total: $${total.toFixed(2)}.`
          : "Members whose free trial turned into their first paid month.",
        tables: [{
          title: `${rows.rows.length} payments`,
          columns: [{ key: "email", label: "Email" }, { key: "name", label: "Name" }, { key: "kind", label: "Type" },
            { key: "amount", label: "Amount", type: "money" }, { key: "paid_at", label: "Paid", type: "date" }],
          rows: rows.rows,
        }],
      };
    }
    case "deletions": {
      const rows = await query(`
        SELECT email, display_name AS name, deleted_at, joined_at,
          CASE source WHEN 'self' THEN 'Member, in the app' WHEN 'clerk' THEN 'Member, via account settings'
            ELSE 'Admin' || COALESCE(' (' || deleted_by || ')', '') END AS deleted_by,
          CASE
            WHEN membership_status IN ('active', 'past_due') THEN 'Paying'
            WHEN membership_status = 'trialing' THEN 'Free trial'
            WHEN membership_status IS NOT NULL THEN 'Former member'
            ELSE 'Free account'
          END AS was,
          plan, lifetime_paid_cents / 100.0 AS lifetime_paid, watch_seconds / 3600.0 AS watch_hours
        FROM account_deletions
        WHERE ${since(days, "deleted_at")}
        ORDER BY deleted_at DESC`);
      return {
        title: "Account deletions",
        description: "Accounts deleted in this period, what they were at the time, and who deleted them. Recording started December 7, 2026.",
        tables: [{
          title: `${rows.rows.length} deleted`,
          columns: [{ key: "email", label: "Email" }, { key: "name", label: "Name" },
            { key: "deleted_at", label: "Deleted", type: "date" }, { key: "deleted_by", label: "Deleted by" },
            { key: "was", label: "Was" }, { key: "plan", label: "Plan" },
            { key: "joined_at", label: "Joined", type: "date" },
            { key: "lifetime_paid", label: "Paid to date", type: "money" },
            { key: "watch_hours", label: "Watch time", type: "hours" }],
          rows: rows.rows,
        }],
      };
    }
    case "watch": {
      const range = since(days, "w.day::timestamptz");
      const [byTitle, byViewer, byDay] = await Promise.all([
        query(`
          SELECT v.title, COALESCE(s.title, '') AS series,
            SUM(w.seconds) / 3600.0 AS hours,
            COUNT(DISTINCT w.user_id)::int AS viewers,
            (SUM(w.seconds) / NULLIF(COUNT(DISTINCT w.user_id), 0)) / 60.0 AS minutes_per_viewer,
            (SELECT COUNT(*) FROM playback_history ph WHERE ph.video_id = v.id AND ph.completed)::int AS completions_all_time
          FROM watch_daily w JOIN videos v ON v.id = w.video_id LEFT JOIN series s ON s.id = v.series_id
          WHERE ${range}
          GROUP BY v.id, v.title, s.title ORDER BY hours DESC`),
        query(`
          SELECT u.email, u.display_name AS name,
            SUM(w.seconds) / 3600.0 AS hours,
            COUNT(DISTINCT w.video_id)::int AS titles,
            COUNT(DISTINCT w.day)::int AS days_active,
            MAX(w.day) AS last_watched
          FROM watch_daily w JOIN users u ON u.id = w.user_id
          WHERE ${range}
          GROUP BY u.id, u.email, u.display_name ORDER BY hours DESC`),
        query(`
          SELECT w.day, SUM(w.seconds) / 3600.0 AS hours, COUNT(DISTINCT w.user_id)::int AS viewers,
            COUNT(DISTINCT w.video_id)::int AS titles
          FROM watch_daily w WHERE ${range}
          GROUP BY w.day ORDER BY w.day DESC`),
      ]);
      return {
        title: "Watch time",
        description: "Actual time watched, counted as people play videos. Tracking started December 4, 2026; earlier viewing is only an estimate and isn't included here.",
        tables: [
          {
            title: "By title",
            columns: [{ key: "title", label: "Title" }, { key: "series", label: "Series" },
              { key: "hours", label: "Watch time", type: "hours" }, { key: "viewers", label: "Viewers", type: "number" },
              { key: "minutes_per_viewer", label: "Avg min / viewer", type: "number" },
              { key: "completions_all_time", label: "Finished (all time)", type: "number" }],
            rows: byTitle.rows,
          },
          {
            title: "By viewer",
            columns: [{ key: "email", label: "Email" }, { key: "name", label: "Name" },
              { key: "hours", label: "Watch time", type: "hours" }, { key: "titles", label: "Titles", type: "number" },
              { key: "days_active", label: "Days watched", type: "number" },
              { key: "last_watched", label: "Last watched", type: "date" }],
            rows: byViewer.rows,
          },
          {
            title: "By day",
            columns: [{ key: "day", label: "Day", type: "date" }, { key: "hours", label: "Watch time", type: "hours" },
              { key: "viewers", label: "Viewers", type: "number" }, { key: "titles", label: "Titles", type: "number" }],
            rows: byDay.rows,
          },
        ],
      };
    }
  }
}
