import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/react-app/utils/api";
import { AlertTriangle, RefreshCw, Send } from "lucide-react";

interface Payee {
  licensor_id: number; company_name: string; contact_email: string; trolley_status: string | null;
  balance_cents: number; minimum_payout_cents: number; statements: number; periods: string[]; ready: boolean; blocker: string | null;
}
interface BatchPayout {
  id: number; licensor_id: number; company_name: string; amount_cents: number; periods: string[];
  status: string; trolley_status: string | null; failure_reason: string | null; paid_at: string | null;
}
interface Batch {
  id: number; status: "pending_review" | "processing" | "complete" | "error"; total_cents: number; trolley_batch_id: string | null;
  created_by: string | null; sent_by: string | null; created_at: string; sent_at: string | null; completed_at: string | null;
  last_synced_at: string | null; error: string | null; payouts: BatchPayout[];
}

const money = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (v: string | null) => (v ? new Date(v).toLocaleString() : "—");
const BATCH_STATUS: Record<Batch["status"], { text: string; cls: string }> = {
  pending_review: { text: "Awaiting approval", cls: "bg-yellow-600/20 text-yellow-300" },
  processing: { text: "Processing at Trolley", cls: "bg-blue-600/20 text-blue-300" },
  complete: { text: "Complete", cls: "bg-emerald-600/20 text-emerald-400" },
  error: { text: "Error, not sent", cls: "bg-red-900/40 text-red-300" },
};

