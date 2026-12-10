import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAdminRole } from "@/react-app/hooks/useAdminRole";
import { apiFetch } from "@/react-app/utils/api";
import ContractDocument from "@/react-app/components/ContractDocument";
import { Copy, FileSignature, Plus, Send, X } from "lucide-react";

interface Contract {
  id: number;
  status: "draft" | "sent" | "signed" | "void";
  revenue_share_percent: string;
  effective_date: string | null;
  term_years: number;
  territory: string;
  exclusivity: string;
  governing_state: string;
  payment_method: string;
  minimum_payout_cents: number;
  sent_at: string | null;
  first_viewed_at: string | null;
  signed_at: string | null;
  signer_name: string | null;
  signer_title: string | null;
  signed_hash: string | null;
  company_name: string;
  contact_name: string | null;
  contact_email: string;
}
interface Detail {
  contract: Contract;
  html: string;
  signerIp: string | null;
  events: { action: string; actor: string | null; ip: string | null; created_at: string }[];
}

const input = "w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600";
const STATUS: Record<Contract["status"], string> = {
  draft: "bg-gray-700/40 text-gray-300",
  sent: "bg-blue-600/20 text-blue-300",
  signed: "bg-emerald-600/20 text-emerald-400",
  void: "bg-red-900/30 text-red-300",
};
const d = (v: string | null) => (v ? new Date(v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—");

interface TermsForm {
  company_name: string; contact_email: string; contact_name: string; revenue_share_percent: string;
  effective_date: string; term_years: string; territory: string; exclusivity: string;
  governing_state: string; payment_method: string; minimum_payout: string;
}
const emptyTerms: TermsForm = {
  company_name: "", contact_email: "", contact_name: "", revenue_share_percent: "60", effective_date: "",
  term_years: "2", territory: "Worldwide", exclusivity: "Non-exclusive", governing_state: "California",
  payment_method: "ACH", minimum_payout: "25",
};
const toPayload = (f: TermsForm) => ({
  company_name: f.company_name, contact_email: f.contact_email, contact_name: f.contact_name,
  revenue_share_percent: Number(f.revenue_share_percent), effective_date: f.effective_date || null,
  term_years: Number(f.term_years), territory: f.territory, exclusivity: f.exclusivity,
  governing_state: f.governing_state, payment_method: f.payment_method,
  minimum_payout_cents: Math.round(Number(f.minimum_payout) * 100),
});

function TermsFields({ form, setForm }: { form: TermsForm; setForm: (f: TermsForm) => void }) {
  const field = (k: keyof TermsForm, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="text-sm space-y-1">
      <span className="text-gray-400">{label}</span>
      <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} className={input} {...props} />
    </label>
  );
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      {field("company_name", "Company name", { required: true })}
      {field("contact_email", "Contact email (link goes here)", { type: "email", required: true })}
      {field("contact_name", "Contact name (optional)")}
      {field("revenue_share_percent", "Revenue share to licensor (%)", { type: "number", min: 1, max: 99, step: "0.5", required: true })}
      {field("effective_date", "Effective date (blank = date signed)", { type: "date" })}
      {field("term_years", "Initial term (years)", { type: "number", min: 1, max: 10, required: true })}
      {field("territory", "Territory")}
      {field("exclusivity", "Exclusivity")}
      {field("governing_state", "Governing law (state)")}
      {field("payment_method", "Payment method")}
      {field("minimum_payout", "Minimum payout ($)", { type: "number", min: 0, step: "1" })}
    </div>
  );
}

