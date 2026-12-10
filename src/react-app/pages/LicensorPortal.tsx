import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import ContractDocument from "@/react-app/components/ContractDocument";
import { CheckCircle, ChevronDown, ChevronRight, Clock, LogOut } from "lucide-react";

interface Waterfall { grossCents: number; taxCents: number; feeCents: number; refundCents: number; netCents: number }
interface Statement {
  period: string;
  finalized_at: string;
  waterfall: Waterfall;
  total_eligible_seconds: number;
  total_cents: number;
  paid: boolean;
  lines: { video_id: number; title: string; qualified_seconds: number; share: number; title_revenue_cents: number; percent: number; payout_cents: number; status: string; paid_at: string | null }[];
}
interface CatalogItem { id: number; contract_id: number; title: string; series_title: string | null; season_number: number | null; episode_number: number | null; added_at: string; removed_at: string | null }
interface Payout { id: number; licensor_id: number; amount_cents: number; periods: string[]; status: "processing" | "paid" | "failed"; paid_at: string | null; sent_at: string | null }

const PAYOUT_LABEL: Record<string, { text: string; cls: string }> = {
  not_started: { text: "Not set up", cls: "bg-gray-700/40 text-gray-300" },
  incomplete: { text: "Setup incomplete", cls: "bg-yellow-600/20 text-yellow-300" },
  active: { text: "Ready to receive payments", cls: "bg-emerald-600/20 text-emerald-400" },
};

