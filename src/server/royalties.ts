import { query } from "./db.js";

// A royalty period is a calendar month ("YYYY-MM") or "all".
export function parsePeriod(raw: string | undefined): string {
  if (raw === "all") return "all";
  if (raw && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return raw;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function periodBounds(period: string): { start: string; end: string } | null {
  if (period === "all") return null;
  const [y, m] = period.split("-").map(Number);
  return {
    start: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
    end: new Date(Date.UTC(y, m, 1)).toISOString(),
  };
}

export interface CatalogRight {
  id: number;
  rights_holder_id: number;
  name: string;
  royalty_percent: number;
  payout: number;
}

export interface CatalogVideo {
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
}

export interface CatalogSeries {
  id: number;
  title: string;
  episode_count: number;
  watch_hours: number;
  share_percent: number;
  revenue: number;
  unassigned_episodes: number;
  episodes: CatalogVideo[];
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

// Splits the period's collected revenue across every video by its share of watch time.
export async function computeCatalog(period: string) {
  const bounds = periodBounds(period);
  const params = bounds ? [bounds.start, bounds.end] : [];
  const paidWhere = bounds ? "WHERE paid_at >= $1 AND paid_at < $2" : "";
  const dailyWhere = bounds ? "WHERE day >= $1::date AND day < $2::date" : "";
  const historyWhere = bounds ? "WHERE last_watched_at >= $1 AND last_watched_at < $2" : "";

  const [pool, tracked, estimated, videos, series, rights] = await Promise.all([
    query<{ cents: string }>(`SELECT COALESCE(SUM(amount_cents), 0)::text AS cents FROM payments ${paidWhere}`, params),
    query<{ video_id: number; seconds: string }>(
      `SELECT video_id, SUM(seconds)::text AS seconds FROM watch_daily ${dailyWhere} GROUP BY video_id`, params),
    query<{ video_id: number; seconds: string }>(
      `SELECT video_id, SUM(last_position_seconds)::text AS seconds FROM playback_history ${historyWhere} GROUP BY video_id`, params),
    query<{ id: number; title: string; series_id: number | null; season_number: number | null; episode_number: number | null; is_published: boolean }>(
      `SELECT id, title, series_id, season_number, episode_number, is_published FROM videos
       ORDER BY series_id NULLS LAST, season_number NULLS LAST, episode_number NULLS LAST, title`),
    query<{ id: number; title: string }>("SELECT id, title FROM series ORDER BY title"),
    query<{ id: number; video_id: number; rights_holder_id: number; name: string; royalty_percent: number }>(
      `SELECT vr.id, vr.video_id, vr.rights_holder_id, rh.name, vr.royalty_percent
       FROM video_rights vr JOIN rights_holders rh ON rh.id = vr.rights_holder_id ORDER BY rh.name`),
  ]);

  // Actual watch time where it's been tracked; otherwise saved playback positions as an estimate.
  const trackedTotal = tracked.rows.reduce((s, r) => s + Number(r.seconds), 0);
  const watchSource = trackedTotal > 0 ? "tracked" : "estimated";
  const secondsByVideo = new Map<number, number>(
    (trackedTotal > 0 ? tracked.rows : estimated.rows).map((r) => [r.video_id, Number(r.seconds)])
  );
  const totalSeconds = [...secondsByVideo.values()].reduce((s, v) => s + v, 0);
  const revenuePool = Number(pool.rows[0].cents) / 100;

  const rightsByVideo = new Map<number, typeof rights.rows>();
  for (const r of rights.rows) {
    rightsByVideo.set(r.video_id, [...(rightsByVideo.get(r.video_id) ?? []), r]);
  }

  const catalogVideos: CatalogVideo[] = videos.rows.map((v) => {
    const seconds = secondsByVideo.get(v.id) ?? 0;
    const share = totalSeconds > 0 ? seconds / totalSeconds : 0;
    const revenue = share * revenuePool;
    const videoRights = rightsByVideo.get(v.id) ?? [];
    return {
      ...v,
      watch_hours: round(seconds / 3600, 2),
      share_percent: round(share * 100, 1),
      revenue: round(revenue),
      rights: videoRights.map((r) => ({
        id: r.id,
        rights_holder_id: r.rights_holder_id,
        name: r.name,
        royalty_percent: Number(r.royalty_percent),
        payout: round(revenue * (Number(r.royalty_percent) / 100)),
      })),
      assigned_percent: round(videoRights.reduce((s, r) => s + Number(r.royalty_percent), 0), 1),
    };
  });

  const catalogSeries: CatalogSeries[] = series.rows.map((s) => {
    const episodes = catalogVideos.filter((v) => v.series_id === s.id);
    return {
      id: s.id,
      title: s.title,
      episode_count: episodes.length,
      watch_hours: round(episodes.reduce((t, e) => t + e.watch_hours, 0), 2),
      share_percent: round(episodes.reduce((t, e) => t + e.share_percent, 0), 1),
      revenue: round(episodes.reduce((t, e) => t + e.revenue, 0)),
      unassigned_episodes: episodes.filter((e) => e.rights.length === 0).length,
      episodes,
    };
  });
  catalogSeries.sort((a, b) => b.revenue - a.revenue || a.title.localeCompare(b.title));

  const standalone = catalogVideos
    .filter((v) => v.series_id === null)
    .sort((a, b) => b.revenue - a.revenue || a.title.localeCompare(b.title));

  return {
    period,
    revenuePool: round(revenuePool),
    totalWatchHours: round(totalSeconds / 3600, 1),
    watchSource,
    totalPayouts: round(catalogVideos.reduce((s, v) => s + v.rights.reduce((t, r) => t + r.payout, 0), 0)),
    unassignedVideos: catalogVideos.filter((v) => v.rights.length === 0).length,
    series: catalogSeries,
    videos: standalone,
    allVideos: catalogVideos,
  };
}