function ContractDetail({ id, onChanged, onClose }: { id: number; onChanged: () => void; onClose: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<TermsForm>(emptyTerms);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [confirmVoid, setConfirmVoid] = useState(false);

  const load = useCallback(() => {
    apiFetch(`/api/admin/contracts/${id}`).then(async (r) => {
      if (!r.ok) return;
      const body = (await r.json()) as Detail;
      setDetail(body);
      const c = body.contract;
      setForm({
        company_name: c.company_name, contact_email: c.contact_email, contact_name: c.contact_name ?? "",
        revenue_share_percent: String(Number(c.revenue_share_percent)), effective_date: c.effective_date ?? "",
        term_years: String(c.term_years), territory: c.territory, exclusivity: c.exclusivity,
        governing_state: c.governing_state, payment_method: c.payment_method,
        minimum_payout: String(c.minimum_payout_cents / 100),
      });
    });
  }, [id]);
  useEffect(load, [load]);

  const call = async (path: string, method: string, body?: unknown, done?: (b: Record<string, unknown>) => void) => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await apiFetch(`/api/admin/contracts/${id}${path}`, { method, body: body ? JSON.stringify(body) : undefined });
      const b = (await r.json()) as Record<string, unknown>;
      if (!r.ok) throw new Error((b.error as string) ?? "That didn't work.");
      done?.(b);
      load();
      onChanged();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "That didn't work.");
    } finally {
      setBusy(false);
    }
  };

  if (!detail) return <div className="h-64 rounded-xl bg-gray-900/60 animate-pulse" />;
  const c = detail.contract;
  const editable = c.status === "draft" || c.status === "sent";

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setMessage("Link copied."); } catch { setMessage("Select the link above and copy it."); }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-black">{c.company_name}</h2>
          <p className="text-sm text-gray-400">Contract #{c.id} · {Number(c.revenue_share_percent)}% revenue share · {c.contact_email}</p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`px-2.5 py-1 rounded-full text-xs font-bold capitalize ${STATUS[c.status]}`}>{c.status}</span>
          <button onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg hover:bg-gray-800"><X className="w-4 h-4" /></button>
        </div>
      </div>

      {c.status === "signed" && (
        <div className="rounded-xl border border-emerald-700/40 bg-emerald-900/10 p-4 text-sm space-y-1">
          <p>Signed by <strong>{c.signer_name}</strong>, {c.signer_title}, on {new Date(c.signed_at!).toLocaleString()}{detail.signerIp ? ` from ${detail.signerIp}` : ""}.</p>
          <p className="text-xs text-gray-400 break-all">SHA-256 of the signed text: {c.signed_hash}</p>
        </div>
      )}

      {editable && (
        <div className="flex flex-wrap gap-2">
          <button onClick={() => call("/send", "POST", undefined, (b) => {
            setLink(b.link as string);
            setMessage(b.emailed ? `Emailed to ${c.contact_email}. You can also copy the link below.` : "Email didn't send. Copy the link below and send it yourself.");
          })} disabled={busy} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-50">
            <Send className="w-4 h-4" /> {c.status === "sent" ? "Send a new link" : "Send signing link"}
          </button>
          <button onClick={() => setEditing((v) => !v)} className="px-4 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500">
            {editing ? "Close editor" : "Edit terms"}
          </button>
          {!confirmVoid ? (
            <button onClick={() => setConfirmVoid(true)} className="px-4 py-2 rounded-lg border border-gray-700 text-sm text-red-300 hover:border-red-700">Void</button>
          ) : (
            <span className="flex items-center gap-2 text-sm">
              Void this contract? The link stops working.
              <button onClick={() => call("/void", "POST")} disabled={busy} className="px-3 py-1.5 rounded-lg bg-red-700 text-sm font-bold">Yes, void</button>
              <button onClick={() => setConfirmVoid(false)} className="px-3 py-1.5 rounded-lg border border-gray-700 text-sm">Cancel</button>
            </span>
          )}
        </div>
      )}
      {c.status === "sent" && !link && (
        <p className="text-xs text-gray-500">Sent {d(c.sent_at)}{c.first_viewed_at ? ` · opened ${d(c.first_viewed_at)}` : " · not opened yet"}. Links are only shown when created; send a new link to get one to copy (the old link stops working).</p>
      )}
      {link && (
        <div className="flex items-center gap-2">
          <input readOnly value={link} onFocus={(e) => e.target.select()} className={`${input} font-mono text-xs`} aria-label="Signing link" />
          <button onClick={() => copy(link)} className="flex items-center gap-1 px-3 py-2 rounded-lg border border-gray-700 text-sm"><Copy className="w-4 h-4" /> Copy</button>
        </div>
      )}
      {message && <p className="text-sm text-gray-300">{message}</p>}

      {editing && editable && (
        <form onSubmit={(e) => { e.preventDefault(); call("", "PUT", toPayload(form), () => setEditing(false)); }}
          className="rounded-xl border border-gray-800 bg-gray-900/50 p-4 space-y-3">
          <TermsFields form={form} setForm={setForm} />
          <button type="submit" disabled={busy} className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-50">Save terms</button>
        </form>
      )}

      <ContractDocument html={detail.html} />

      <section>
        <h3 className="text-sm font-bold mb-2">Audit trail</h3>
        <ul className="text-xs text-gray-400 space-y-1">
          {detail.events.map((e, i) => (
            <li key={i}>{new Date(e.created_at).toLocaleString()} · {e.action} · {e.actor ?? "system"}{e.ip ? ` · ${e.ip}` : ""}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export default function AdminAcquisitions() {
  const { isAdmin, isChecking } = useAdminRole();
  const navigate = useNavigate();
  const [contracts, setContracts] = useState<Contract[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<TermsForm>(emptyTerms);
  const [createError, setCreateError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);

  useEffect(() => {
    if (!isChecking && !isAdmin) navigate("/admin");
  }, [isAdmin, isChecking, navigate]);

  const load = useCallback(() => {
    apiFetch("/api/admin/contracts")
      .then(async (r) => { if (r.ok) setContracts((await r.json()) as Contract[]); })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { if (isAdmin) load(); }, [isAdmin, load]);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    const r = await apiFetch("/api/admin/contracts", { method: "POST", body: JSON.stringify(toPayload(form)) });
    const b = (await r.json()) as { id?: number; error?: string };
    if (!r.ok) return setCreateError(b.error ?? "Couldn't create the contract.");
    setCreating(false);
    setForm(emptyTerms);
    load();
    setSelected(b.id!);
  };

  if (isChecking || loading) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="w-10 h-10 border-2 border-red-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black text-white">
      <div className="max-w-5xl mx-auto px-4 pb-16" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 5rem)" }}>
        <Link to="/admin" className="text-sm text-gray-500 hover:text-gray-400">← Admin</Link>
        <div className="flex flex-wrap items-end justify-between gap-3 mt-1 mb-6">
          <div>
            <h1 className="text-2xl font-black">Acquisitions</h1>
            <p className="text-sm text-gray-400 mt-1">Catalog license agreements: draft, send a signing link, and track signatures.</p>
          </div>
          {!creating && (
            <button onClick={() => { setCreating(true); setSelected(null); }} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold">
              <Plus className="w-4 h-4" /> New contract
            </button>
          )}
        </div>

        {creating && (
          <form onSubmit={create} className="rounded-xl border border-gray-800 bg-gray-900/50 p-5 mb-6 space-y-4">
            <h2 className="font-bold">New catalog license</h2>
            <TermsFields form={form} setForm={setForm} />
            {createError && <p className="text-sm text-red-400">{createError}</p>}
            <div className="flex gap-2">
              <button type="submit" className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold">Create draft</button>
              <button type="button" onClick={() => setCreating(false)} className="px-4 py-2 rounded-lg border border-gray-700 text-sm">Cancel</button>
            </div>
          </form>
        )}

        {selected !== null ? (
          <ContractDetail id={selected} onChanged={load} onClose={() => setSelected(null)} />
        ) : contracts.length === 0 ? (
          <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-10 text-center">
            <FileSignature className="w-8 h-8 mx-auto text-gray-600 mb-3" />
            <p className="text-gray-400">No contracts yet. Create one to send a licensor their signing link.</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-gray-800">
            <table className="w-full text-sm">
              <thead className="bg-gray-950 text-left text-gray-500">
                <tr>
                  <th className="px-3 py-2.5 font-medium">Company</th>
                  <th className="px-3 py-2.5 font-medium">Share</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-3 py-2.5 font-medium">Sent</th>
                  <th className="px-3 py-2.5 font-medium">Opened</th>
                  <th className="px-3 py-2.5 font-medium">Signed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-900">
                {contracts.map((c) => (
                  <tr key={c.id} className="hover:bg-gray-900/50 cursor-pointer" onClick={() => setSelected(c.id)}>
                    <td className="px-3 py-2.5">
                      <button className="text-left hover:underline" onClick={(e) => { e.stopPropagation(); setSelected(c.id); }}>{c.company_name}</button>
                      <div className="text-xs text-gray-500">{c.contact_email}</div>
                    </td>
                    <td className="px-3 py-2.5">{Number(c.revenue_share_percent)}%</td>
                    <td className="px-3 py-2.5"><span className={`px-2 py-0.5 rounded-full text-xs font-bold capitalize ${STATUS[c.status]}`}>{c.status}</span></td>
                    <td className="px-3 py-2.5 text-gray-400">{d(c.sent_at)}</td>
                    <td className="px-3 py-2.5 text-gray-400">{d(c.first_viewed_at)}</td>
                    <td className="px-3 py-2.5 text-gray-400">{d(c.signed_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
