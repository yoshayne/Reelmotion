import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useAdminRole } from "@/react-app/hooks/useAdminRole";
import { apiFetch } from "@/react-app/utils/api";
import { Download, Search } from "lucide-react";

type ColumnType = "text" | "date" | "money" | "number" | "hours";
interface Table {
  title: string;
  columns: { key: string; label: string; type?: ColumnType }[];
  rows: Record<string, unknown>[];
}
interface Detail {
  title: string;
  description: string;
  tables: Table[];
}

const RANGES = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "60", label: "60 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
  { value: "all", label: "All time" },
];

function display(value: unknown, type: ColumnType = "text"): string {
  if (value === null || value === undefined || value === "") return "—";
  switch (type) {
    case "date": {
      const d = new Date(String(value));
      return isNaN(d.getTime()) ? String(value) : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    }
    case "money":
      return `$${Number(value).toFixed(2)}`;
    case "hours": {
      const hours = Number(value);
      return hours < 1 ? `${Math.round(hours * 60)} min` : `${hours.toFixed(1)} h`;
    }
    case "number":
      return Number(value).toLocaleString("en-US", { maximumFractionDigits: 1 });
    default:
      return String(value);
  }
}

function sortValue(value: unknown, type: ColumnType = "text"): number | string {
  if (value === null || value === undefined || value === "") return type === "text" ? "" : -Infinity;
  if (type === "date") return new Date(String(value)).getTime();
  if (type === "money" || type === "number" || type === "hours") return Number(value);
  return String(value).toLowerCase();
}

function toCsv(table: Table): string {
  const escape = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const header = table.columns.map((c) => escape(c.label)).join(",");
  const lines = table.rows.map((r) =>
    table.columns.map((c) => escape(r[c.key] === null || r[c.key] === undefined ? "" : display(r[c.key], c.type))).join(",")
  );
  return [header, ...lines].join("\n");
}

function DataTable({ table, filename }: { table: Table; filename: string }) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    let out = term
      ? table.rows.filter((r) => table.columns.some((c) => display(r[c.key], c.type).toLowerCase().includes(term)))
      : table.rows;
    if (sort) {
      const col = table.columns.find((c) => c.key === sort.key);
      out = [...out].sort((a, b) => {
        const av = sortValue(a[sort.key], col?.type);
        const bv = sortValue(b[sort.key], col?.type);
        return av < bv ? -sort.dir : av > bv ? sort.dir : 0;
      });
    }
    return out;
  }, [table, search, sort]);

  const download = () => {
    const blob = new Blob([toCsv({ ...table, rows })], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${filename}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="mb-10">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <h2 className="text-lg font-bold">{table.title}</h2>
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <div className="relative flex-1 sm:w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search…"
              aria-label={`Search ${table.title}`}
              className="w-full bg-gray-900 border border-gray-700 rounded-lg pl-9 pr-3 py-2 text-sm focus:outline-none focus:border-red-600"
            />
          </div>
          <button
            onClick={download}
            disabled={rows.length === 0}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-gray-700 text-sm hover:border-gray-500 disabled:opacity-40"
          >
            <Download className="w-4 h-4" /> CSV
          </button>
        </div>
      </div>
      <div className="overflow-x-auto rounded-xl border border-gray-800">
        <table className="w-full text-sm">
          <thead className="bg-gray-950">
            <tr className="text-left text-gray-500">
              {table.columns.map((c) => (
                <th key={c.key} className="px-3 py-2.5 font-medium whitespace-nowrap">
                  <button
                    onClick={() => setSort((s) => (s?.key === c.key ? { key: c.key, dir: s.dir === 1 ? -1 : 1 } : { key: c.key, dir: -1 }))}
                    className="hover:text-white"
                  >
                    {c.label}
                    {sort?.key === c.key ? (sort.dir === 1 ? " ▲" : " ▼") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-900">
            {rows.map((r, i) => (
              <tr key={i} className="hover:bg-gray-900/50">
                {table.columns.map((c) => (
                  <td key={c.key} className="px-3 py-2.5 whitespace-nowrap">{display(r[c.key], c.type)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <p className="text-center py-10 text-gray-500">Nothing here for this period.</p>}
      </div>
    </section>
  );
}

export default function AdminMetricDetail() {
  const { metric = "" } = useParams<{ metric: string }>();
  const { isCreator, isChecking } = useAdminRole();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const range = RANGES.some((r) => r.value === params.get("days")) ? params.get("days")! : "30";
  const [data, setData] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isChecking && !isCreator) navigate("/browse");
  }, [isCreator, isChecking, navigate]);

  useEffect(() => {
    if (!isCreator) return;
    setLoading(true);
    setError(null);
    apiFetch(`/api/admin/analytics/details/${encodeURIComponent(metric)}?days=${range}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(r.status === 404 ? "That metric doesn't exist." : "Couldn't load this report.");
        setData((await r.json()) as Detail);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [isCreator, metric, range]);

  const backDays = range === "all" ? "30" : range;

  return (
    <div className="min-h-screen bg-black text-white">
      <div className="max-w-6xl mx-auto px-4 pb-16" style={{ paddingTop: "calc(max(env(safe-area-inset-top), 0px) + 5rem)" }}>
        <Link to={`/admin?days=${backDays}`} className="text-sm text-gray-500 hover:text-gray-400">← Insights</Link>
        <div className="flex flex-wrap items-end justify-between gap-4 mt-1 mb-6">
          <div className="min-w-0">
            <h1 className="text-2xl font-black">{data?.title ?? "Report"}</h1>
            {data?.description && <p className="text-sm text-gray-400 mt-1 max-w-2xl">{data.description}</p>}
          </div>
          <div className="flex flex-wrap gap-1 bg-gray-900 border border-gray-800 rounded-xl p-1" role="group" aria-label="Date range">
            {RANGES.map((r) => (
              <button
                key={r.value}
                onClick={() => setParams({ days: r.value })}
                className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${r.value === range ? "bg-red-600 text-white font-bold" : "text-gray-400 hover:text-white"}`}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        {error && <p className="text-sm text-red-400">{error}</p>}
        {loading && !data && (
          <div className="flex justify-center py-20">
            <div className="w-10 h-10 border-2 border-red-600 border-t-transparent rounded-full animate-spin" />
          </div>
        )}
        {data && (
          <div className={loading ? "opacity-60" : ""}>
            {data.tables.map((t) => (
              <DataTable key={t.title.replace(/\d+/g, "")} table={t} filename={`reelmotion-${metric}-${range}`} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
