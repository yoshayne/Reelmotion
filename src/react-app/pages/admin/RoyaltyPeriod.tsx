import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/react-app/utils/api";
import { AlertTriangle, CheckCircle, Download, Lock, RotateCcw } from "lucide-react";

interface Right { id: number; rights_holder_id: number; name: string; royalty_percent: number; payout_cents: number }
interface Title {
  id: number; title: string; series_title: string | null; season_number: number | null; episode_number: number | null;
  eligible: boolean; ineligible_reason: string | null; qualified_seconds: number; estimated_seconds: number;
  share: number; attributed_cents: number; filmmaker_cents: number; reelmotion_cents: number; filmmaker_percent: number;
  rights: Right[];
}
interface Calculation {
  period: string; timeZone: string; monthEnded: boolean;
  rules: { minimumSecondsPerTitle: number; countRewatches: boolean; countTrialViewing: boolean; countFreeViewing: boolean; defaultFilmmakerPercent: number; refundPolicy: string };
  waterfall: { grossCents: number; taxCents: number; feeCents: number; refundCents: number; refundTaxCents: number; netCents: number; shortfallCents: number; payments: number; refunds: number };
  totalEligibleSeconds: number; totalExcludedSeconds: number; allocatedCents: number; unallocatedCents: number;
  filmmakerCents: number; reelmotionCents: number;
  titles: Title[];
  payees: { rights_holder_id: number; name: string; payout_cents: number; titles: number }[];
  issues: { level: "blocking" | "warning"; message: string }[];
}
interface PeriodResponse {
  status: "open" | "review_required" | "finalized" | "reopened";
  finalizedAt: string | null; finalizedBy: string | null;
  calculation: Calculation;
  events: { action: string; actor: string | null; details: Record<string, unknown> | null; created_at: string }[];
}

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hours = (sec: number) => (sec < 3600 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(2)} h`);
const label = (t: Title) => `${t.series_title ? `${t.series_title} · ` : ""}${t.episode_number != null ? `S${t.season_number ?? 1}E${t.episode_number} · ` : ""}${t.title}`;

function lastEndedMonth() {
  const n = new Date();
  const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

const STATUS: Record<PeriodResponse["status"], { text: string; cls: string }> = {
  open: { text: "Open", cls: "bg-gray-700/40 text-gray-300" },
  review_required: { text: "Needs review", cls: "bg-yellow-600/20 text-yellow-400" },
  reopened: { text: "Reopened", cls: "bg-blue-600/20 text-blue-300" },
  finalized: { text: "Finalized", cls: "bg-emerald-600/20 text-emerald-400" },
};

function downloadCsv(calc: Calculation) {
  const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const rows = [["Title", "In pool", "Reason excluded", "Qualified hours", "Share %", "Title revenue", "Filmmaker %", "Filmmaker payout", "ReelMotion share", "Payees"]];
  for (const t of calc.titles) {
    rows.push([label(t), t.eligible ? "Yes" : "No", t.ineligible_reason ?? "", (t.qualified_seconds / 3600).toFixed(4),
      (t.share * 100).toFixed(3), (t.attributed_cents / 100).toFixed(2), String(t.filmmaker_percent),
      (t.filmmaker_cents / 100).toFixed(2), (t.reelmotion_cents / 100).toFixed(2),
      t.rights.map((r) => `${r.name} ${r.royalty_percent}% ${(r.payout_cents / 100).toFixed(2)}`).join("; ")]);
  }
  const blob = new Blob([rows.map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `reelmotion-revenue-share-${calc.period}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export default function RoyaltyPeriod({ onFinalized }: { onFinalized: () => void }) {
  const [period, setPeriod] = useState(lastEndedMonth);
  const [data, setData] = useState<PeriodResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<null | "finalize" | "reopen">(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    apiFetch(`/api/admin/royalties/periods/${period}/calculation`)
      .then(async (r) => {
        if (!r.ok) throw new Error("Couldn't load this month.");
        setData((await r.json()) as PeriodResponse);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [period]);
  useEffect(load, [load]);
  useEffect(() => { setConfirming(null); setAcknowledge(false); setMessage(null); }, [period]);

  const act = async (kind: "finalize" | "reopen") => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiFetch(`/api/admin/royalties/periods/${period}/${kind}`, {
        method: "POST",
        body: JSON.stringify(kind === "finalize" ? { acknowledgeIssues: acknowledge } : { reason }),
      });
      const body = (await res.json()) as { error?: string; statements?: number };
      if (!res.ok) throw new Error(body.error ?? "That didn't work.");
      setMessage(kind === "finalize" ? `Finalized. ${body.statements ?? 0} statement line(s) created.` : "Reopened. Pending statements were removed.");
      setConfirming(null);
      setReason("");
      load();
      onFinalized();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };

  const calc = data?.calculation;
  const w = calc?.waterfall;
  const blocking = calc?.issues.filter((i) => i.level === "blocking") ?? [];
  const inPool = calc?.titles.filter((t) => t.eligible && t.qualified_seconds > 0) ?? [];
  const excluded = calc?.titles.filter((t) => !t.eligible && t.qualified_seconds > 0) ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-bold">Monthly close</h2>
          <p className="text-xs text-gray-500 mt-0.5 max-w-xl">
            The revenue-share calculation for one month, step by step. Review it, then finalize to lock the numbers and create statements.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="month" value={period} onChange={(e) => e.target.value && setPeriod(e.target.value)} aria-label="Month"
            className="bg-gray-800 border border-gray-700 text-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600"
          />
          {data && <span className={`px-2.5 py-1 rounded-full text-xs font-bold ${STATUS[data.status].cls}`}>{STATUS[data.status].text}</span>}
        </div>
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}
      {loading && !data && <div className="h-48 bg-gray-900/60 border border-gray-800 rounded-xl animate-pulse" />}

      {calc && w && data && (
        <div className={`space-y-6 ${loading ? "opacity-60" : ""}`}>
          {data.status === "finalized" && (
            <p className="text-sm text-emerald-400 flex items-center gap-2">
              <Lock className="w-4 h-4" /> Locked by {data.finalizedBy ?? "an admin"} on {data.finalizedAt ? new Date(data.finalizedAt).toLocaleString() : "—"}. These are the numbers as finalized.
            </p>
          )}

          {calc.issues.length > 0 && (
            <div className="rounded-xl border border-yellow-600/40 bg-yellow-600/5 p-4 space-y-1.5">
              {calc.issues.map((i) => (
                <p key={i.message} className={`text-sm flex gap-2 ${i.level === "blocking" ? "text-yellow-300" : "text-gray-300"}`}>
                  <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" /> <span>{i.message}</span>
                </p>
              ))}
            </div>
          )}

          <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-4">
              <h3 className="text-sm font-bold mb-3">Step 1 · Net subscription revenue</h3>
              <table className="w-full text-sm">
                <tbody className="divide-y divide-gray-800">
                  <tr><td className="py-1.5 text-gray-400">Gross collections ({w.payments} payment{w.payments === 1 ? "" : "s"})</td><td className="py-1.5 text-right">{money(w.grossCents)}</td></tr>
                  <tr><td className="py-1.5 text-gray-400">Subscriber taxes</td><td className="py-1.5 text-right">−{money(w.taxCents)}</td></tr>
                  <tr><td className="py-1.5 text-gray-400">Stripe processing fees (actual)</td><td className="py-1.5 text-right">−{money(w.feeCents)}</td></tr>
                  <tr><td className="py-1.5 text-gray-400">Refunds issued this month ({w.refunds}){w.refundTaxCents ? `, excl. ${money(w.refundTaxCents)} tax` : ""}</td><td className="py-1.5 text-right">−{money(w.refundCents)}</td></tr>
                  <tr className="font-bold"><td className="py-2">Net available for allocation</td><td className="py-2 text-right text-emerald-400">{money(w.netCents)}</td></tr>
                  {w.shortfallCents > 0 && <tr><td className="py-1.5 text-yellow-400">Shortfall (deductions over collections)</td><td className="py-1.5 text-right text-yellow-400">{money(w.shortfallCents)}</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-4">
              <h3 className="text-sm font-bold mb-3">Rules applied</h3>
              <ul className="text-sm text-gray-300 space-y-1.5">
                <li>Only paying viewers count; {calc.rules.countTrialViewing ? "trial viewing counts" : "trial viewers"} and {calc.rules.countFreeViewing ? "free viewing counts" : "free accounts"} are excluded.</li>
                <li>A viewer's minutes on a title count once they've watched {Math.round(calc.rules.minimumSecondsPerTitle / 60)} minutes of it.</li>
                <li>{calc.rules.countRewatches ? "Rewatches count." : "Rewatches don't count; each part of a title counts once per viewer."}</li>
                <li>{calc.rules.refundPolicy}</li>
                <li>Only titles in the filmmaker pool with a signed agreement share revenue. Default filmmaker share {calc.rules.defaultFilmmakerPercent}%.</li>
                <li>Amounts in cents; leftover cents go to the largest remainder, then to ReelMotion. Month in {calc.timeZone}.</li>
              </ul>
            </div>
          </section>

          <section>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <h3 className="text-sm font-bold">Steps 2–4 · Watch share and the split</h3>
              <button onClick={() => downloadCsv(calc)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-700 text-sm hover:border-gray-500">
                <Download className="w-4 h-4" /> CSV
              </button>
            </div>
            <p className="text-xs text-gray-500 mb-2">
              Title revenue = {money(w.netCents)} × title's qualified time ÷ {hours(calc.totalEligibleSeconds)} (all titles in the pool). Filmmaker payout = title revenue × their percentage.
            </p>
            <div className="overflow-x-auto rounded-xl border border-gray-800">
              <table className="w-full text-sm">
                <thead className="bg-gray-950 text-left text-gray-500">
                  <tr>
                    <th className="px-3 py-2 font-medium">Title</th>
                    <th className="px-3 py-2 font-medium text-right">Qualified time</th>
                    <th className="px-3 py-2 font-medium text-right">Share</th>
                    <th className="px-3 py-2 font-medium text-right">Title revenue</th>
                    <th className="px-3 py-2 font-medium">Filmmaker payout</th>
                    <th className="px-3 py-2 font-medium text-right">ReelMotion</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-900">
                  {inPool.map((t) => (
                    <tr key={t.id}>
                      <td className="px-3 py-2">{label(t)}{t.estimated_seconds > 0 && <span className="ml-1 text-[11px] text-gray-500">(partly estimated)</span>}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">{hours(t.qualified_seconds)}</td>
                      <td className="px-3 py-2 text-right">{(t.share * 100).toFixed(2)}%</td>
                      <td className="px-3 py-2 text-right">{money(t.attributed_cents)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {t.rights.map((r) => <div key={r.id}>{r.name} · {r.royalty_percent}% · <span className="text-emerald-400">{money(r.payout_cents)}</span></div>)}
                      </td>
                      <td className="px-3 py-2 text-right">{money(t.reelmotion_cents)}</td>
                    </tr>
                  ))}
                  <tr className="font-bold bg-gray-950">
                    <td className="px-3 py-2">Total</td>
                    <td className="px-3 py-2 text-right">{hours(calc.totalEligibleSeconds)}</td>
                    <td className="px-3 py-2 text-right">{inPool.length ? "100%" : "—"}</td>
                    <td className="px-3 py-2 text-right">{money(calc.allocatedCents)}</td>
                    <td className="px-3 py-2 text-emerald-400">{money(calc.filmmakerCents)}</td>
                    <td className="px-3 py-2 text-right">{money(calc.reelmotionCents)}</td>
                  </tr>
                </tbody>
              </table>
              {inPool.length === 0 && <p className="text-center py-6 text-sm text-gray-500">No qualified viewing on titles in the pool this month.</p>}
            </div>
            {calc.unallocatedCents > 0 && <p className="text-xs text-yellow-400 mt-2">{money(calc.unallocatedCents)} is unallocated (no qualified viewing on titles in the pool).</p>}
          </section>

          {excluded.length > 0 && (
            <section>
              <h3 className="text-sm font-bold mb-2">Viewed but not in the pool ({hours(calc.totalExcludedSeconds)})</h3>
              <ul className="text-sm space-y-1">
                {excluded.map((t) => (
                  <li key={t.id} className="flex flex-wrap justify-between gap-2 border-b border-gray-900 py-1.5">
                    <span>{label(t)} <span className="text-gray-500">· {t.ineligible_reason}</span></span>
                    <span className="text-gray-400">{hours(t.qualified_seconds)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {calc.payees.length > 0 && (
            <section>
              <h3 className="text-sm font-bold mb-2">Payouts by person</h3>
              <ul className="text-sm space-y-1">
                {calc.payees.map((p) => (
                  <li key={p.rights_holder_id} className="flex justify-between gap-2 border-b border-gray-900 py-1.5">
                    <span>{p.name} <span className="text-gray-500">· {p.titles} title{p.titles === 1 ? "" : "s"}</span></span>
                    <span className="text-emerald-400 font-bold">{money(p.payout_cents)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="rounded-xl border border-gray-800 bg-gray-900/50 p-4 space-y-3">
            {data.status !== "finalized" ? (
              confirming === "finalize" ? (
                <div className="space-y-2">
                  <p className="text-sm">Finalize {calc.period}? This locks the numbers above and creates pending statements totalling {money(calc.filmmakerCents)}.</p>
                  {blocking.length > 0 && (
                    <label className="flex items-start gap-2 text-sm text-yellow-300">
                      <input type="checkbox" checked={acknowledge} onChange={(e) => setAcknowledge(e.target.checked)} className="mt-1" />
                      I've reviewed the {blocking.length} issue{blocking.length === 1 ? "" : "s"} above and want to finalize anyway.
                    </label>
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={() => act("finalize")}
                      disabled={busy || !calc.monthEnded || (blocking.length > 0 && !acknowledge)}
                      className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-40"
                    >
                      {busy ? "Finalizing…" : "Yes, finalize"}
                    </button>
                    <button onClick={() => setConfirming(null)} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Cancel</button>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => setConfirming("finalize")}
                  disabled={!calc.monthEnded}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-40"
                >
                  <CheckCircle className="w-4 h-4" /> {calc.monthEnded ? "Review & finalize month" : "Finalize after the month ends"}
                </button>
              )
            ) : confirming === "reopen" ? (
              <div className="space-y-2">
                <p className="text-sm">Reopen {calc.period}? Pending statements are removed and the month is recalculated. Not possible once any statement is paid.</p>
                <input
                  value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (kept in the history)"
                  className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600"
                />
                <div className="flex gap-2">
                  <button onClick={() => act("reopen")} disabled={busy || !reason.trim()} className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-40">
                    {busy ? "Reopening…" : "Yes, reopen"}
                  </button>
                  <button onClick={() => setConfirming(null)} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Cancel</button>
                </div>
              </div>
            ) : (
              <button onClick={() => setConfirming("reopen")} className="flex items-center gap-2 px-4 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500">
                <RotateCcw className="w-4 h-4" /> Reopen month
              </button>
            )}
            {message && <p className="text-sm text-gray-300">{message}</p>}
          </section>

          {data.events.length > 0 && (
            <section>
              <h3 className="text-sm font-bold mb-2">History</h3>
              <ul className="text-xs text-gray-400 space-y-1">
                {data.events.map((e, i) => (
                  <li key={i}>
                    {new Date(e.created_at).toLocaleString()} · {e.action} by {e.actor ?? "system"}
                    {typeof e.details?.reason === "string" && e.details.reason ? ` · "${e.details.reason}"` : ""}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
