import { pool, query } from "./db.js";

// Qualified-viewing rules for the filmmaker revenue pool.
export const VIEWING_RULES = {
  minimumSecondsPerTitle: 180, // a viewer's minutes on a title count once they've watched 3 minutes of it
  bucketSeconds: 5, // coverage resolution; each 5-second slice of a title counts once per viewer
  countRewatches: false,
  countTrialViewing: false,
  countFreeViewing: false,
} as const;

// A paying viewer: on a paid plan now. Members in a bonus free month count because that
// subscription has already been paid for; first-time free trials and free accounts don't.
export async function isPayingViewer(userId: number): Promise<boolean> {
  const r = await query(
    `SELECT 1 FROM users u
     JOIN subscriptions s ON s.user_id = u.id
     WHERE u.id = $1 AND u.role NOT IN ('admin', 'creator')
       AND (
         s.status = 'active'
         OR (s.status = 'trialing' AND EXISTS (
           SELECT 1 FROM payments p WHERE p.stripe_subscription_id = s.stripe_subscription_id))
       )
     LIMIT 1`,
    [userId]
  );
  return r.rows.length > 0;
}

// Marks [start, end) seconds as watched in the bitmap and returns how many seconds were new.
function markCovered(bitmap: Buffer, start: number, end: number): { bitmap: Buffer; newSeconds: number } {
  const size = VIEWING_RULES.bucketSeconds;
  const first = Math.max(0, Math.floor(start / size));
  const last = Math.floor(Math.max(start, end - 0.001) / size);
  const needed = Math.floor(last / 8) + 1;
  const out = bitmap.length >= needed ? Buffer.from(bitmap) : Buffer.concat([bitmap, Buffer.alloc(needed - bitmap.length)]);
  let newSeconds = 0;
  for (let b = first; b <= last; b++) {
    const byte = b >> 3;
    const mask = 1 << (b & 7);
    if (out[byte] & mask) continue;
    out[byte] |= mask;
    // Credit only the part of this slice inside the watched range.
    const sliceStart = b * size;
    newSeconds += Math.max(0, Math.min(end, sliceStart + size) - Math.max(start, sliceStart));
  }
  return { bitmap: out, newSeconds };
}

/**
 * Records a stretch of playback [segmentStart, segmentEnd) reported by the player.
 * Only forward playback that fits in the wall-clock time since the session's previous save counts.
 */
export async function recordQualifiedViewing(opts: {
  userId: number;
  videoId: number;
  sessionId: string;
  segmentStart: number;
  segmentEnd: number;
  durationSeconds?: number;
}) {
  const { userId, videoId, sessionId } = opts;
  let start = Number(opts.segmentStart);
  let end = Number(opts.segmentEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !sessionId) return;
  if (opts.durationSeconds && opts.durationSeconds > 0) end = Math.min(end, opts.durationSeconds);
  start = Math.max(0, start);
  if (end <= start) return;
  if (!(await isPayingViewer(userId))) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO viewer_title_progress (user_id, video_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, videoId]
    );
    const row = (await client.query<{
      covered: Buffer; covered_seconds: number; qualified: boolean; last_session_id: string | null; last_save_at: Date | null;
    }>(
      `SELECT covered, covered_seconds, qualified, last_session_id, last_save_at
       FROM viewer_title_progress WHERE user_id = $1 AND video_id = $2 FOR UPDATE`,
      [userId, videoId]
    )).rows[0];

    // Reject stretches longer than the real time that passed (seeks, replayed or forged saves).
    const sameSession = row.last_session_id === sessionId && row.last_save_at;
    const elapsed = sameSession ? (Date.now() - new Date(row.last_save_at!).getTime()) / 1000 : 30;
    const plausible = end - start <= elapsed + 5;

    let newSeconds = 0;
    let bitmap = row.covered;
    if (plausible) {
      ({ bitmap, newSeconds } = markCovered(row.covered, start, end));
    }
    const covered = Number(row.covered_seconds) + newSeconds;
    const reachesMinimum = !row.qualified && covered >= VIEWING_RULES.minimumSecondsPerTitle;
    // Once the minimum is reached, everything watched so far counts; after that, each new second does.
    const credit = row.qualified ? newSeconds : reachesMinimum ? covered : 0;

    await client.query(
      `UPDATE viewer_title_progress
       SET covered = $3, covered_seconds = $4, qualified = $5, last_session_id = $6, last_save_at = NOW()
       WHERE user_id = $1 AND video_id = $2`,
      [userId, videoId, bitmap, covered, row.qualified || reachesMinimum, sessionId]
    );
    if (credit > 0) {
      await client.query(
        `INSERT INTO qualified_watch_daily (user_id, video_id, day, seconds, source)
         VALUES ($1, $2, CURRENT_DATE, $3, 'tracked')
         ON CONFLICT (user_id, video_id, day, source) DO UPDATE SET seconds = qualified_watch_daily.seconds + EXCLUDED.seconds`,
        [userId, videoId, credit]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
