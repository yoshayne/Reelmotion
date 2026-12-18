import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useAdminRole } from "@/react-app/hooks/useAdminRole";
import { apiFetch } from "@/react-app/utils/api";
import {
  Film, Layers, Image, Users, Star, AlignLeft, Megaphone, BarChart2, MessageSquare,
  DollarSign, Clock, UserPlus, PieChart, Target, Banknote, Mail, Sparkles, UserX,
  AlertTriangle, RefreshCw, TrendingUp, Percent, ChevronRight, UserCheck, FileSignature,
} from "lucide-react";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, BarChart, Bar, Legend,
} from "recharts";

interface Period {
  signups: number;
  trialsStarted: number;
  paidStarts: number;
  trialConversions: number;
  trialsEnded: number;
  revenue: number;
  payingCustomers: number;
  cancelRequests: number;
  churned: number;
  deletions: number;
  watchHours: number;
  viewers: number;
  activeViewers: number;
}

interface Overview {
  days: number;
  snapshot: {
    paying: number;
    payingMonthly: number;
    payingYearly: number;
    trialing: number;
    cancelScheduled: number;
    pastDue: number;
    everMembers: number;
    accounts: number;
    freeAccounts: number;
    mrr: number;
    arr: number;
    atRiskMrr: number;
    renewingArr: number;
    trialsStaying: number;
    trialsStayingMonthly: number;
    trialsStayingYearly: number;
    projectedArr1Month: number;
    projectedArr1Year: number;
    videos: number;
    series: number;
    estAllTimeWatchHours: number;
  };
  current: Period;
  previous: Period;
  rates: {
    trialConversion: number | null;
    signupToMember: number | null;
    churn: number | null;
    arpu: number | null;
    avgWatchMinutesPerViewer: number | null;
  };
  charts: {
    bucket: "day" | "week";
    series: {
      date: string;
      signups: number;
      trials: number;
      paidStarts: number;
      conversions: number;
      revenue: number;
      cancellations: number;
      watchHours: number;
    }[];
  };
}

export const RANGES = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 60, label: "60 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "1 year" },
];

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function fmtDate(d: string) {
  const [, m, day] = d.split("-");
  return `${Number(m)}/${Number(day)}`;
}

// Change vs the previous period of the same length.
function Delta({ now, before, invert = false }: { now: number; before: number; invert?: boolean }) {
  if (before === 0 && now === 0) return null;
  const up = now > before;
  const same = now === before;
  const pct = before === 0 ? null : Math.round(((now - before) / before) * 100);
  const good = invert ? !up : up;
  const color = same ? "text-gray-500" : good ? "text-emerald-400" : "text-red-400";
  return (
    <span className={`text-xs ${color}`}>
      {same ? "No change" : `${up ? "▲" : "▼"} ${pct === null ? "new" : `${Math.abs(pct)}%`}`} vs previous
    </span>
  );
}

const COLORS = {
  red: "bg-red-600/10 text-red-500",
  green: "bg-emerald-600/10 text-emerald-500",
  blue: "bg-blue-600/10 text-blue-500",
  purple: "bg-purple-600/10 text-purple-500",
  yellow: "bg-yellow-500/10 text-yellow-400",
};

function KPICard({
  to, label, value, sub, extra, icon: Icon, color = "red",
}: {
  to: string;
  label: string;
  value: string;
  sub?: string;
  extra?: React.ReactNode;
  icon: React.ComponentType<{ className?: string }>;
  color?: keyof typeof COLORS;
}) {
  return (
    <Link
      to={to}
      className="group bg-gray-900/60 border border-gray-800 hover:border-red-600/50 rounded-xl p-5 transition-colors flex flex-col"
    >
      <div className="flex items-start justify-between mb-3 gap-2">
        <p className="text-sm text-gray-400">{label}</p>
        <div className={`p-2 rounded-lg ${COLORS[color]}`}>
          <Icon className="w-4 h-4" />
        </div>
      </div>
      <p className="text-2xl font-black">{value}</p>
      {sub && <p className="text-xs text-gray-500 mt-1">{sub}</p>}
      {extra && <div className="mt-1">{extra}</div>}
      <span className="mt-auto pt-3 text-xs text-gray-600 group-hover:text-red-400 flex items-center gap-1">
        View details <ChevronRight className="w-3 h-3" />
      </span>
    </Link>
  );
}

