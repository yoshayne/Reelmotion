import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAdminRole } from "@/react-app/hooks/useAdminRole";
import { apiFetch } from "@/react-app/utils/api";
import { Search } from "lucide-react";

interface SubscriberRow {
  id: number;
  email: string;
  display_name: string | null;
  created_at: string;
  plan: string | null;
  status: string | null;
  period_end_date: string | null;
}

export default function AdminSubscribers() {
  const { isAdmin, isCreator, isChecking } = useAdminRole();
  const navigate = useNavigate();
  const [subscribers, setSubscribers] = useState<SubscriberRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [appEmail, setAppEmail] = useState("");
  const [stripeEmail, setStripeEmail] = useState("");
  const [linking, setLinking] = useState(false);
  const [linkMessage, setLinkMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!isChecking && !isCreator) navigate("/browse");
  }, [isCreator, isChecking, navigate]);

  const loadSubscribers = () =>
    apiFetch("/api/admin/subscribers")
      .then((r) => r.json() as Promise<SubscriberRow[]>)
      .then(setSubscribers)
      .finally(() => setLoading(false));

  useEffect(() => {
    if (!isCreator) return;
    loadSubscribers();
  }, [isCreator]);

  const linkStripeCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setLinking(true);
    setLinkMessage(null);
    try {
      const res = await apiFetch("/api/admin/subscribers/link", {
        method: "POST",
        body: JSON.stringify({ app_email: appEmail, stripe_email: stripeEmail }),
      });
      const data = (await res.json()) as { linked?: number; error?: string };
      if (res.ok) {
        setLinkMessage({ ok: true, text: `Linked ${data.linked} subscription${data.linked === 1 ? "" : "s"} to ${appEmail}.` });
        setAppEmail("");
        setStripeEmail("");
        loadSubscribers();
      } else {
        setLinkMessage({ ok: false, text: data.error ?? "Couldn't link that customer." });
      }
    } catch {
      setLinkMessage({ ok: false, text: "Couldn't link that customer." });
    } finally {
      setLinking(false);
    }
  };

  const filtered = subscribers.filter(
    (s) => !search ||
      s.email.toLowerCase().includes(search.toLowerCase()) ||
      (s.display_name ?? "").toLowerCase().includes(search.toLowerCase())
  );

  const statusColor: Record<string, string> = {
    active: "text-green-400",
    trialing: "text-blue-400",
    past_due: "text-yellow-400",
    canceled: "text-gray-400",
  };

  if (isChecking || loading) return (
    <div className="min-h-screen bg-black flex items-center justify-center">
      <div className="w-10 h-10 border-2 border-red-600 border-t-transparent rounded-full animate-spin" />
    </div>
  );

  return (
    <div className="min-h-screen bg-black text-white">

      <div className="max-w-5xl mx-auto px-4 pb-16" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 5rem)" }}>
        <div className="mb-6">
          <Link to="/admin" className="text-sm text-gray-500 hover:text-gray-400">← Admin</Link>
          <h1 className="text-2xl font-black mt-1">Subscribers ({subscribers.length})</h1>
        </div>
        {isAdmin && (
          <form onSubmit={linkStripeCustomer} className="mb-6 rounded-2xl border border-gray-800 bg-gray-950 p-4">
            <h2 className="font-black">Link a Stripe customer</h2>
            <p className="text-xs text-gray-400 mt-1 mb-3">
              For someone who paid in Stripe with a different email than their app account.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input type="email" required placeholder="App account email" value={appEmail}
                onChange={(e) => setAppEmail(e.target.value)}
                className="bg-gray-900 border border-gray-700 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:border-red-600" />
              <input type="email" required placeholder="Email they paid with in Stripe" value={stripeEmail}
                onChange={(e) => setStripeEmail(e.target.value)}
                className="bg-gray-900 border border-gray-700 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:border-red-600" />
            </div>
            <div className="flex flex-wrap items-center gap-3 mt-3">
              <button type="submit" disabled={linking}
                className="px-4 py-2 rounded-lg bg-red-600 text-sm font-bold hover:bg-red-500 disabled:opacity-50">
                {linking ? "Linking…" : "Link"}
              </button>
              {linkMessage && (
                <span className={`text-sm ${linkMessage.ok ? "text-green-400" : "text-red-400"}`}>{linkMessage.text}</span>
              )}
            </div>
          </form>
        )}
        <div className="relative mb-4">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
          <input type="text" placeholder="Search by email or name..." value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full bg-gray-900 border border-gray-700 rounded-xl pl-10 pr-4 py-3 text-sm focus:outline-none focus:border-red-600" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-800 text-left text-gray-500">
                <th className="pb-3 font-medium">Email</th>
                <th className="pb-3 font-medium">Name</th>
                <th className="pb-3 font-medium">Plan</th>
                <th className="pb-3 font-medium">Status</th>
                <th className="pb-3 font-medium">Renewal</th>
                <th className="pb-3 font-medium">Joined</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-900">
              {filtered.map((s) => (
                <tr key={s.id} className="hover:bg-gray-900/50 transition-colors">
                  <td className="py-3 pr-4">{s.email}</td>
                  <td className="py-3 pr-4 text-gray-400">{s.display_name || "—"}</td>
                  <td className="py-3 pr-4 capitalize">{s.plan || "—"}</td>
                  <td className={`py-3 pr-4 capitalize ${statusColor[s.status ?? ""] ?? "text-gray-400"}`}>
                    {s.status || "—"}
                  </td>
                  <td className="py-3 pr-4 text-gray-400">
                    {s.period_end_date ? new Date(s.period_end_date).toLocaleDateString() : "—"}
                  </td>
                  <td className="py-3 text-gray-500">
                    {new Date(s.created_at).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <p className="text-center py-12 text-gray-500">No subscribers found</p>
          )}
        </div>
      </div>
    </div>
  );
}
