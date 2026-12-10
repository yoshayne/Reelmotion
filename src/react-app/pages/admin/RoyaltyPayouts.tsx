import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/react-app/utils/api";
import RevealBankDetails from "@/react-app/components/RevealBankDetails";

interface Payee {
  licensor_id: number; company_name: string; contact_email: string; payment_method: string;
  balance_cents: number; minimum_payout_cents: number; statements: number; periods: string[]; ready: boolean; blocker: string | null;
}
interface BatchPayout {
  id: number; licensor_id: number; company_name: string; contact_email: string; amount_cents: number; periods: string[];
  status: "pending_review" | "paid" | "failed"; reference: string | null; failure_reason: string | null; paid_at: string | null; paid_by: string | null;
  bank_account_id: number | null; bank_label: string | null; bank_verified: boolean | null;
}
interface Batch {
  id: number; status: "pending_review" | "processing" | "complete"; total_cents: number;
  created_by: string | null; created_at: string; completed_at: string | null; payouts: BatchPayout[];
}

const money = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "—");
const today = () => new Date().toISOString().slice(0, 10);
const input = "bg-gray-900 border border-gray-700 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-red-600";

// One payout line: send the transfer in Relay, then record it here.
function PayoutRow({ p, onChanged }: { p: BatchPayout; onChanged: () => void }) {
  const [mode, setMode] = useState<null | "paid" | "failed">(null);
  const [reference, setReference] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch(`/api/admin/payouts/${p.id}/${mode}`, {
        method: "POST",
        body: JSON.stringify(mode === "paid" ? { reference, paid_on: paidOn } : { reason }),
      });
      const b = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(b.error ?? "That didn't work.");
      setMode(null);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="flex-1 min-w-[12rem]">
          <span className="font-medium">{p.company_name}</span>
          <span className="block text-xs text-gray-500">{p.contact_email} · {p.periods.join(", ")}</span>
          {p.status === "pending_review" && (
            <span className={`block text-xs ${p.bank_verified ? "text-gray-400" : "text-yellow-300"}`}>
              {p.bank_label ? `${p.bank_label}${p.bank_verified ? " (verified)" : " (not verified — don't pay yet)"}` : "No bank details on file"}
            </span>
          )}
        </span>
        <span className="font-bold">{money(p.amount_cents)}</span>
        {p.status === "paid" && <span className="text-xs text-emerald-400">Paid {day(p.paid_at)} · ref {p.reference}</span>}
        {p.status === "failed" && <span className="text-xs text-red-300">Failed: {p.failure_reason}</span>}
        {p.status === "pending_review" && !mode && (
          <span className="flex gap-2">
            <button onClick={() => setMode("paid")} className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-bold">Mark paid</button>
            <button onClick={() => setMode("failed")} className="px-3 py-1.5 rounded-lg border border-gray-700 text-xs">Mark failed</button>
          </span>
        )}
        {p.status === "paid" && !mode && (
          <button onClick={() => setMode("failed")} className="text-xs text-gray-500 hover:text-red-300">Undo (mark failed)</button>
        )}
      </div>
      {p.status === "pending_review" && p.bank_account_id && p.bank_verified && <RevealBankDetails bankAccountId={p.bank_account_id} />}
      {mode && (
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2 rounded-lg bg-gray-950 border border-gray-800 p-2">
          {mode === "paid" ? (
            <>
              <input required value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Relay transfer reference" aria-label="Relay transfer reference" className={`${input} flex-1 min-w-[10rem]`} />
              <input required type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} aria-label="Date sent" className={input} />
            </>
          ) : (
            <input required value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What happened (e.g. returned: account closed)" aria-label="Failure reason" className={`${input} flex-1 min-w-[12rem]`} />
          )}
          <button type="submit" disabled={busy} className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-bold disabled:opacity-50">
            {busy ? "Saving…" : mode === "paid" ? "Record payment" : "Mark failed"}
          </button>
          <button type="button" onClick={() => setMode(null)} className="px-3 py-1.5 rounded-lg border border-gray-700 text-xs">Cancel</button>
          {error && <span className="text-xs text-red-400 w-full">{error}</span>}
        </form>
      )}
    </li>
  );
}