const CHART_TOOLTIP_STYLE = {
  backgroundColor: "#111",
  border: "1px solid #333",
  borderRadius: "8px",
  color: "#fff",
  fontSize: "12px",
};

function ChartCard({ title, subtitle, wide, children }: { title: string; subtitle: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={`bg-gray-900/60 border border-gray-800 rounded-xl p-5 min-w-0 ${wide ? "lg:col-span-2" : ""}`}>
      <h2 className="font-bold mb-1">{title}</h2>
      <p className="text-xs text-gray-500 mb-4">{subtitle}</p>
      {children}
    </div>
  );
}

interface SyncResult {
  subscriptions: { synced: number; unmatched: number; errors: string[] };
  payments: { checked: number; otherBusiness: number; newlyRecorded: number; totalRecorded: number; errors: string[] };
}

function StripeSyncButton({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch("/api/admin/stripe/sync", { method: "POST" });
      if (!res.ok) throw new Error(res.status === 403 ? "Only admins can sync." : "Sync failed.");
      setResult((await res.json()) as SyncResult);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sync failed.");
    } finally {
      setBusy(false);
    }
  };

  const errors = result ? [...result.subscriptions.errors, ...result.payments.errors] : [];
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={run}
        disabled={busy}
        className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-gray-700 text-sm hover:border-gray-500 disabled:opacity-50"
      >
        <RefreshCw className={`w-4 h-4 ${busy ? "animate-spin" : ""}`} />
        {busy ? "Syncing with Stripe…" : "Sync with Stripe"}
      </button>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {result && (
        <div className="text-xs text-gray-400 text-right max-w-sm">
          <p>
            {result.subscriptions.synced} subscriptions synced
            {result.subscriptions.unmatched > 0 ? ` · ${result.subscriptions.unmatched} not matched to an account` : ""}
          </p>
          <p>
            {result.payments.checked} Stripe payments checked · {result.payments.otherBusiness} from other businesses skipped · {result.payments.totalRecorded} ReelMotion payments on file
          </p>
          {errors.length > 0 && (
            <ul className="text-red-400 mt-1 space-y-0.5">
              {errors.slice(0, 5).map((e) => <li key={e} className="break-words">{e}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export default function AdminDashboard() {
  const { isAdmin, isCreator, isChecking } = useAdminRole();
  const [reloadKey, setReloadKey] = useState(0);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const days = RANGES.some((r) => String(r.days) === params.get("days")) ? Number(params.get("days")) : 30;
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isChecking && !isCreator) navigate("/browse");
  }, [isCreator, isChecking, navigate]);

  useEffect(() => {
    if (!isCreator) return;
    setLoading(true);
    setError(null);
    apiFetch(`/api/admin/analytics/overview?days=${days}`)
      .then(async (r) => {
        if (!r.ok) throw new Error("Couldn't load analytics");
        setData((await r.json()) as Overview);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [isCreator, days, reloadKey]);

  const rangeLabel = RANGES.find((r) => r.days === days)?.label ?? `${days} days`;
  const detail = (metric: string, range: number | "all" = days) => `/admin/metrics/${metric}?days=${range}`;

  const navItems = [
    { to: detail("signups", "all"), icon: UserPlus, label: "All Sign-ups", count: data?.snapshot.accounts },
    { to: "/admin/analytics/content", icon: PieChart, label: "Content Analytics", count: null },
    { to: "/admin/analytics/acquisition", icon: Target, label: "Acquisition & Conversion", count: null },
    { to: "/admin/acquisitions", icon: FileSignature, label: "Acquisitions", count: null },
    { to: "/admin/royalties", icon: Banknote, label: "Royalty Engine", count: null },
    { to: "/admin/videos", icon: Film, label: "Videos", count: data?.snapshot.videos },
    { to: "/admin/series", icon: Layers, label: "Series", count: data?.snapshot.series },
    { to: "/admin/carousel", icon: Image, label: "Carousel", count: null },
    { to: "/admin/brand-assets", icon: Star, label: "Brand Assets", count: null },
    { to: "/admin/subscribers", icon: Users, label: "Subscribers", count: null },
    { to: "/admin/emails", icon: Mail, label: "Email Station", count: null },
    { to: "/admin/abandoned", icon: BarChart2, label: "Abandoned Signups", count: null },
    { to: "/admin/contest-submissions", icon: AlignLeft, label: "Contest Submissions", count: null },
    { to: "/admin/promo-popups", icon: Megaphone, label: "Promo Popups", count: null },
    { to: "/admin/comments", icon: MessageSquare, label: "Comments", count: null },
    { to: "/admin/acting-classes", icon: Target, label: "Acting Classes", count: null },
  ];

  if (isChecking) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="w-10 h-10 border-2 border-red-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const s = data?.snapshot;
  const cur = data?.current;
  const prev = data?.previous;
  const rates = data?.rates;
  const chartData = data?.charts.series.map((d) => ({ ...d, date: fmtDate(d.date) })) ?? [];
  const per = data?.charts.bucket === "week" ? "per week" : "per day";

  return (
    <div className="min-h-screen bg-black text-white">
      <div
        className="max-w-6xl mx-auto px-4 pb-16"
        style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 5rem)" }}
      >
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-black">ReelMotion Insights</h1>
            <p className="text-gray-500 text-sm mt-1">Activity for the last {rangeLabel} · compared with the {rangeLabel} before</p>
          </div>
          <div className="flex flex-wrap items-start gap-3">
            <div className="flex flex-wrap gap-1 bg-gray-900 border border-gray-800 rounded-xl p-1" role="group" aria-label="Date range">
              {RANGES.map((r) => (
                <button
                  key={r.days}
                  onClick={() => setParams({ days: String(r.days) })}
                  className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${r.days === days ? "bg-red-600 text-white font-bold" : "text-gray-400 hover:text-white"}`}
                >
                  {r.label}
                </button>
              ))}
            </div>
            {isAdmin && <StripeSyncButton onDone={() => setReloadKey((k) => k + 1)} />}
          </div>
        </div>

        {error && <p className="text-sm text-red-400 mb-6">{error}</p>}

        {loading && !data ? (
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-10">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="bg-gray-900/60 border border-gray-800 rounded-xl p-5 h-32 animate-pulse" />
            ))}
          </div>
        ) : s && cur && prev && rates && (
          <div className={loading ? "opacity-60 transition-opacity" : ""}>
            <h2 className="text-xs uppercase tracking-widest text-gray-500 mb-3">Members right now</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-8">
              <KPICard to={detail("paying")} label="Paying members" value={String(s.paying)}
                sub={`${s.payingMonthly} monthly · ${s.payingYearly} yearly`} icon={UserCheck} color="green" />
              <KPICard to={detail("trials")} label="On a free trial" value={String(s.trialing)}
                sub="Will be charged when the trial ends unless they cancel" icon={Sparkles} color="blue" />
              <KPICard to={detail("cancellations")} label="Canceling" value={String(s.cancelScheduled)}
                sub="Turned off auto-renew, still have access" icon={UserX} color="yellow" />
              <KPICard to={detail("revenue")} label="Monthly recurring revenue" value={money(s.mrr)}
                sub={`ARR ${money(s.arr)}${s.atRiskMrr > 0 ? ` · ${money(s.atRiskMrr)} at risk from cancellations` : ""}`}
                icon={DollarSign} color="green" />
              <KPICard to={detail("past-due")} label="Past due" value={String(s.pastDue)}
                sub="Payment failed, Stripe is retrying" icon={AlertTriangle} color="red" />
              <KPICard to={detail("signups", "all")} label="Free accounts" value={String(s.freeAccounts)}
                sub={`${s.accounts} accounts in total`} icon={Users} color="purple" />
              <div className="sm:col-span-2 lg:col-span-3 bg-gray-900/60 border border-gray-800 rounded-xl p-5">
                <div className="flex items-start justify-between mb-3 gap-2">
                  <div>
                    <p className="text-sm text-gray-400">Projected revenue, next 12 months</p>
                    <p className="text-xs text-gray-600">Trial members who haven't canceled, two ways they could go</p>
                  </div>
                  <div className={`p-2 rounded-lg ${COLORS.green}`}><DollarSign className="w-4 h-4" /></div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-xs text-gray-500 text-left">
                        <th className="py-2 pr-4 font-normal"></th>
                        <th className="py-2 pr-4 font-normal text-right">Trials pay once, then leave</th>
                        <th className="py-2 font-normal text-right">Trials stay all year</th>
                      </tr>
                    </thead>
                    <tbody className="text-gray-300">
                      <tr className="border-t border-gray-800">
                        <td className="py-2 pr-4">Current paying members (renewing)</td>
                        <td className="py-2 pr-4 text-right">{money(s.renewingArr)}</td>
                        <td className="py-2 text-right">{money(s.renewingArr)}</td>
                      </tr>
                      <tr className="border-t border-gray-800">
                        <td className="py-2 pr-4">{s.trialsStayingMonthly} monthly trial{s.trialsStayingMonthly === 1 ? "" : "s"}</td>
                        <td className="py-2 pr-4 text-right">× $4.99 = {money(s.trialsStayingMonthly * 4.99)}</td>
                        <td className="py-2 text-right">× $59.88 = {money(s.trialsStayingMonthly * 59.88)}</td>
                      </tr>
                      <tr className="border-t border-gray-800">
                        <td className="py-2 pr-4">{s.trialsStayingYearly} yearly trial{s.trialsStayingYearly === 1 ? "" : "s"}</td>
                        <td className="py-2 pr-4 text-right">× $24.99 = {money(s.trialsStayingYearly * 24.99)}</td>
                        <td className="py-2 text-right">× $24.99 = {money(s.trialsStayingYearly * 24.99)}</td>
                      </tr>
                      <tr className="border-t border-gray-700 text-white font-black text-base">
                        <td className="py-2 pr-4">Total</td>
                        <td className="py-2 pr-4 text-right">{money(s.projectedArr1Month)}</td>
                        <td className="py-2 text-right">{money(s.projectedArr1Year)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <h2 className="text-xs uppercase tracking-widest text-gray-500 mb-3">Last {rangeLabel}</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-10">
              <KPICard to={detail("revenue")} label="Revenue collected" value={money(cur.revenue)}
                sub={`${cur.payingCustomers} paying customer${cur.payingCustomers === 1 ? "" : "s"}`}
                extra={<Delta now={cur.revenue} before={prev.revenue} />} icon={DollarSign} color="green" />
              <KPICard to={detail("signups")} label="New sign-ups" value={String(cur.signups)}
                sub={rates.signupToMember !== null ? `${rates.signupToMember}% started a trial or paid` : undefined}
                extra={<Delta now={cur.signups} before={prev.signups} />} icon={UserPlus} color="purple" />
              <KPICard to={detail("trials")} label="Trials started" value={String(cur.trialsStarted)}
                sub={`${cur.paidStarts} paid right away`}
                extra={<Delta now={cur.trialsStarted} before={prev.trialsStarted} />} icon={Sparkles} color="blue" />
              <KPICard to={detail("conversions")} label="Trials converted" value={String(cur.trialConversions)}
                sub={rates.trialConversion !== null
                  ? `${rates.trialConversion}% of the ${cur.trialsEnded} trial${cur.trialsEnded === 1 ? "" : "s"} that ended`
                  : "No trials have ended yet"}
                icon={TrendingUp} color="green" />
              <KPICard to={detail("cancellations")} label="Cancellations" value={String(cur.cancelRequests)}
                sub={`${cur.churned} ended${rates.churn !== null ? ` · churn ${rates.churn}%` : ""}`}
                extra={<Delta now={cur.cancelRequests} before={prev.cancelRequests} invert />} icon={UserX} color="yellow" />
              <KPICard to={detail("watch")} label="Watch time" value={`${cur.watchHours.toLocaleString()} h`}
                sub={`${cur.viewers} viewer${cur.viewers === 1 ? "" : "s"}${rates.avgWatchMinutesPerViewer !== null ? ` · ${rates.avgWatchMinutesPerViewer} min each` : ""}`}
                extra={<Delta now={cur.watchHours} before={prev.watchHours} />} icon={Clock} color="blue" />
              <KPICard to={detail("deletions")} label="Account deletions" value={String(cur.deletions)}
                sub="Accounts removed by members or admins"
                extra={<Delta now={cur.deletions} before={prev.deletions} invert />} icon={UserX} color="red" />
              <KPICard to={detail("revenue")} label="Revenue per customer" value={rates.arpu !== null ? money(rates.arpu) : "—"}
                sub="Revenue ÷ paying customers in this period" icon={Percent} color="green" />
              <KPICard to={detail("watch")} label="All-time watch time" value={`${s.estAllTimeWatchHours.toLocaleString()} h`}
                sub="Estimate from saved positions" icon={RefreshCw} color="purple" />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-10">
              <ChartCard title="Revenue collected" subtitle={`Successful payments ${per}`} wide>
                <ResponsiveContainer width="100%" height={220}>
                  <BarChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#222" />
                    <XAxis dataKey="date" tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={16} />
                    <YAxis tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={(v) => `$${v}`} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} formatter={(v) => [money(Number(v)), "Revenue"]} />
                    <Bar dataKey="revenue" fill="#16a34a" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="Growth" subtitle={`Sign-ups, trials, paid starts and conversions ${per}`} wide>
                <ResponsiveContainer width="100%" height={240}>
                  <BarChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#222" />
                    <XAxis dataKey="date" tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={16} />
                    <YAxis tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} allowDecimals={false} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    <Bar dataKey="signups" name="Sign-ups" fill="#7c3aed" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="trials" name="Trials" fill="#2563eb" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="paidStarts" name="Paid starts" fill="#dc2626" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="conversions" name="Trial conversions" fill="#16a34a" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="Cancellations" subtitle={`Members who turned off auto-renew ${per}`}>
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#222" />
                    <XAxis dataKey="date" tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={16} />
                    <YAxis tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} allowDecimals={false} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                    <Bar dataKey="cancellations" name="Cancellations" fill="#eab308" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>

              <ChartCard title="Watch time" subtitle={`Hours actually watched ${per} (tracked from Dec 4, 2026)`}>
                <ResponsiveContainer width="100%" height={200}>
                  <AreaChart data={chartData}>
                    <defs>
                      <linearGradient id="watchGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#2563eb" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#2563eb" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#222" />
                    <XAxis dataKey="date" tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={16} />
                    <YAxis tick={{ fill: "#666", fontSize: 11 }} axisLine={false} tickLine={false} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} formatter={(v) => [`${Number(v).toFixed(1)} h`, "Watch time"]} />
                    <Area type="monotone" dataKey="watchHours" stroke="#2563eb" fill="url(#watchGrad)" strokeWidth={2} />
                  </AreaChart>
                </ResponsiveContainer>
              </ChartCard>
            </div>
          </div>
        )}

        <div className="mb-4">
          <h2 className="text-lg font-bold">Manage</h2>
          <div className="h-0.5 w-8 bg-red-600 mt-1.5 mb-4" />
        </div>
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {navItems.map(({ to, icon: Icon, label, count }) => (
            <Link
              key={to}
              to={to}
              className="flex items-center gap-4 p-5 bg-gray-900/50 border border-gray-800 hover:border-red-600/40 rounded-xl transition-all group"
            >
              <div className="w-12 h-12 bg-red-600/10 rounded-xl flex items-center justify-center group-hover:bg-red-600/20 transition-colors">
                <Icon className="w-6 h-6 text-red-500" />
              </div>
              <div className="flex-1">
                <p className="font-semibold">{label}</p>
                {count != null && <p className="text-sm text-gray-500">{count} records</p>}
              </div>
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}
