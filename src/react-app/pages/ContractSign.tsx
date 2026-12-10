import { useEffect, useState } from "react";
import { useParams } from "react-router";
import ContractDocument from "@/react-app/components/ContractDocument";
import { CheckCircle } from "lucide-react";

interface Awaiting {
  status: "awaiting_signature";
  companyName: string | null;
  contactEmail: string;
  contactName: string | null;
  entityDescription: string | null;
  address: string | null;
  revenueSharePercent: number;
  html: string;
}
interface Signed {
  status: "signed";
  signedAt: string;
  signerName: string;
  hash: string;
  html: string;
}

const input = "w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:border-red-600";

const US_STATES = [
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware", "District of Columbia",
  "Florida", "Georgia", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana", "Maine",
  "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada",
  "New Hampshire", "New Jersey", "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon",
  "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota", "Tennessee", "Texas", "Utah", "Vermont", "Virginia",
  "Washington", "West Virginia", "Wisconsin", "Wyoming", "Puerto Rico",
];

// How each business type reads in the contract's Deal Terms.
const SIGNER_ROLES = [
  "Owner", "Co-Owner", "Managing Member", "Member", "Partner", "Managing Partner", "President", "Vice President",
  "CEO", "COO", "CFO", "Director", "Executive Producer", "Producer", "Distributor", "Sales Agent",
  "Rights Manager", "Licensing Manager", "Authorized Representative", "Attorney-in-Fact",
];

const ENTITY_TYPES: { value: string; label: string; phrase: (place: string) => string }[] = [
  { value: "llc", label: "Limited liability company (LLC)", phrase: (p) => `${p} limited liability company` },
  { value: "corporation", label: "Corporation (including S corp)", phrase: (p) => `${p} corporation` },
  { value: "nonprofit", label: "Nonprofit corporation", phrase: (p) => `${p} nonprofit corporation` },
  { value: "partnership", label: "General partnership", phrase: (p) => `${p} general partnership` },
  { value: "lp", label: "Limited partnership (LP)", phrase: (p) => `${p} limited partnership` },
  { value: "llp", label: "Limited liability partnership (LLP)", phrase: (p) => `${p} limited liability partnership` },
  { value: "sole", label: "Sole proprietor", phrase: (p) => `sole proprietor based in ${p}` },
  { value: "individual", label: "Individual (not a business)", phrase: (p) => `individual residing in ${p}` },
];

function describeEntity(state: string, type: string): string {
  const t = ENTITY_TYPES.find((e) => e.value === type);
  if (!t || !state) return "";
  if (state === "Outside the United States") {
    return type === "sole" || type === "individual" ? `${t.phrase("a country outside the United States")}` : `${t.phrase("").trim()} organized outside the United States`;
  }
  return t.phrase(state);
}

