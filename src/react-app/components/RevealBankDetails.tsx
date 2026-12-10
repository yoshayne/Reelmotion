import { useEffect, useState } from "react";
import { apiFetch } from "@/react-app/utils/api";
import { Copy, Eye } from "lucide-react";

interface Revealed { holder_name: string; bank_name: string; account_type: string; routing_number: string; account_number: string }

// Shows a licensor's full bank numbers for 60 seconds. Every reveal is logged on the server.
export default function RevealBankDetails({ bankAccountId, label = "Reveal for Relay" }: { bankAccountId: number; label?: string }) {
  const [data, setData] = useState<Revealed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    const t = setTimeout(() => setData(null), 60_000);
    return () => clearTimeout(t);
  }, [data]);

  const reveal = async () => {
    setError(null);
    const r = await apiFetch(`/api/admin/bank-accounts/${bankAccountId}/reveal`, { method: "POST" });
    const b = (await r.json()) as Revealed & { error?: string };
    if (!r.ok) return setError(b.error ?? "Couldn't reveal.");
    setData(b);
  };

  const copy = async (k: string, v: string) => {
    try {
      await navigator.clipboard.writeText(v);
      setCopied(k);
      setTimeout(() => setCopied(null), 1500);
    } catch { /* user can select the text */ }
  };

  if (!data) {
    return (
      <span className="inline-flex flex-col gap-1">
        <button onClick={reveal} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-700 text-xs hover:border-gray-500">
          <Eye className="w-3.5 h-3.5" /> {label}
        </button>
        {error && <span className="text-xs text-red-400">{error}</span>}
      </span>
    );
  }
  const row = (k: string, name: string, v: string) => (
    <div className="flex items-center justify-between gap-3">
      <span className="text-gray-500">{name}</span>
      <span className="flex items-center gap-2 font-mono select-all">
        {v}
        <button onClick={() => copy(k, v)} aria-label={`Copy ${name}`} className="p-1 rounded hover:bg-gray-800">
          <Copy className="w-3.5 h-3.5" />
        </button>
        {copied === k && <span className="text-[10px] text-emerald-400">Copied</span>}
      </span>
    </div>
  );
  return (
    <div className="rounded-lg border border-yellow-600/40 bg-yellow-600/5 p-3 text-xs space-y-1.5 w-full max-w-md">
      {row("holder", "Account holder", data.holder_name)}
      {row("bank", "Bank", `${data.bank_name} (${data.account_type})`)}
      {row("routing", "Routing", data.routing_number)}
      {row("account", "Account", data.account_number)}
      <div className="flex justify-between pt-1">
        <span className="text-gray-500">Hides in 60 seconds. This view was logged.</span>
        <button onClick={() => setData(null)} className="text-gray-400 hover:text-white">Hide now</button>
      </div>
    </div>
  );
}
