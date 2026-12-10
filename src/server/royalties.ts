import { query } from "./db.js";
import { VIEWING_RULES } from "./viewing.js";

// Royalty periods are calendar months in UTC ("YYYY-MM"), or "all" for the catalog view.
export const ACCOUNTING_TIME_ZONE = "UTC";
export const DEFAULT_FILMMAKER_PERCENT = 60;

export const COMPENSATION_TYPES = [
  "filmmaker_watch_hour_share",
  "distributor_license_fee",
  "distributor_revenue_share",
  "reelmotion_owned_or_controlled",
  "not_eligible_for_creator_pool",
] as const;
export type CompensationType = (typeof COMPENSATION_TYPES)[number];

export function parsePeriod(raw: string | undefined): string {
  if (raw === "all") return "all";
  if (raw && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return raw;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function isMonth(period: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
}

function monthBounds(period: string) {
  const [y, m] = period.split("-").map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

export function monthHasEnded(period: string): boolean {
  return monthBounds(period).end.getTime() <= Date.now();
}

export interface PeriodRight {
  id: number; // video_rights id, or minus the contract_titles id for contract-derived rights
  rights_holder_id: number;
  name: string;
  royalty_percent: number;
  payout_cents: number;
  source: "manual" | "contract";
  contract_id: number | null;
}

export interface PeriodTitle {
  id: number;
  title: string;
  series_id: number | null;
  series_title: string | null;
  season_number: number | null;
  episode_number: number | null;
  is_published: boolean;
  compensation_type: CompensationType | null;
  effective_compensation_type: CompensationType;
  agreement_signed_at: string | null;
  agreement_reference: string | null;
  eligible: boolean;
  ineligible_reason: string | null;
  qualified_seconds: number;
  estimated_seconds: number;
  share: number; // fraction of eligible qualified time, 0..1
  attributed_cents: number;
  filmmaker_cents: number;
  reelmotion_cents: number;
  filmmaker_percent: number;
  rights: PeriodRight[];
  contract_id: number | null;
  contract_company: string | null;
}

export interface PeriodCalculation {
  period: string;
  timeZone: string;
  start: string;
  end: string;
  monthEnded: boolean;
  rules: typeof VIEWING_RULES & { defaultFilmmakerPercent: number; refundPolicy: string };
  waterfall: {
    grossCents: number;
    taxCents: number;
    feeCents: number;
    refundCents: number; // refunds issued this month, excluding their tax portion
    refundTaxCents: number;
    netCents: number; // never below zero
    shortfallCents: number; // amount by which deductions exceeded collections
    payments: number;
    refunds: number;
  };
  totalEligibleSeconds: number;
  totalExcludedSeconds: number;
  allocatedCents: number;
  unallocatedCents: number;
  filmmakerCents: number;
  reelmotionCents: number;
  titles: PeriodTitle[];
  payees: { rights_holder_id: number; name: string; payout_cents: number; titles: number }[];
  issues: { level: "blocking" | "warning"; message: string }[];
}

/** Calculates one month exactly as described in the revenue-sharing specification. */
export async function computePeriod(period: string): Promise<PeriodCalculation> {
  if (!isMonth(period)) throw new Error("Period must be a month like 2026-12");
  const { start, end } = monthBounds(period);
  const params = [start.toISOString(), end.toISOString()];

  const [payments, refunds, videos, rights, viewing] = await Promise.all([
    query<{ amount_cents: number; tax_cents: number | null; fee_cents: number | null }>(
      `SELECT amount_cents, tax_cents, fee_cents FROM payments WHERE paid_at >= $1 AND paid_at < $2`, params),
    // Refunds count in the month they're issued, so they reduce the next payout.
    query<{ amount_cents: number; orig_amount: number | null; orig_tax: number | null }>(
      `SELECT r.amount_cents, p.amount_cents AS orig_amount, p.tax_cents AS orig_tax
       FROM refunds r LEFT JOIN payments p ON p.stripe_invoice_id = r.stripe_invoice_id
       WHERE r.status = 'succeeded' AND r.refunded_at >= $1 AND r.refunded_at < $2`, params),
    query<{
      id: number; title: string; series_id: number | null; series_title: string | null; season_number: number | null;
      episode_number: number | null; is_published: boolean; compensation_type: CompensationType | null;
      agreement_signed_at: string | null; agreement_reference: string | null;
    }>(
      `SELECT v.id, v.title, v.series_id, s.title AS series_title, v.season_number, v.episode_number, v.is_published,
         v.compensation_type, TO_CHAR(v.agreement_signed_at, 'YYYY-MM-DD') AS agreement_signed_at, v.agreement_reference
       FROM videos v LEFT JOIN series s ON s.id = v.series_id
       ORDER BY s.title NULLS LAST, v.season_number NULLS LAST, v.episode_number NULLS LAST, v.title`),
    query<{ id: number; video_id: number; rights_holder_id: number; name: string; royalty_percent: number }>(
      `SELECT vr.id, vr.video_id, vr.rights_holder_id, rh.name, vr.royalty_percent
       FROM video_rights vr JOIN rights_holders rh ON rh.id = vr.rights_holder_id ORDER BY rh.name, vr.id`),
    // Titles in a licensor's catalog only count viewing on days they were in it (added day included,
    // removal day excluded); other titles count all qualified viewing in the month.
    query<{ video_id: number; tracked: string; estimated: string }>(
      `SELECT q.video_id,
         COALESCE(SUM(q.seconds) FILTER (WHERE q.source = 'tracked'), 0)::text AS tracked,
         COALESCE(SUM(q.seconds) FILTER (WHERE q.source = 'estimated'), 0)::text AS estimated
       FROM qualified_watch_daily q
       WHERE q.day >= $1::date AND q.day < $2::date
         AND (
           NOT EXISTS (SELECT 1 FROM contract_titles ct WHERE ct.video_id = q.video_id)
           OR EXISTS (
             SELECT 1 FROM contract_titles ct JOIN licensing_contracts lc ON lc.id = ct.contract_id
             WHERE ct.video_id = q.video_id AND lc.status = 'signed'
               AND q.day >= (ct.added_at AT TIME ZONE 'UTC')::date
               AND (ct.removed_at IS NULL OR q.day < (ct.removed_at AT TIME ZONE 'UTC')::date)
           )
         )
       GROUP BY q.video_id`, params),
  ]);

  // The contract terms that apply to each catalog title during this month (latest entry wins).
  const [contractEntries, contractVideos] = await Promise.all([
    query<{ entry_id: number; video_id: number; contract_id: number; revenue_share_percent: string; signed_at: string; rights_holder_id: number | null; company_name: string }>(
      `SELECT DISTINCT ON (ct.video_id) ct.id AS entry_id, ct.video_id, ct.contract_id, lc.revenue_share_percent,
         TO_CHAR(lc.signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS signed_at, l.rights_holder_id, l.company_name
       FROM contract_titles ct
       JOIN licensing_contracts lc ON lc.id = ct.contract_id
       JOIN licensors l ON l.id = lc.licensor_id
       WHERE lc.status = 'signed' AND ct.added_at < $2 AND (ct.removed_at IS NULL OR ct.removed_at > $1)
       ORDER BY ct.video_id, ct.added_at DESC`, params),
    query<{ video_id: number }>("SELECT DISTINCT video_id FROM contract_titles"),
  ]);
  const contractByVideo = new Map(contractEntries.rows.map((e) => [e.video_id, e]));
  const everInCatalog = new Set(contractVideos.rows.map((r) => r.video_id));

  const issues: PeriodCalculation["issues"] = [];

  // ── Step 1: net subscription revenue available for allocation ──
  const grossCents = payments.rows.reduce((s, p) => s + p.amount_cents, 0);
  const taxCents = payments.rows.reduce((s, p) => s + (p.tax_cents ?? 0), 0);
  const feeCents = payments.rows.reduce((s, p) => s + (p.fee_cents ?? 0), 0);
  const missingFees = payments.rows.filter((p) => p.fee_cents === null).length;
  const missingTax = payments.rows.filter((p) => p.tax_cents === null).length;
  if (missingFees) issues.push({ level: "blocking", message: `${missingFees} payment(s) are still missing Stripe's actual fee. Run "Sync with Stripe" and check again.` });
  if (missingTax) issues.push({ level: "blocking", message: `${missingTax} payment(s) are missing tax information.` });

  let refundCents = 0;
  let refundTaxCents = 0;
  for (const r of refunds.rows) {
    // Tax was already excluded when the payment came in, so only the revenue part of a refund is deducted.
    const taxShare = r.orig_amount ? (r.orig_tax ?? 0) / r.orig_amount : 0;
    const taxPart = Math.round(r.amount_cents * taxShare);
    refundTaxCents += taxPart;
    refundCents += r.amount_cents - taxPart;
  }
  const rawNet = grossCents - taxCents - feeCents - refundCents;
  const netCents = Math.max(0, rawNet);
  const shortfallCents = rawNet < 0 ? -rawNet : 0;
  if (shortfallCents) {
    issues.push({ level: "blocking", message: `Refunds and deductions exceed collections by $${(shortfallCents / 100).toFixed(2)}. Decide how to carry this before finalizing.` });
  }

  // ── Step 2: eligible titles and their qualified viewing ──
  const rightsByVideo = new Map<number, typeof rights.rows>();
  for (const r of rights.rows) rightsByVideo.set(r.video_id, [...(rightsByVideo.get(r.video_id) ?? []), r]);
  const viewingByVideo = new Map(viewing.rows.map((v) => [v.video_id, v]));

  const titles: PeriodTitle[] = videos.rows.map((v) => {
    const view = viewingByVideo.get(v.id);
    const tracked = Number(view?.tracked ?? 0);
    const estimated = Number(view?.estimated ?? 0);
    const base = {
      ...v,
      qualified_seconds: tracked + estimated,
      estimated_seconds: estimated,
      share: 0,
      attributed_cents: 0,
      filmmaker_cents: 0,
      reelmotion_cents: 0,
    };

    // A licensor contract, when one covers the title, decides who is paid and at what share.
    const entry = contractByVideo.get(v.id);
    if (entry || everInCatalog.has(v.id)) {
      const pct = entry ? Number(entry.revenue_share_percent) : 0;
      return {
        ...base,
        effective_compensation_type: "filmmaker_watch_hour_share" as CompensationType,
        agreement_signed_at: entry?.signed_at ?? v.agreement_signed_at,
        agreement_reference: entry ? `Contract #${entry.contract_id}` : v.agreement_reference,
        eligible: !!entry && !!entry.rights_holder_id,
        ineligible_reason: !entry ? "Not in a licensor's catalog this month"
          : !entry.rights_holder_id ? "Licensor has no payee record" : null,
        filmmaker_percent: pct,
        contract_id: entry?.contract_id ?? null,
        contract_company: entry?.company_name ?? null,
        rights: entry && entry.rights_holder_id ? [{
          id: -entry.entry_id, rights_holder_id: entry.rights_holder_id, name: entry.company_name,
          royalty_percent: pct, payout_cents: 0, source: "contract" as const, contract_id: entry.contract_id,
        }] : [],
      };
    }

    const vRights = rightsByVideo.get(v.id) ?? [];
    const pct = vRights.reduce((s, r) => s + Number(r.royalty_percent), 0);
    // Titles with a filmmaker attached default to the filmmaker pool until told otherwise.
    const effectiveType: CompensationType =
      v.compensation_type ?? (vRights.length ? "filmmaker_watch_hour_share" : "not_eligible_for_creator_pool");
    let reason: string | null = null;
    if (effectiveType !== "filmmaker_watch_hour_share") reason = "Not in the filmmaker pool (compensation type)";
    else if (!vRights.length) reason = "No filmmaker attached";
    else if (!v.agreement_signed_at) reason = "Agreement not marked as signed";
    else if (new Date(v.agreement_signed_at) >= end) reason = "Agreement signed after this month";
    else if (pct > 100) reason = `Royalty percentages add up to ${pct}%`;
    return {
      ...base,
      effective_compensation_type: effectiveType,
      eligible: reason === null,
      ineligible_reason: reason,
      filmmaker_percent: pct,
      contract_id: null,
      contract_company: null,
      rights: vRights.map((r) => ({
        id: r.id, rights_holder_id: r.rights_holder_id, name: r.name,
        royalty_percent: Number(r.royalty_percent), payout_cents: 0, source: "manual" as const, contract_id: null,
      })),
    };
  });

  const eligible = titles.filter((t) => t.eligible && t.qualified_seconds > 0);
  const totalEligibleSeconds = eligible.reduce((s, t) => s + t.qualified_seconds, 0);
  const totalExcludedSeconds = titles.filter((t) => !t.eligible).reduce((s, t) => s + t.qualified_seconds, 0);

  for (const t of titles) {
    if (t.ineligible_reason === "Agreement not marked as signed" || t.ineligible_reason?.startsWith("Royalty percentages")) {
      if (t.qualified_seconds > 0) issues.push({ level: "warning", message: `"${t.title}" had qualified viewing but is excluded: ${t.ineligible_reason}.` });
    }
  }
  if (titles.some((t) => t.estimated_seconds > 0)) {
    issues.push({ level: "warning", message: "Some viewing in this month is estimated from before per-session tracking began (rewatches can't be separated)." });
  }

  // ── Steps 3 & 4: attribute net revenue by share (largest remainder), then split per agreement ──
  let allocatedCents = 0;
  if (totalEligibleSeconds === 0) {
    if (netCents > 0) issues.push({ level: "blocking", message: "No qualified viewing on eligible titles this month. The net pool can't be allocated; decide the treatment before finalizing." });
  } else {
    const exact = eligible.map((t) => (netCents * t.qualified_seconds) / totalEligibleSeconds);
    const floors = exact.map(Math.floor);
    let remainder = netCents - floors.reduce((s, c) => s + c, 0);
    const order = exact
      .map((x, i) => ({ i, frac: x - floors[i], id: eligible[i].id }))
      .sort((a, b) => b.frac - a.frac || a.id - b.id);
    for (const o of order) {
      if (remainder <= 0) break;
      floors[o.i] += 1;
      remainder -= 1;
    }
    eligible.forEach((t, i) => {
      t.share = t.qualified_seconds / totalEligibleSeconds;
      t.attributed_cents = floors[i];
      for (const r of t.rights) r.payout_cents = Math.floor((t.attributed_cents * r.royalty_percent) / 100);
      t.filmmaker_cents = t.rights.reduce((s, r) => s + r.payout_cents, 0);
      t.reelmotion_cents = t.attributed_cents - t.filmmaker_cents; // residual cents stay with ReelMotion
    });
    allocatedCents = floors.reduce((s, c) => s + c, 0);
  }

  const payeeMap = new Map<number, { rights_holder_id: number; name: string; payout_cents: number; titles: number }>();
  for (const t of eligible) {
    for (const r of t.rights) {
      const p = payeeMap.get(r.rights_holder_id) ?? { rights_holder_id: r.rights_holder_id, name: r.name, payout_cents: 0, titles: 0 };
      p.payout_cents += r.payout_cents;
      p.titles += 1;
      payeeMap.set(r.rights_holder_id, p);
    }
  }
  const filmmakerCents = eligible.reduce((s, t) => s + t.filmmaker_cents, 0);

  if (!monthBounds(period).end || !monthHasEnded(period)) {
    issues.push({ level: "blocking", message: "This month isn't over yet. Figures will change until it ends." });
  }

  return {
    period,
    timeZone: ACCOUNTING_TIME_ZONE,
    start: start.toISOString(),
    end: end.toISOString(),
    monthEnded: monthHasEnded(period),
    rules: {
      ...VIEWING_RULES,
      defaultFilmmakerPercent: DEFAULT_FILMMAKER_PERCENT,
      refundPolicy: "Refunds are deducted in the month they are issued, reducing the next payout.",
    },
    waterfall: {
      grossCents, taxCents, feeCents, refundCents, refundTaxCents, netCents, shortfallCents,
      payments: payments.rows.length, refunds: refunds.rows.length,
    },
    totalEligibleSeconds,
    totalExcludedSeconds,
    allocatedCents,
    unallocatedCents: netCents - allocatedCents,
    filmmakerCents,
    reelmotionCents: allocatedCents - filmmakerCents,
    titles,
    payees: [...payeeMap.values()].sort((a, b) => b.payout_cents - a.payout_cents),
    issues,
  };
}

/** The finalized snapshot if the month has been closed, otherwise a live calculation. */
export async function periodCalculation(period: string) {
  const stored = await query<{ status: string; snapshot: PeriodCalculation | null; finalized_at: string | null; finalized_by: string | null }>(
    "SELECT status, snapshot, finalized_at, finalized_by FROM revenue_periods WHERE period = $1", [period]);
  const row = stored.rows[0];
  const events = await query(
    "SELECT action, actor, details, created_at FROM revenue_period_events WHERE period = $1 ORDER BY created_at DESC", [period]);
  if (row?.status === "finalized" && row.snapshot) {
    return { status: "finalized", finalizedAt: row.finalized_at, finalizedBy: row.finalized_by, calculation: row.snapshot, events: events.rows };
  }
  const calculation = await computePeriod(period);
  const blocking = calculation.issues.some((i) => i.level === "blocking");
  return {
    status: row?.status === "reopened" ? "reopened" : blocking ? "review_required" : "open",
    finalizedAt: null, finalizedBy: null, calculation, events: events.rows,
  };
}

// ─── Catalog view (Revenue by title) ─────────────────────────────────────────

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

async function monthsWithActivity(): Promise<string[]> {
  const r = await query<{ first: string | null }>(`
    SELECT TO_CHAR(LEAST(
      (SELECT MIN(paid_at) FROM payments),
      (SELECT MIN(day)::timestamptz FROM qualified_watch_daily)
    ), 'YYYY-MM') AS first`);
  const first = r.rows[0]?.first;
  if (!first) return [parsePeriod(undefined)];
  const months: string[] = [];
  let [y, m] = first.split("-").map(Number);
  const now = parsePeriod(undefined);
  for (;;) {
    const p = `${y}-${String(m).padStart(2, "0")}`;
    months.push(p);
    if (p >= now) break;
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return months;
}

/** Every title grouped by series, using the same monthly calculation (summed across months for "all"). */
export async function computeCatalog(period: string) {
  const months = period === "all" ? await monthsWithActivity() : [period];
  const calcs = await Promise.all(months.map((m) => computePeriod(m)));
  const base = calcs[calcs.length - 1];

  const byId = new Map<number, PeriodTitle & { rightsTotals: Map<number, number> }>();
  for (const calc of calcs) {
    for (const t of calc.titles) {
      const cur = byId.get(t.id);
      if (!cur) {
        byId.set(t.id, { ...t, rightsTotals: new Map(t.rights.map((r) => [r.id, r.payout_cents])) });
      } else {
        cur.qualified_seconds += t.qualified_seconds;
        cur.attributed_cents += t.attributed_cents;
        cur.filmmaker_cents += t.filmmaker_cents;
        cur.reelmotion_cents += t.reelmotion_cents;
        for (const r of t.rights) cur.rightsTotals.set(r.id, (cur.rightsTotals.get(r.id) ?? 0) + r.payout_cents);
      }
    }
  }
  const totalEligibleSeconds = calcs.reduce((s, c) => s + c.totalEligibleSeconds, 0);
  const netCents = calcs.reduce((s, c) => s + c.waterfall.netCents, 0);

  const allVideos = base.titles.map((t0) => {
    const t = byId.get(t0.id)!;
    return {
      id: t.id,
      title: t.title,
      series_id: t.series_id,
      season_number: t.season_number,
      episode_number: t.episode_number,
      is_published: t.is_published,
      compensation_type: t0.compensation_type,
      effective_compensation_type: t0.effective_compensation_type,
      agreement_signed_at: t0.agreement_signed_at,
      eligible: t0.eligible,
      ineligible_reason: t0.ineligible_reason,
      watch_hours: round(t.qualified_seconds / 3600, 2),
      share_percent: totalEligibleSeconds > 0 && t0.eligible ? round((t.qualified_seconds / totalEligibleSeconds) * 100, 1) : 0,
      revenue: t.attributed_cents / 100,
      rights: t0.rights.map((r) => ({
        id: r.id, rights_holder_id: r.rights_holder_id, name: r.name,
        royalty_percent: r.royalty_percent, payout: (t.rightsTotals.get(r.id) ?? 0) / 100,
        source: r.source, contract_id: r.contract_id,
      })),
      assigned_percent: round(t0.filmmaker_percent, 1),
      contract_id: t0.contract_id,
      contract_company: t0.contract_company,
    };
  });

  const seriesMap = new Map<number, { id: number; title: string }>();
  for (const t of base.titles) if (t.series_id && t.series_title) seriesMap.set(t.series_id, { id: t.series_id, title: t.series_title });
  const allSeries = await query<{ id: number; title: string }>("SELECT id, title FROM series ORDER BY title");
  for (const s of allSeries.rows) if (!seriesMap.has(s.id)) seriesMap.set(s.id, s);

  const series = [...seriesMap.values()].map((s) => {
    const episodes = allVideos.filter((v) => v.series_id === s.id);
    return {
      id: s.id,
      title: s.title,
      episode_count: episodes.length,
      watch_hours: round(episodes.reduce((t, e) => t + e.watch_hours, 0), 2),
      share_percent: round(episodes.reduce((t, e) => t + e.share_percent, 0), 1),
      revenue: round(episodes.reduce((t, e) => t + e.revenue, 0)),
      unassigned_episodes: episodes.filter((e) => e.rights.length === 0).length,
      ineligible_episodes: episodes.filter((e) => !e.eligible).length,
      episodes,
    };
  }).sort((a, b) => b.revenue - a.revenue || a.title.localeCompare(b.title));

  return {
    period,
    revenuePool: netCents / 100,
    grossCollected: calcs.reduce((s, c) => s + c.waterfall.grossCents, 0) / 100,
    totalWatchHours: round(totalEligibleSeconds / 3600, 1),
    watchSource: calcs.some((c) => c.titles.some((t) => t.estimated_seconds > 0)) ? "estimated" : "tracked",
    totalPayouts: calcs.reduce((s, c) => s + c.filmmakerCents, 0) / 100,
    unassignedVideos: allVideos.filter((v) => v.rights.length === 0).length,
    series,
    videos: allVideos.filter((v) => v.series_id === null).sort((a, b) => b.revenue - a.revenue || a.title.localeCompare(b.title)),
    allVideos,
  };
}