// Public page reached from the private link ReelMotion emails to a licensor.
export default function ContractSign() {
  const { token = "" } = useParams<{ token: string }>();
  const [data, setData] = useState<Awaiting | Signed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ company_name: "", entity_description: "", address: "", contact_name: "", signer_name: "", signer_title: "", agree: false });
  const [entityState, setEntityState] = useState("");
  const [entityType, setEntityType] = useState("");
  const [role, setRole] = useState("");
  const [otherRole, setOtherRole] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`/api/contracts/sign/${encodeURIComponent(token)}`)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error ?? "This link isn't valid.");
        setData(body);
        if (body.status === "awaiting_signature") {
          setForm((f) => ({
            ...f,
            company_name: body.companyName ?? "",
            entity_description: body.entityDescription ?? "",
            address: body.address ?? "",
            contact_name: body.contactName ?? "",
          }));
        }
      })
      .catch((e: Error) => setError(e.message));
  }, [token]);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: k === "agree" ? e.target.checked : e.target.value }));

  const sign = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setSubmitError(null);
    try {
      const r = await fetch(`/api/contracts/sign/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, entity_description: describeEntity(entityState, entityType), signer_title: role === "Other" ? otherRole : role }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error ?? "Couldn't sign. Try again.");
      // Reload to show the signed copy exactly as stored.
      const fresh = await fetch(`/api/contracts/sign/${encodeURIComponent(token)}`).then((x) => x.json());
      setData(fresh);
      window.scrollTo({ top: 0 });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Couldn't sign. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-black text-white">
      <div className="max-w-3xl mx-auto px-4 pb-16" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 2rem)" }}>
        <p className="font-black text-lg tracking-tight mb-6">REEL<span style={{ color: "#E8001D" }}>MOTION</span></p>

        {error && (
          <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-6">
            <h1 className="text-xl font-black mb-2">Link unavailable</h1>
            <p className="text-gray-400">{error}</p>
          </div>
        )}

        {!error && !data && <div className="h-64 rounded-xl bg-gray-900/60 animate-pulse" />}

        {data?.status === "signed" && (
          <div className="space-y-6">
            <div className="rounded-xl border border-emerald-700/50 bg-emerald-900/20 p-5">
              <h1 className="text-xl font-black flex items-center gap-2"><CheckCircle className="w-5 h-5 text-emerald-400" /> Agreement signed</h1>
              <p className="text-sm text-gray-300 mt-1">
                Signed by {data.signerName} on {new Date(data.signedAt).toLocaleString()}. A copy has been emailed to you.
              </p>
              <p className="text-xs text-gray-500 mt-2 break-all">Document fingerprint (SHA-256): {data.hash}</p>
            </div>
            <ContractDocument html={data.html} />
          </div>
        )}

        {data?.status === "awaiting_signature" && (
          <div className="space-y-6">
            <div>
              <h1 className="text-2xl font-black">Content agreement{data.companyName ? ` for ${data.companyName}` : ""}</h1>
              <p className="text-sm text-gray-400 mt-1">
                Review the agreement below ({data.revenueSharePercent}% revenue share to you), add your company details, and sign at the bottom.
              </p>
            </div>

            <ContractDocument html={data.html} />

            <form onSubmit={sign} className="rounded-xl border border-gray-800 bg-gray-900/50 p-5 space-y-4">
              <div>
                <h2 className="font-bold">Your company details</h2>
                <p className="text-xs text-gray-500">These appear in the Deal Terms of your signed copy.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="text-sm space-y-1 sm:col-span-2">
                  <span className="text-gray-400">Legal company name</span>
                  <input required value={form.company_name} onChange={set("company_name")} placeholder="e.g. Sunrise Pictures LLC" autoComplete="organization" className={input} />
                </label>
                <label className="text-sm space-y-1">
                  <span className="text-gray-400">State where your business is registered</span>
                  <select required value={entityState} onChange={(e) => setEntityState(e.target.value)} className={input}>
                    <option value="">Select a state</option>
                    {US_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
                    <option value="Outside the United States">Outside the United States</option>
                  </select>
                </label>
                <label className="text-sm space-y-1">
                  <span className="text-gray-400">Type of business</span>
                  <select required value={entityType} onChange={(e) => setEntityType(e.target.value)} className={input}>
                    <option value="">Select a type</option>
                    {ENTITY_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </label>
                <label className="text-sm space-y-1">
                  <span className="text-gray-400">Primary contact name</span>
                  <input required value={form.contact_name} onChange={set("contact_name")} className={input} />
                </label>
                <label className="text-sm space-y-1 sm:col-span-2">
                  <span className="text-gray-400">Company address</span>
                  <input required value={form.address} onChange={set("address")} className={input} />
                </label>
              </div>

              <div className="pt-2 border-t border-gray-800">
                <h2 className="font-bold mt-3">Sign</h2>
                <p className="text-xs text-gray-500">Signing as {data.contactEmail}.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="text-sm space-y-1">
                  <span className="text-gray-400">Full legal name</span>
                  <input required value={form.signer_name} onChange={set("signer_name")} autoComplete="name" className={input} />
                </label>
                <label className="text-sm space-y-1">
                  <span className="text-gray-400">Your role</span>
                  <select required value={role} onChange={(e) => setRole(e.target.value)} className={input}>
                    <option value="">Select your role</option>
                    {SIGNER_ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                    <option value="Other">Other</option>
                  </select>
                </label>
                {role === "Other" && (
                  <label className="text-sm space-y-1 sm:col-span-2">
                    <span className="text-gray-400">Your title</span>
                    <input required value={otherRole} onChange={(e) => setOtherRole(e.target.value)} className={input} />
                  </label>
                )}
              </div>
              <label className="flex items-start gap-2 text-sm text-gray-300">
                <input type="checkbox" checked={form.agree} onChange={set("agree")} className="mt-1" required />
                <span>
                  I have authority to sign for {form.company_name.trim() || "this company"}. I agree to this agreement and to sign it electronically; typing my name
                  above is my signature.
                </span>
              </label>
              {submitError && <p className="text-sm text-red-400">{submitError}</p>}
              <button type="submit" disabled={submitting || !form.agree}
                className="w-full sm:w-auto px-6 py-3 rounded-lg bg-red-600 hover:bg-red-500 font-bold disabled:opacity-40">
                {submitting ? "Signing…" : "Sign agreement"}
              </button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}