function BatchCard({ batch, onChanged }: { batch: Batch; onChanged: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const act = async (action: "send" | "sync" | "cancel") => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await apiFetch(`/api/admin/payouts/batches/${batch.id}/${action}`, { method: "POST" });
      const b = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(b.error ?? "That didn't work.");
      setMessage(action === "send" ? "Sent to Trolley. Licensors were emailed." : action === "sync" ? "Statuses updated from Trolley." : "Batch canceled.");
      setConfirming(false);
      onChanged();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };

  const s = BATCH_STATUS[batch.status];
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-bold">Batch #{batch.id} · {money(batch.total_cents)}</p>
          <p className="text-xs text-gray-500">
            Created {when(batch.created_at)} by {batch.created_by ?? "admin"}
            {batch.sent_at ? ` · sent ${when(batch.sent_at)} by ${batch.sent_by ?? "admin"}` : ""}
            {batch.last_synced_at ? ` · checked ${when(batch.last_synced_at)}` : ""}
          </p>
        </div>
        <span className={`text-xs px-2.5 py-1 rounded-full font-bold ${s.cls}`}>{s.text}</span>
      </div>
      {batch.error && <p className="text-sm text-red-300 flex gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />{batch.error}</p>}

      <div className="overflow-x-auto rounded-lg border border-gray-800">
        <table className="w-full text-sm">
          <thead className="bg-gray-950 text-left text-gray-500">
            <tr>
              <th className="px-3 py-2 font-medium">Licensor</th>
              <th className="px-3 py-2 font-medium">Months</th>
              <th className="px-3 py-2 font-medium text-right">Amount</th>
              <th className="px-3 py-2 font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-900">
            {batch.payouts.map((p) => (
              <tr key={p.id}>
                <td className="px-3 py-2">{p.company_name}</td>
                <td className="px-3 py-2 text-gray-400">{p.periods.join(", ")}</td>
                <td className="px-3 py-2 text-right">{money(p.amount_cents)}</td>
                <td className="px-3 py-2">
                  <span className="capitalize">{p.status.replace("_", " ")}</span>
                  {p.trolley_status && p.trolley_status !== p.status && <span className="text-gray-500"> · Trolley: {p.trolley_status}</span>}
                  {p.failure_reason && <span className="block text-xs text-red-300">{p.failure_reason}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {(batch.status === "pending_review" || batch.status === "error") && (
          confirming ? (
            <>
              <span className="text-sm text-yellow-300">Send {money(batch.total_cents)} to {batch.payouts.length} licensor{batch.payouts.length === 1 ? "" : "s"} now? Money leaves your Trolley balance.</span>
              <button onClick={() => act("send")} disabled={busy} className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-50">
                {busy ? "Sending…" : "Yes, approve and send"}
              </button>
              <button onClick={() => setConfirming(false)} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Cancel</button>
            </>
          ) : (
            <button onClick={() => setConfirming(true)} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold">
              <Send className="w-4 h-4" /> {batch.status === "error" ? "Retry sending" : "Approve and send"}
            </button>
          )
        )}
        {batch.status === "pending_review" && !batch.trolley_batch_id && !confirming && (
          <button onClick={() => act("cancel")} disabled={busy} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Cancel batch</button>
        )}
        {(batch.status === "processing" || batch.status === "complete") && (
          <button onClick={() => act("sync")} disabled={busy} className="flex items-center gap-1.5 px-4 py-2 rounded-lg border border-gray-700 text-sm">
            <RefreshCw className={`w-4 h-4 ${busy ? "animate-spin" : ""}`} /> Check status
          </button>
        )}
      </div>
      {message && <p className="text-sm text-gray-300">{message}</p>}
    </div>
  );
}

export default function RoyaltyPayouts() {
  const [data, setData] = useState<{ configured: boolean; payees: Payee[]; batches: Batch[] } | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    apiFetch("/api/admin/payouts").then(async (r) => { if (r.ok) setData(await r.json()); });
  }, []);
  useEffect(load, [load]);

  const refreshRecipient = async (id: number) => {
    await apiFetch(`/api/admin/payouts/recipients/${id}/refresh`, { method: "POST" });
    load();
  };

  const createBatch = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await apiFetch("/api/admin/payouts/batches", { method: "POST", body: JSON.stringify({ licensor_ids: [...selected] }) });
      const b = (await r.json()) as { batchId?: number | null; skipped?: string[]; error?: string };
      if (!r.ok) throw new Error(b.error ?? "Couldn't create the batch.");
      setMessage(b.batchId
        ? `Batch #${b.batchId} created. Review it below, then approve and send.${b.skipped?.length ? ` Skipped: ${b.skipped.join("; ")}` : ""}`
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
          Pay licensors what finalized statements say they're owed, through Trolley. Licensors add bank details and tax forms in their portal; ReelMotion never stores them.
        </p>
      </div>
      {!data.configured && (
        <p className="text-sm text-yellow-300 flex gap-2 rounded-xl border border-yellow-600/40 bg-yellow-600/5 p-3">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          Trolley isn't connected yet. Add TROLLEY_ACCESS_KEY and TROLLEY_SECRET_KEY in Railway (use sandbox keys first to test). Until then licensors can't set up payouts and batches can't be sent.
        </p>
      )}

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
                  <th className="px-3 py-2 font-medium">Payout setup</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-900">
                {owed.map((p) => (
                  <tr key={p.licensor_id}>
                    <td className="px-3 py-2">
                      <input type="checkbox" disabled={!p.ready} checked={selected.has(p.licensor_id)} aria-label={`Select ${p.company_name}`}
                        onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(p.licensor_id); else n.delete(p.licensor_id); return n; })} />
                    </td>
                    <td className="px-3 py-2">{p.company_name}<span className="block text-xs text-gray-500">{p.contact_email}</span></td>
                    <td className="px-3 py-2 text-right font-bold">{money(p.balance_cents)}<span className="block text-xs font-normal text-gray-500">min {money(p.minimum_payout_cents)}</span></td>
                    <td className="px-3 py-2 text-gray-400">{p.periods.join(", ")}</td>
                    <td className="px-3 py-2">
                      {p.ready ? <span className="text-emerald-400">Ready</span> : <span className="text-gray-400">{p.blocker}</span>}
                      {p.trolley_status && data.configured && (
                        <button onClick={() => refreshRecipient(p.licensor_id)} className="ml-2 text-xs text-gray-500 hover:text-white">Refresh</button>
                      )}
                    </td>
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