// Trolley's hosted form, where bank details and tax forms are entered; ReelMotion never sees them.
function PayoutSetup({ licensor, configured, onStatus }: {
  licensor: { id: number; company_name: string; payout_status: string };
  configured: boolean;
  onStatus: (s: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [height, setHeight] = useState(820);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const r = await fetch("/api/portal/payout-status", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ licensor_id: licensor.id }) });
    if (r.ok) onStatus(((await r.json()) as { status: string }).status);
  }, [licensor.id, onStatus]);

  useEffect(() => {
    if (!url) return;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== "https://widget.trolley.com") return;
      const data = typeof e.data === "string" ? (() => { try { return JSON.parse(e.data); } catch { return null; } })() : e.data;
      if (!data || typeof data !== "object") return;
      if (data.event === "document.height" && Number(data.document?.height) > 0) setHeight(Math.min(2400, Number(data.document.height) + 40));
      if (data.event === "module.successful") refresh();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [url, refresh]);

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/portal/payout-setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ licensor_id: licensor.id }) });
      const b = (await r.json()) as { widgetUrl?: string; error?: string };
      if (!r.ok || !b.widgetUrl) throw new Error(b.error ?? "Couldn't open payout setup.");
      setUrl(b.widgetUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't open payout setup.");
    } finally {
      setBusy(false);
    }
  };

  const status = PAYOUT_LABEL[licensor.payout_status] ?? PAYOUT_LABEL.incomplete;
  if (!configured) {
    return (
      <div className="rounded-xl border border-gray-800 bg-gray-900/30 p-4 flex gap-3 items-start text-sm">
        <Clock className="w-4 h-4 text-gray-400 mt-0.5 flex-shrink-0" />
        <p className="text-gray-300">Payout setup (bank details and tax form) will open here soon. ReelMotion will email you when it's ready.</p>
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-bold">Payouts{licensor.company_name ? ` · ${licensor.company_name}` : ""}</h2>
          <p className="text-xs text-gray-500">Bank details and tax forms are handled securely by Trolley, ReelMotion's payout provider.</p>
        </div>
        <span className={`text-xs px-2.5 py-1 rounded-full font-bold ${status.cls}`}>{status.text}</span>
      </div>
      {!url ? (
        <div className="flex flex-wrap gap-2">
          <button onClick={open} disabled={busy} className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-50">
            {busy ? "Opening…" : licensor.payout_status === "active" ? "Update payout details" : "Set up payouts"}
          </button>
          {licensor.payout_status !== "not_started" && (
            <button onClick={refresh} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Check status</button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <iframe title="Trolley payout setup" src={url} className="w-full rounded-lg bg-white" style={{ height }} />
          <button onClick={() => { setUrl(null); refresh(); }} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Done</button>
        </div>
      )}
      {error && <p className="text-sm text-red-400">{error}</p>}
    </div>
  );
}

interface Me {
  email: string;
  payoutsConfigured: boolean;
  payouts: Payout[];
  licensors: { id: number; company_name: string; contact_name: string | null; payout_status: string }[];
  contracts: { id: number; revenue_share_percent: string; effective_date: string | null; term_years: number; territory: string; exclusivity: string; signed_at: string; signer_name: string; signer_title: string; signed_hash: string }[];
  catalog: CatalogItem[];
  statements: Statement[];
}

const money = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hrs = (s: number) => (s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
const day = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");
const monthName = (p: string) => new Date(`${p}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const label = (t: { title: string; series_title: string | null; season_number: number | null; episode_number: number | null }) =>
  `${t.series_title ? `${t.series_title} · ` : ""}${t.episode_number != null ? `S${t.season_number ?? 1}E${t.episode_number} · ` : ""}${t.title}`;
const input = "w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-3 text-white focus:outline-none focus:border-red-600";

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-black text-white">
      <div className="max-w-4xl mx-auto px-4 pb-16" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 2rem)" }}>
        <p className="font-black text-lg tracking-tight mb-1">REEL<span style={{ color: "#E8001D" }}>MOTION</span></p>
        <p className="text-xs uppercase tracking-widest text-gray-500 mb-8">Licensor portal</p>
        {children}
      </div>
    </div>
  );
}

function SignIn() {
  const [addr, setAddr] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await fetch("/api/portal/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: addr }) });
      const b = (await r.json()) as { message?: string };
      setSent(b.message ?? "Check your email for a sign-in link.");
    } catch {
      setSent("Couldn't send right now. Try again in a minute.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell>
      <div className="max-w-md rounded-xl border border-gray-800 bg-gray-900/50 p-6">
        <h1 className="text-2xl font-black mb-1">Sign in</h1>
        <p className="text-sm text-gray-400 mb-5">Enter the email on your ReelMotion agreement and we'll email you a sign-in link.</p>
        {sent ? (
          <p className="text-sm text-gray-200">{sent}</p>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <input type="email" required value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="you@company.com" aria-label="Email" autoComplete="email" className={input} />
            <button type="submit" disabled={busy} className="w-full py-3 rounded-lg bg-red-600 hover:bg-red-500 font-bold disabled:opacity-50">
              {busy ? "Sending…" : "Email me a sign-in link"}
            </button>
          </form>
        )}
      </div>
    </Shell>
  );
}

/** Landing page for the emailed link: exchanges the one-time token for a session cookie. */
export function PortalLoginCallback() {
  const { token = "" } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/portal/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) })
      .then(async (r) => {
        if (!r.ok) throw new Error(((await r.json()) as { error?: string }).error ?? "This sign-in link isn't valid.");
        navigate("/portal", { replace: true });
      })
      .catch((e: Error) => setError(e.message));
  }, [token, navigate]);
  return (
    <Shell>
      {error ? (
        <div className="max-w-md rounded-xl border border-gray-800 bg-gray-900/50 p-6">
          <h1 className="text-xl font-black mb-2">Link unavailable</h1>
          <p className="text-gray-400 mb-4">{error}</p>
          <a href="/portal" className="text-red-400 hover:underline">Request a new sign-in link</a>
        </div>
      ) : (
        <p className="text-gray-400">Signing you in…</p>
      )}
    </Shell>
  );
}

function StatementCard({ s }: { s: Statement }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/50">
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full flex flex-wrap items-center gap-3 p-4 text-left">
        {open ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
        <span className="flex-1 font-bold">{monthName(s.period)}</span>
        <span className={`text-xs px-2 py-0.5 rounded-full ${s.paid ? "bg-emerald-600/20 text-emerald-400" : "bg-yellow-600/20 text-yellow-300"}`}>{s.paid ? "Paid" : "Pending payment"}</span>
        <span className="font-black text-emerald-400">{money(s.total_cents)}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-4 text-sm">
          <table className="w-full max-w-md">
            <tbody className="divide-y divide-gray-800">
              <tr><td className="py-1.5 text-gray-400">Gross subscription collections</td><td className="py-1.5 text-right">{money(s.waterfall.grossCents)}</td></tr>
              <tr><td className="py-1.5 text-gray-400">Subscriber taxes</td><td className="py-1.5 text-right">−{money(s.waterfall.taxCents)}</td></tr>
              <tr><td className="py-1.5 text-gray-400">Payment processing fees</td><td className="py-1.5 text-right">−{money(s.waterfall.feeCents)}</td></tr>
              <tr><td className="py-1.5 text-gray-400">Refunds issued this month</td><td className="py-1.5 text-right">−{money(s.waterfall.refundCents)}</td></tr>
              <tr className="font-bold"><td className="py-1.5">Net subscription revenue</td><td className="py-1.5 text-right">{money(s.waterfall.netCents)}</td></tr>
            </tbody>
          </table>
          <p className="text-xs text-gray-500">
            Title revenue = {money(s.waterfall.netCents)} × the title's qualified viewing time ÷ {hrs(s.total_eligible_seconds)} (all eligible titles). Your payment = title revenue × your revenue share.
          </p>
          <div className="overflow-x-auto rounded-lg border border-gray-800">
            <table className="w-full">
              <thead className="bg-gray-950 text-left text-gray-500">
                <tr>
                  <th className="px-3 py-2 font-medium">Title</th>
                  <th className="px-3 py-2 font-medium text-right">Qualified time</th>
                  <th className="px-3 py-2 font-medium text-right">Share</th>
                  <th className="px-3 py-2 font-medium text-right">Title revenue</th>
                  <th className="px-3 py-2 font-medium text-right">Your payment</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-900">
                {s.lines.map((l) => (
                  <tr key={l.video_id}>
                    <td className="px-3 py-2">{l.title}</td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">{hrs(l.qualified_seconds)}</td>
                    <td className="px-3 py-2 text-right">{(l.share * 100).toFixed(2)}%</td>
                    <td className="px-3 py-2 text-right">{money(l.title_revenue_cents)}</td>
                    <td className="px-3 py-2 text-right text-emerald-400 whitespace-nowrap">{money(l.payout_cents)} <span className="text-gray-500">({l.percent}%)</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-500">Finalized {day(s.finalized_at)}. Only paying subscribers' viewing counts, after 3 minutes per title, and rewatches don't count.</p>
        </div>
      )}
    </div>
  );
}

export default function LicensorPortal() {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<"loading" | "signed_out" | "ready" | "error">("loading");
  const [tab, setTab] = useState<"statements" | "catalog" | "agreement">("statements");
  const [contractHtml, setContractHtml] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch("/api/portal/me").then(async (r) => {
      if (r.status === 401 || r.status === 403) return setState("signed_out");
      if (!r.ok) return setState("error");
      setMe((await r.json()) as Me);
      setState("ready");
    }).catch(() => setState("error"));
  }, []);
  useEffect(load, [load]);

  useEffect(() => {
    if (tab !== "agreement" || !me?.contracts[0] || contractHtml) return;
    fetch(`/api/portal/contracts/${me.contracts[0].id}`).then(async (r) => {
      if (r.ok) setContractHtml(((await r.json()) as { signed_html: string }).signed_html);
    });
  }, [tab, me, contractHtml]);

  const signOut = async () => {
    await fetch("/api/portal/logout", { method: "POST" }).catch(() => {});
    setMe(null);
    setState("signed_out");
  };

  if (state === "signed_out") return <SignIn />;
  if (state === "error") return <Shell><p className="text-gray-400">Couldn't load your portal. Refresh to try again.</p></Shell>;
  if (state === "loading" || !me) return <Shell><div className="h-64 rounded-xl bg-gray-900/60 animate-pulse" /></Shell>;

  const contract = me.contracts[0];
  const active = me.catalog.filter((t) => !t.removed_at);
  const past = me.catalog.filter((t) => t.removed_at);
  const earned = me.statements.reduce((s, x) => s + x.total_cents, 0);
  const paid = me.statements.filter((x) => x.paid).reduce((s, x) => s + x.total_cents, 0);

  return (
    <Shell>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
        <div className="min-w-0">
          <h1 className="text-2xl font-black">{me.licensors.map((l) => l.company_name).join(", ")}</h1>
          <p className="text-sm text-gray-400">{me.email}{contract ? ` · ${Number(contract.revenue_share_percent)}% revenue share` : ""}</p>
        </div>
        <button onClick={signOut} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500">
          <LogOut className="w-4 h-4" /> Sign out
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
        {[
          { k: "Total earned", v: money(earned) },
          { k: "Paid", v: money(paid) },
          { k: "Pending payment", v: money(earned - paid) },
          { k: "Titles on ReelMotion", v: String(active.length) },
        ].map((x) => (
          <div key={x.k} className="rounded-xl border border-gray-800 bg-gray-900/50 p-3">
            <p className="text-xs text-gray-500">{x.k}</p>
            <p className="text-lg font-black mt-0.5">{x.v}</p>
          </div>
        ))}
      </div>

      <div className="space-y-3 mb-6">
        {me.licensors.map((l) => (
          <PayoutSetup
            key={l.id}
            licensor={{ ...l, company_name: me.licensors.length > 1 ? l.company_name : "" }}
            configured={me.payoutsConfigured}
            onStatus={(s) => setMe((m) => m && { ...m, licensors: m.licensors.map((x) => (x.id === l.id ? { ...x, payout_status: s } : x)) })}
          />
        ))}
      </div>

      <div className="flex gap-1 bg-gray-900 border border-gray-800 rounded-lg p-1 w-fit mb-6">
        {(["statements", "catalog", "agreement"] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-4 py-1.5 rounded-md text-sm font-medium capitalize ${tab === t ? "bg-red-600 text-white" : "text-gray-400 hover:text-white"}`}>
            {t}
          </button>
        ))}
      </div>

      {tab === "statements" && me.payouts.length > 0 && (
        <section className="mb-6">
          <h2 className="font-bold mb-2">Payments</h2>
          <ul className="divide-y divide-gray-800 rounded-xl border border-gray-800">
            {me.payouts.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                <span>{p.periods.map(monthName).join(", ")} <span className="text-gray-500">· sent {day(p.sent_at)}</span></span>
                <span className="flex items-center gap-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${p.status === "paid" ? "bg-emerald-600/20 text-emerald-400" : p.status === "failed" ? "bg-red-900/40 text-red-300" : "bg-blue-600/20 text-blue-300"}`}>
                    {p.status === "paid" ? `Paid ${day(p.paid_at)}` : p.status === "failed" ? "Failed, will be retried" : "On its way"}
                  </span>
                  <span className="font-bold">{money(p.amount_cents)}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {tab === "statements" && (
        <div className="space-y-3">
          {me.statements.length === 0 ? (
            <p className="text-gray-400 text-sm">No statements yet. Statements appear after each month is finalized, within 30 days of month end.</p>
          ) : me.statements.map((s) => <StatementCard key={s.period} s={s} />)}
        </div>
      )}

      {tab === "catalog" && (
        <div className="space-y-6">
          <section>
            <h2 className="font-bold mb-2">On ReelMotion now ({active.length})</h2>
            {active.length === 0 ? <p className="text-sm text-gray-400">None of your titles are on the service right now.</p> : (
              <ul className="divide-y divide-gray-800 rounded-xl border border-gray-800">
                {active.map((t) => (
                  <li key={t.id} className="flex flex-wrap justify-between gap-2 px-4 py-2.5 text-sm">
                    <span className="flex items-center gap-2"><CheckCircle className="w-4 h-4 text-emerald-400" />{label(t)}</span>
                    <span className="text-gray-500">Since {day(t.added_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {past.length > 0 && (
            <section>
              <h2 className="font-bold mb-2">Previously on ReelMotion</h2>
              <ul className="divide-y divide-gray-800 rounded-xl border border-gray-800">
                {past.map((t) => (
                  <li key={t.id} className="flex flex-wrap justify-between gap-2 px-4 py-2.5 text-sm text-gray-400">
                    <span>{label(t)}</span><span>{day(t.added_at)} – {day(t.removed_at)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}

      {tab === "agreement" && contract && (
        <div className="space-y-4">
          <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-4 text-sm space-y-1">
            <p>Contract #{contract.id} · signed by {contract.signer_name}, {contract.signer_title}, on {day(contract.signed_at)}</p>
            <p>{Number(contract.revenue_share_percent)}% revenue share · {contract.term_years}-year term from {day(contract.effective_date)} · {contract.territory} · {contract.exclusivity}</p>
            <p className="text-xs text-gray-500 break-all">Document fingerprint (SHA-256): {contract.signed_hash}</p>
          </div>
          {contractHtml ? <ContractDocument html={contractHtml} /> : <div className="h-64 rounded-xl bg-gray-900/60 animate-pulse" />}
        </div>
      )}
    </Shell>
  );
}
