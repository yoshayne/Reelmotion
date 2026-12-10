import { useCallback, useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/react-app/utils/api";
import { ChevronDown, ChevronRight, Film, Plus, Search, X } from "lucide-react";

interface CatalogRight {
  id: number;
  rights_holder_id: number;
  name: string;
  royalty_percent: number;
  payout: number;
  source: "manual" | "contract";
  contract_id: number | null;
}

interface CatalogVideo {
  id: number;
  title: string;
  series_id: number | null;
  season_number: number | null;
  episode_number: number | null;
  is_published: boolean;
  watch_hours: number;
  share_percent: number;
  revenue: number;
  rights: CatalogRight[];
  assigned_percent: number;
  compensation_type: string | null;
  effective_compensation_type: string;
  agreement_signed_at: string | null;
  eligible: boolean;
  ineligible_reason: string | null;
  contract_id: number | null;
  contract_company: string | null;
}

const COMPENSATION_LABELS: Record<string, string> = {
  filmmaker_watch_hour_share: "Filmmaker revenue share",
  distributor_license_fee: "Distributor license fee",
  distributor_revenue_share: "Distributor revenue share",
  reelmotion_owned_or_controlled: "ReelMotion owned",
  not_eligible_for_creator_pool: "Not in creator pool",
};

// Sets compensation type and agreement for one video or every episode of a series.
function AgreementForm({
  target, initial, onSaved, onCancel,
}: {
  target: { kind: "video" | "series"; id: number };
  initial: { compensation_type: string | null; agreement_signed_at: string | null };
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [type, setType] = useState(initial.compensation_type ?? "auto");
  const [signed, setSigned] = useState(initial.agreement_signed_at ?? "");
  const [reference, setReference] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/admin/${target.kind === "video" ? "videos" : "series"}/${target.id}/compensation`, {
        method: "PUT",
        body: JSON.stringify({
          compensation_type: type === "auto" ? null : type,
          agreement_signed_at: signed || null,
          agreement_reference: reference || null,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? "Couldn't save the agreement.");
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the agreement.");
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="mt-3 p-3 rounded-lg bg-gray-950 border border-gray-800 flex flex-col gap-2">
      <p className="text-xs text-gray-400">
        {target.kind === "series" ? "Agreement for every episode in this series" : "Agreement for this title"}. Only filmmaker revenue-share titles with a signed date share revenue.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Compensation type"
          className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600">
          <option value="auto">Automatic (revenue share if someone is attached)</option>
          {Object.entries(COMPENSATION_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <input type="date" value={signed} onChange={(e) => setSigned(e.target.value)} aria-label="Agreement signed on"
          className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600" />
        <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Agreement reference (optional)"
          className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600" />
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={saving} className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-50">
          {saving ? "Saving…" : "Save agreement"}
        </button>
        <button type="button" onClick={onCancel} className="px-3 py-1.5 rounded-lg border border-gray-700 text-sm">Cancel</button>
      </div>
    </form>
  );
}

interface CatalogSeries {
  id: number;
  title: string;
  episode_count: number;
  watch_hours: number;
  share_percent: number;
  revenue: number;
  unassigned_episodes: number;
  ineligible_episodes: number;
  episodes: CatalogVideo[];
}

interface Catalog {
  period: string;
  revenuePool: number;
  totalWatchHours: number;
  watchSource: "tracked" | "estimated";
  totalPayouts: number;
  unassignedVideos: number;
  series: CatalogSeries[];
  videos: CatalogVideo[];
}

export interface HolderOption {
  id: number;
  name: string;
}

const currency = (n: number) => `$${n.toFixed(2)}`;
const hours = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`);
const thisMonth = () => {
  const n = new Date();
  return `${n.getUTCFullYear()}-${String(n.getUTCMonth() + 1).padStart(2, "0")}`;
};

function episodeLabel(v: CatalogVideo) {
  if (v.episode_number == null) return "";
  return `S${v.season_number ?? 1} E${v.episode_number} · `;
}

// Inline form to attach an existing or new person to one video or a whole series.
function AttachForm({
  holders, target, onSaved, onCancel,
}: {
  holders: HolderOption[];
  target: { kind: "video"; id: number; assigned: number } | { kind: "series"; id: number };
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [holderId, setHolderId] = useState<string>(holders[0] ? String(holders[0].id) : "new");
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const remaining = target.kind === "video" ? Math.max(0, 100 - target.assigned) : 100;
  const [percent, setPercent] = useState(String(Math.min(60, remaining) || 60));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const pct = Number(percent);
    if (!(pct > 0 && pct <= 100)) return setError("Enter a royalty between 1 and 100%.");
    if (target.kind === "video" && pct > remaining) {
      return setError(`Only ${remaining}% of this video is left to assign.`);
    }
    if (holderId === "new" && !newName.trim()) return setError("Enter the person's name.");
    setSaving(true);
    setError(null);
    try {
      let rightsHolderId = Number(holderId);
      if (holderId === "new") {
        const res = await apiFetch("/api/admin/rights-holders", {
          method: "POST",
          body: JSON.stringify({ name: newName.trim(), email: newEmail.trim() || undefined }),
        });
        if (!res.ok) throw new Error("Couldn't create that person.");
        rightsHolderId = ((await res.json()) as { id: number }).id;
      }
      const res = await apiFetch(target.kind === "video" ? "/api/admin/video-rights" : "/api/admin/video-rights/series", {
        method: "POST",
        body: JSON.stringify(
          target.kind === "video"
            ? { video_id: target.id, rights_holder_id: rightsHolderId, royalty_percent: pct }
            : { series_id: target.id, rights_holder_id: rightsHolderId, royalty_percent: pct }
        ),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? "Couldn't attach that person.");
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't attach that person.");
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="mt-3 p-3 rounded-lg bg-gray-950 border border-gray-800 flex flex-col gap-2">
      <p className="text-xs text-gray-400">
        {target.kind === "series" ? "Attach to every published episode in this series" : "Attach a person to this video"}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-[1fr_7rem] gap-2">
        <select
          value={holderId}
          onChange={(e) => setHolderId(e.target.value)}
          aria-label="Rights holder"
          className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600"
        >
          {holders.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          <option value="new">+ New person…</option>
        </select>
        <div className="relative">
          <input
            type="number" min={1} max={100} step="0.1" value={percent}
            onChange={(e) => setPercent(e.target.value)}
            aria-label="Royalty percent"
            className="w-full bg-gray-900 border border-gray-700 rounded-lg pl-3 pr-7 py-2 text-sm focus:outline-none focus:border-red-600"
          />
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-gray-500">%</span>
        </div>
      </div>
      {holderId === "new" && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input
            value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Name (e.g. director)"
            className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600"
          />
          <input
            type="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} placeholder="Email (optional)"
            className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600"
          />
        </div>
      )}
      {error && <p className="text-xs text-red-400">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" disabled={saving} className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-sm font-bold disabled:opacity-50">
          {saving ? "Saving…" : "Attach"}
        </button>
        <button type="button" onClick={onCancel} className="px-3 py-1.5 rounded-lg border border-gray-700 text-sm">Cancel</button>
      </div>
    </form>
  );
}

function VideoRow({
  video, holders, onChanged, nested,
}: {
  video: CatalogVideo;
  holders: HolderOption[];
  onChanged: () => void;
  nested?: boolean;
}) {
  const [attaching, setAttaching] = useState(false);
  const [editingAgreement, setEditingAgreement] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);
  // Titles that are or were in a licensor's catalog take their terms from that contract.
  const managedByContract = video.contract_id !== null || video.ineligible_reason === "Not in a licensor's catalog this month";

  const remove = async (rightId: number) => {
    setRemoving(rightId);
    try {
      await apiFetch(`/api/admin/video-rights/${rightId}`, { method: "DELETE" });
      onChanged();
    } finally {
      setRemoving(null);
    }
  };

  return (
    <div className={`p-3 ${nested ? "border-b border-gray-900 last:border-b-0" : "bg-gray-900/50 border border-gray-800 rounded-xl"}`}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 min-w-[12rem]">
          <p className="text-sm font-medium">
            <span className="text-gray-500">{episodeLabel(video)}</span>
            {video.title}
            {!video.is_published && <span className="ml-2 text-[10px] uppercase tracking-wider text-gray-500 border border-gray-700 rounded px-1.5 py-0.5">Unpublished</span>}
          </p>
          <p className={`text-xs mt-0.5 ${video.eligible ? "text-emerald-400" : "text-gray-500"}`}>
            {video.eligible
              ? video.contract_id
                ? `In ${video.contract_company ?? "a licensor"}'s catalog · contract #${video.contract_id} signed ${video.agreement_signed_at}`
                : `In the filmmaker pool · agreement signed ${video.agreement_signed_at}`
              : `${COMPENSATION_LABELS[video.effective_compensation_type] ?? "Not in pool"} · ${video.ineligible_reason}`}
          </p>
          <div className="flex items-center gap-2 mt-1.5">
            <div className="flex-1 max-w-[12rem] h-1.5 bg-gray-800 rounded-full overflow-hidden">
              <div className="h-full bg-red-600 rounded-full" style={{ width: `${Math.min(video.share_percent, 100)}%` }} />
            </div>
            <span className="text-xs text-gray-500">{video.share_percent}% · {hours(video.watch_hours)}</span>
          </div>
        </div>
        <p className="text-sm font-bold text-emerald-400 whitespace-nowrap">{currency(video.revenue)}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2 mt-2">
        {video.rights.length === 0 && <span className="text-xs text-yellow-400">No one attached</span>}
        {video.rights.map((r) => (
          <span key={r.id} className="inline-flex items-center gap-1.5 text-xs bg-gray-800 rounded-full pl-2.5 pr-1 py-1">
            {r.name} · {r.royalty_percent}% · <span className="text-emerald-400">{currency(r.payout)}</span>
            {r.source === "contract" ? (
              <span className="pr-1.5 text-gray-400">contract #{r.contract_id}</span>
            ) : (
              <button
                onClick={() => remove(r.id)}
                disabled={removing === r.id}
                aria-label={`Remove ${r.name} from ${video.title}`}
                className="p-0.5 rounded-full hover:bg-gray-700 disabled:opacity-40"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </span>
        ))}
        {managedByContract && (
          <span className="text-xs text-gray-500">Managed in Acquisitions</span>
        )}
        {!managedByContract && !attaching && video.assigned_percent < 100 && (
          <button onClick={() => setAttaching(true)} className="inline-flex items-center gap-1 text-xs text-red-400 hover:text-red-300">
            <Plus className="w-3 h-3" /> Attach person
          </button>
        )}
        {!managedByContract && !editingAgreement && (
          <button onClick={() => setEditingAgreement(true)} className="text-xs text-gray-400 hover:text-white">
            Agreement
          </button>
        )}
      </div>

      {attaching && (
        <AttachForm
          holders={holders}
          target={{ kind: "video", id: video.id, assigned: video.assigned_percent }}
          onSaved={() => { setAttaching(false); onChanged(); }}
          onCancel={() => setAttaching(false)}
        />
      )}
      {editingAgreement && (
        <AgreementForm
          target={{ kind: "video", id: video.id }}
          initial={{ compensation_type: video.compensation_type, agreement_signed_at: video.agreement_signed_at }}
          onSaved={() => { setEditingAgreement(false); onChanged(); }}
          onCancel={() => setEditingAgreement(false)}
        />
      )}
    </div>
  );
}

function SeriesRow({
  series, holders, onChanged, forceOpen,
}: {
  series: CatalogSeries;
  holders: HolderOption[];
  onChanged: () => void;
  forceOpen: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [editingAgreement, setEditingAgreement] = useState(false);
  const isOpen = open || forceOpen;
  const people = [...new Set(series.episodes.flatMap((e) => e.rights.map((r) => r.name)))];

  return (
    <div className="bg-gray-900/50 border border-gray-800 rounded-xl">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={isOpen}
        className="w-full flex flex-wrap items-center gap-3 p-4 text-left"
      >
        {isOpen ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
        <div className="flex-1 min-w-[12rem]">
          <p className="font-bold">{series.title}</p>
          <p className="text-xs text-gray-500 mt-0.5">
            {series.episode_count} episode{series.episode_count === 1 ? "" : "s"} · {series.share_percent}% of watch time · {hours(series.watch_hours)}
            {people.length > 0 && ` · ${people.join(", ")}`}
          </p>
          {series.unassigned_episodes > 0 && (
            <p className="text-xs text-yellow-400 mt-0.5">{series.unassigned_episodes} episode{series.unassigned_episodes === 1 ? "" : "s"} with no one attached</p>
          )}
          {series.ineligible_episodes > 0 && (
            <p className="text-xs text-gray-500 mt-0.5">{series.ineligible_episodes} episode{series.ineligible_episodes === 1 ? "" : "s"} not in the filmmaker pool</p>
          )}
        </div>
        <p className="font-black text-emerald-400 whitespace-nowrap">{currency(series.revenue)}</p>
      </button>

      {isOpen && (
        <div className="px-4 pb-4">
          {editingAgreement && (
            <div className="mb-3">
              <AgreementForm
                target={{ kind: "series", id: series.id }}
                initial={{ compensation_type: series.episodes[0]?.compensation_type ?? null, agreement_signed_at: series.episodes[0]?.agreement_signed_at ?? null }}
                onSaved={() => { setEditingAgreement(false); onChanged(); }}
                onCancel={() => setEditingAgreement(false)}
              />
            </div>
          )}
          {!attaching ? (
            <div className="flex flex-wrap gap-3 mb-2">
              <button onClick={() => setAttaching(true)} className="inline-flex items-center gap-1 text-xs text-red-400 hover:text-red-300">
                <Plus className="w-3 h-3" /> Attach person to all episodes
              </button>
              {!editingAgreement && (
                <button onClick={() => setEditingAgreement(true)} className="text-xs text-gray-400 hover:text-white">
                  Agreement for all episodes
                </button>
              )}
            </div>
          ) : (
            <div className="mb-3">
              <AttachForm
                holders={holders}
                target={{ kind: "series", id: series.id }}
                onSaved={() => { setAttaching(false); onChanged(); }}
                onCancel={() => setAttaching(false)}
              />
            </div>
          )}
          {series.episodes.length === 0 ? (
            <p className="text-sm text-gray-500">No episodes yet.</p>
          ) : (
            // Long series scroll inside the card instead of stretching the page.
            <div className="max-h-[28rem] overflow-y-auto rounded-lg border border-gray-800 bg-black/40">
              {series.episodes.map((e) => (
                <VideoRow key={e.id} video={e} holders={holders} onChanged={onChanged} nested />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function RoyaltyCatalog({ holders, onHoldersChanged }: { holders: HolderOption[]; onHoldersChanged: () => void }) {
  const [period, setPeriod] = useState(thisMonth);
  const [data, setData] = useState<Catalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    apiFetch(`/api/admin/royalties/catalog?period=${period}`)
      .then(async (r) => {
        if (!r.ok) throw new Error("Couldn't load revenue by title.");
        setData((await r.json()) as Catalog);
        setError(null);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [period]);

  useEffect(load, [load]);

  const changed = () => {
    load();
    onHoldersChanged();
  };

  const term = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!data) return null;
    if (!term) return { series: data.series, videos: data.videos };
    return {
      series: data.series
        .map((s) => (s.title.toLowerCase().includes(term) ? s : { ...s, episodes: s.episodes.filter((e) => e.title.toLowerCase().includes(term)) }))
        .filter((s) => s.title.toLowerCase().includes(term) || s.episodes.length > 0),
      videos: data.videos.filter((v) => v.title.toLowerCase().includes(term)),
    };
  }, [data, term]);

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h2 className="font-bold">Revenue by title</h2>
          <p className="text-xs text-gray-500 mt-0.5 max-w-xl">
            Net revenue for the period (after tax, Stripe fees and refunds), split across titles in the filmmaker pool by qualified watch time. Attach the people who get paid and record each title's agreement.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="month"
            value={period === "all" ? thisMonth() : period}
            onChange={(e) => e.target.value && setPeriod(e.target.value)}
            disabled={period === "all"}
            aria-label="Month"
            className="bg-gray-800 border border-gray-700 text-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-red-600 disabled:opacity-40"
          />
          <button
            onClick={() => setPeriod((p) => (p === "all" ? thisMonth() : "all"))}
            className={`px-3 py-2 rounded-lg text-sm border ${period === "all" ? "bg-red-600 border-red-600 font-bold" : "border-gray-700 text-gray-300 hover:border-gray-500"}`}
          >
            All time
          </button>
        </div>
      </div>

      {error && <p className="text-sm text-red-400 mb-3">{error}</p>}

      {data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
          {[
            { label: "Net revenue to share", value: currency(data.revenuePool) },
            { label: "Qualified watch time in pool", value: hours(data.totalWatchHours), note: data.watchSource === "estimated" ? "Partly estimated (before session tracking)" : undefined },
            { label: "Owed to rights holders", value: currency(data.totalPayouts) },
            { label: "Videos with no one attached", value: String(data.unassignedVideos) },
          ].map((k) => (
            <div key={k.label} className="bg-gray-900/60 border border-gray-800 rounded-xl p-3">
              <p className="text-xs text-gray-500">{k.label}</p>
              <p className="text-lg font-black mt-0.5">{k.value}</p>
              {k.note && <p className="text-[11px] text-gray-500">{k.note}</p>}
            </div>
          ))}
        </div>
      )}

      <div className="relative mb-4">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
        <input
          type="search" value={search} onChange={(e) => setSearch(e.target.value)}
          placeholder="Search series or videos…" aria-label="Search titles"
          className="w-full bg-gray-900 border border-gray-700 rounded-xl pl-10 pr-4 py-2.5 text-sm focus:outline-none focus:border-red-600"
        />
      </div>

      {loading && !data && <div className="h-40 bg-gray-900/60 border border-gray-800 rounded-xl animate-pulse" />}

      {filtered && (
        <div className={`space-y-6 ${loading ? "opacity-60" : ""}`}>
          {filtered.series.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs uppercase tracking-widest text-gray-500">Series</h3>
              {filtered.series.map((s) => (
                <SeriesRow key={s.id} series={s} holders={holders} onChanged={changed} forceOpen={!!term} />
              ))}
            </section>
          )}
          <section className="space-y-2">
            <h3 className="text-xs uppercase tracking-widest text-gray-500 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5" /> Films &amp; standalone videos
            </h3>
            {filtered.videos.length === 0 ? (
              <p className="text-sm text-gray-500">{term ? "No matches." : "No standalone videos."}</p>
            ) : (
              filtered.videos.map((v) => <VideoRow key={v.id} video={v} holders={holders} onChanged={changed} />)
            )}
          </section>
        </div>
      )}
    </div>
  );
}