function BatchCard({ batch, onChanged }: { batch: Batch; onChanged: () => void }) {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const waiting = batch.payouts.filter((p) => p.status === "pending_review");
  const anyPaid = batch.payouts.some((p) => p.status === "paid");

  const cancel = async () => {
    const r = await apiFetch(`/api/admin/payouts/batches/${batch.id}/cancel`, { method: "POST" });
    const b = (await r.json()) as { error?: string };
    if (!r.ok) return setMessage(b.error ?? "Couldn't cancel.");
    onChanged();
  };

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-bold">Batch #{batch.id} · {money(batch.total_cents)}</p>
          <p className="text-xs text-gray-500">Created {day(batch.created_at)} by {batch.created_by ?? "admin"}</p>
        </div>
        <span className={`text-xs px-2.5 py-1 rounded-full font-bold ${waiting.length ? "bg-yellow-600/20 text-yellow-300" : "bg-emerald-600/20 text-emerald-400"}`}>
          {waiting.length ? `${waiting.length} to pay` : "Complete"}
        </span>
      </div>
      <ul className="divide-y divide-gray-800 mt-2">
        {batch.payouts.map((p) => <PayoutRow key={p.id} p={p} onChanged={onChanged} />)}
      </ul>
      {!anyPaid && (
        confirmCancel ? (
          <div className="flex items-center gap-2 mt-2 text-sm">
            <span className="text-yellow-300">Cancel this batch? Its statements go back to owed.</span>
            <button onClick={cancel} className="px-3 py-1.5 rounded-lg bg-red-700 text-xs font-bold">Yes, cancel</button>
            <button onClick={() => setConfirmCancel(false)} className="px-3 py-1.5 rounded-lg border border-gray-700 text-xs">Keep</button>
          </div>
        ) : (
          <button onClick={() => setConfirmCancel(true)} className="mt-2 text-xs text-gray-500 hover:text-white">Cancel batch</button>
        )
      )}
      {message && <p className="text-sm text-red-300 mt-2">{message}</p>}
    </div>
  );
}

export default function RoyaltyPayouts() {
  const [data, setData] = useState<{ payees: Payee[]; batches: Batch[] } | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    apiFetch("/api/admin/payouts").then(async (r) => { if (r.ok) setData(await r.json()); });
  }, []);
  useEffect(load, [load]);

  const createBatch = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await apiFetch("/api/admin/payouts/batches", { method: "POST", body: JSON.stringify({ licensor_ids: [...selected] }) });
      const b = (await r.json()) as { batchId?: number | null; skipped?: string[]; error?: string };
      if (!r.ok) throw new Error(b.error ?? "Couldn't create the batch.");
      setMessage(b.batchId
        ? `Batch #${b.batchId} created. Send each transfer in Relay, then record it below.${b.skipped?.length ? ` Skipped: ${b.skipped.join("; ")}` : ""}`
        : `Nothing to pay. ${b.skipped?.join("; ") ?? ""}`);
      setSelected(new Set());
      load();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Couldn't create the batch.");
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <div className="h-48 bg-gray-900/60 border border-gray-800 rounded-xl animate-pulse" />;
  const owed = data.payees.filter((p) => p.balance_cents > 0);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-bold">Payouts</h2>
        <p className="text-xs text-gray-500 mt-0.5 max-w-xl">
          What licensors are owed from finalized statements. Create a batch, send each transfer from Relay, then record its reference here.
          Recording a payment marks its statements paid and emails the licensor.
        </p>
      </div>

      <section className="space-y-2">
        <h3 className="text-sm font-bold">Owed to licensors</h3>
        {owed.length === 0 ? (
          <p className="text-sm text-gray-500">Nobody is owed anything right now. Balances appear after a month is finalized in Monthly Close.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-gray-800">
            <table className="w-full text-sm">
              <thead className="bg-gray-950 text-left text-gray-500">
                <tr>
                  <th className="px-3 py-2 w-8"></th>
                  <th className="px-3 py-2 font-medium">Licensor</th>
                  <th className="px-3 py-2 font-medium text-right">Owed</th>
                  <th className="px-3 py-2 font-medium">Months</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-900">
                {owed.map((p) => (
                  <tr key={p.licensor_id}>
                    <td className="px-3 py-2">
                      <input type="checkbox" disabled={!p.ready} checked={selected.has(p.licensor_id)} aria-label={`Select ${p.company_name}`}
                        onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(p.licensor_id); else n.delete(p.licensor_id); return n; })} />
                    </td>
                    <td className="px-3 py-2">{p.company_name}<span className="block text-xs text-gray-500">{p.contact_email} · {p.payment_method}</span></td>
                    <td className="px-3 py-2 text-right font-bold">{money(p.balance_cents)}<span className="block text-xs font-normal text-gray-500">min {money(p.minimum_payout_cents)}</span></td>
                    <td className="px-3 py-2 text-gray-400">{p.periods.join(", ")}</td>
                    <td className="px-3 py-2">{p.ready ? <span className="text-emerald-400">Ready to pay</span> : <span className="text-gray-400">{p.blocker}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {owed.length > 0 && (
          <button onClick={createBatch} disabled={busy || selected.size === 0}
            className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-40">
            {busy ? "Creating…" : `Create payout batch${selected.size ? ` (${selected.size})` : ""}`}
          </button>
        )}
        {message && <p className="text-sm text-gray-300">{message}</p>}
      </section>

      {data.batches.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-sm font-bold">Batches</h3>
          {data.batches.map((b) => <BatchCard key={b.id} batch={b} onChanged={load} />)}
        </section>
      )}
    </div>
  );
}
