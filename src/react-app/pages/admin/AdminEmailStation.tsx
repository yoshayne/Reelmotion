import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAdminRole } from "@/react-app/hooks/useAdminRole";
import { apiFetch } from "@/react-app/utils/api";

interface Campaign {
  id: string;
  name: string;
  description: string;
  subject: string;
  available: boolean;
  eligible: number;
  pending: number;
  already_sent: number;
  preview_html: string;
  recipients: { email: string; name: string | null }[];
  breakdown: Record<string, number> | null;
}

const BREAKDOWN_LABELS: Record<string, string> = {
  total_accounts: "Accounts in total",
  current_members: "Current members (paid or on trial)",
  former_members: "Former members (not eligible for another free month)",
  staff: "Admins and creators",
  sample_accounts: "Sample viewer accounts",
  no_email: "No email on file",
  unsubscribed: "Unsubscribed",
};

interface SendResult {
  sent: number;
  skipped: number;
  failed: number;
  errors: string[];
}

function CampaignCard({ campaign, onSent }: { campaign: Campaign; onSent: () => void }) {
  const [showPreview, setShowPreview] = useState(false);
  const [showRecipients, setShowRecipients] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"test" | "send" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<SendResult | null>(null);

  const sendTest = async () => {
    setBusy("test");
    setMessage(null);
    try {
      const res = await apiFetch(`/api/admin/email-campaigns/${campaign.id}/test`, { method: "POST" });
      const data = (await res.json()) as { sent_to?: string; error?: string };
      setMessage(res.ok ? `Test sent to ${data.sent_to}` : data.error ?? "Test failed");
    } catch {
      setMessage("Test failed");
    } finally {
      setBusy(null);
    }
  };

  const sendForReal = async () => {
    setBusy("send");
    setMessage(null);
    setResult(null);
    try {
      const res = await apiFetch(`/api/admin/email-campaigns/${campaign.id}/send`, { method: "POST" });
      const data = (await res.json()) as SendResult & { error?: string };
      if (!res.ok) setMessage(data.error ?? "Send failed");
      else setResult(data);
      onSent();
    } catch {
      setMessage("Send failed. Check the counts after refreshing; nobody is emailed twice.");
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  };

  return (
    <div className="rounded-2xl border border-gray-800 bg-gray-950 p-5 flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-black">{campaign.name}</h2>
        <p className="text-sm text-gray-400 mt-1">{campaign.description}</p>
        <p className="text-sm mt-2">
          <span className="text-gray-500">Subject: </span>
          {campaign.subject}
        </p>
      </div>

      <div className="flex flex-wrap gap-4 text-sm">
        <span><strong className="text-white">{campaign.pending}</strong> <span className="text-gray-500">will receive it</span></span>
        <span><strong className="text-white">{campaign.already_sent}</strong> <span className="text-gray-500">already sent</span></span>
      </div>

      {!campaign.available && (
        <p className="text-sm text-yellow-400">This email isn't available right now (the free-month promo has ended).</p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => setShowPreview((v) => !v)}
          className="px-4 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500"
        >
          {showPreview ? "Hide preview" : "Preview"}
        </button>
        <button
          onClick={() => setShowRecipients((v) => !v)}
          className="px-4 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500"
        >
          {showRecipients ? "Hide who's included" : "Who's included"}
        </button>
        <button
          onClick={sendTest}
          disabled={busy !== null}
          className="px-4 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500 disabled:opacity-50"
        >
          {busy === "test" ? "Sending test…" : "Send test to me"}
        </button>
        {!confirming ? (
          <button
            onClick={() => setConfirming(true)}
            disabled={busy !== null || !campaign.available || campaign.pending === 0}
            className="px-4 py-2 rounded-lg bg-red-600 text-sm font-bold hover:bg-red-500 disabled:opacity-40"
          >
            Send to {campaign.pending}
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-yellow-300">
              Send to {campaign.pending} {campaign.pending === 1 ? "person" : "people"}?
            </span>
            <button
              onClick={sendForReal}
              disabled={busy !== null}
              className="px-4 py-2 rounded-lg bg-red-600 text-sm font-bold hover:bg-red-500 disabled:opacity-50"
            >
              {busy === "send" ? "Sending…" : "Yes, send now"}
            </button>
            <button
              onClick={() => setConfirming(false)}
              disabled={busy !== null}
              className="px-4 py-2 rounded-lg border border-gray-700 text-sm"
            >
              Cancel
            </button>
          </div>
        )}
      </div>

      {message && <p className="text-sm text-gray-300">{message}</p>}

      {result && (
        <div className="text-sm rounded-lg bg-gray-900 p-3">
          <p>
            Sent {result.sent} · Skipped {result.skipped} · Failed {result.failed}
          </p>
          {result.errors.length > 0 && (
            <ul className="mt-2 text-xs text-gray-400 list-disc pl-5 space-y-0.5">
              {result.errors.slice(0, 20).map((e) => <li key={e}>{e}</li>)}
            </ul>
          )}
        </div>
      )}

      {showRecipients && (
        <div className="rounded-xl bg-gray-900 p-3 text-sm flex flex-col gap-3">
          {campaign.breakdown && (
            <div>
              <p className="text-xs uppercase tracking-wider text-gray-500 mb-1">Not included</p>
              <ul className="space-y-0.5">
                {Object.entries(BREAKDOWN_LABELS)
                  .filter(([key]) => key in campaign.breakdown!)
                  .map(([key, label]) => (
                    <li key={key} className="flex justify-between gap-4">
                      <span className="text-gray-400">{label}</span>
                      <span>{campaign.breakdown![key]}</span>
                    </li>
                  ))}
              </ul>
            </div>
          )}
          <div>
            <p className="text-xs uppercase tracking-wider text-gray-500 mb-1">
              Will receive it ({campaign.pending})
            </p>
            {campaign.recipients.length === 0 ? (
              <p className="text-gray-500">Nobody right now.</p>
            ) : (
              <ul className="max-h-64 overflow-y-auto space-y-0.5">
                {campaign.recipients.map((r) => (
                  <li key={r.email} className="flex justify-between gap-4 min-w-0">
                    <span className="truncate">{r.email}</span>
                    <span className="text-gray-500 truncate">{r.name ?? ""}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {showPreview && (
        <iframe
          title={`${campaign.name} preview`}
          srcDoc={campaign.preview_html}
          sandbox=""
          className="w-full rounded-xl border border-gray-800 bg-black"
          style={{ height: 560 }}
        />
      )}
    </div>
  );
}

export default function AdminEmailStation() {
  const { isAdmin, isChecking } = useAdminRole();
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isChecking && !isAdmin) navigate("/admin");
  }, [isAdmin, isChecking, navigate]);

  const load = () => {
    apiFetch("/api/admin/email-campaigns")
      .then(async (r) => {
        if (!r.ok) throw new Error("Couldn't load emails");
        setCampaigns((await r.json()) as Campaign[]);
        setError(null);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (isAdmin) load();
  }, [isAdmin]);

  if (isChecking || loading) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="w-10 h-10 border-2 border-red-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black text-white">
      <div className="max-w-3xl mx-auto px-4 pb-16" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 5rem)" }}>
        <div className="mb-6">
          <Link to="/admin" className="text-sm text-gray-500 hover:text-gray-400">← Admin</Link>
          <h1 className="text-2xl font-black mt-1">Email Station</h1>
          <p className="text-sm text-gray-400 mt-1">Prewritten emails. Each person receives each email at most once.</p>
        </div>
        {error && <p className="text-sm text-red-400 mb-4">{error}</p>}
        <div className="flex flex-col gap-5">
          {campaigns.map((c) => (
            <CampaignCard key={c.id} campaign={c} onSent={load} />
          ))}
        </div>
      </div>
    </div>
  );
}
