import { pool, query } from "./db.js";
import * as email from "./email.js";
import * as trolley from "./trolley.js";

const APP_URL = process.env.APP_URL ?? "https://reelmotionapp.com";

// Payout statuses that hold their statements (so they can't be paid twice).
const HOLDING = ["pending_review", "processing", "paid"];

const referenceId = (licensorId: number) => `reelmotion-licensor-${licensorId}`;
const money = (c: number) => `$${(c / 100).toFixed(2)}`;

interface LicensorPayee {
  id: number; company_name: string; contact_email: string; rights_holder_id: number | null;
  trolley_recipient_id: string | null; trolley_status: string | null; minimum_payout_cents: number | null;
}

async function loadLicensor(id: number): Promise<LicensorPayee | null> {
  const r = await query<LicensorPayee>(
    `SELECT l.id, l.company_name, l.contact_email, l.rights_holder_id, l.trolley_recipient_id, l.trolley_status,
       (SELECT c.minimum_payout_cents FROM licensing_contracts c WHERE c.licensor_id = l.id AND c.status = 'signed'
        ORDER BY c.signed_at DESC LIMIT 1) AS minimum_payout_cents
     FROM licensors l WHERE l.id = $1`,
    [id]
  );
  return r.rows[0] ?? null;
}

/** Creates the licensor's Trolley recipient if needed and returns it. */
export async function ensureRecipient(licensorId: number): Promise<{ recipientId: string; status: string }> {
  const l = await loadLicensor(licensorId);
  if (!l) throw new Error("Licensor not found");
  if (l.trolley_recipient_id) return { recipientId: l.trolley_recipient_id, status: l.trolley_status ?? "incomplete" };
  const rec = await trolley.createRecipient({ companyName: l.company_name, email: l.contact_email, referenceId: referenceId(l.id) });
  await query(
    "UPDATE licensors SET trolley_recipient_id = $2, trolley_status = $3, trolley_status_checked_at = NOW() WHERE id = $1",
    [l.id, rec.id, rec.status ?? "incomplete"]
  );
  return { recipientId: rec.id, status: rec.status ?? "incomplete" };
}

export async function refreshRecipient(licensorId: number): Promise<string | null> {
  const l = await loadLicensor(licensorId);
  if (!l?.trolley_recipient_id) return null;
  const rec = await trolley.getRecipient(l.trolley_recipient_id);
  await query("UPDATE licensors SET trolley_status = $2, trolley_status_checked_at = NOW() WHERE id = $1", [l.id, rec.status]);
  return rec.status;
}

export function payoutWidgetUrl(l: { id: number; contact_email: string }) {
  return trolley.widgetUrl({ email: l.contact_email, referenceId: referenceId(l.id) });
}

/** What each licensor is owed from finalized statements that aren't already in a payout. */
export async function payeeBalances() {
  const r = await query<{
    licensor_id: number; company_name: string; contact_email: string; trolley_status: string | null;
    trolley_recipient_id: string | null; minimum_payout_cents: number | null; balance_cents: string; statements: string; periods: string[] | null;
  }>(`
    SELECT l.id AS licensor_id, l.company_name, l.contact_email, l.trolley_status, l.trolley_recipient_id,
      (SELECT c.minimum_payout_cents FROM licensing_contracts c WHERE c.licensor_id = l.id AND c.status = 'signed'
       ORDER BY c.signed_at DESC LIMIT 1) AS minimum_payout_cents,
      COALESCE(SUM(ROUND(rs.net_amount * 100)), 0)::text AS balance_cents,
      COUNT(rs.id)::text AS statements,
      ARRAY_AGG(DISTINCT rs.period) FILTER (WHERE rs.id IS NOT NULL) AS periods
    FROM licensors l
    LEFT JOIN royalty_statements rs ON rs.rights_holder_id = l.rights_holder_id AND rs.status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM payouts p WHERE rs.id = ANY(p.statement_ids) AND p.status = ANY($1::text[]))
    WHERE l.rights_holder_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM licensing_contracts c WHERE c.licensor_id = l.id AND c.status = 'signed')
    GROUP BY l.id
    ORDER BY l.company_name`,
    [HOLDING]
  );
  return r.rows.map((p) => {
    const balance = Number(p.balance_cents);
    const minimum = p.minimum_payout_cents ?? 2500;
    const blocker = balance <= 0 ? "Nothing owed"
      : balance < minimum ? `Below ${money(minimum)} minimum (carries forward)`
      : !p.trolley_recipient_id ? "Hasn't started payout setup"
      : p.trolley_status !== "active" ? `Payout setup ${p.trolley_status ?? "incomplete"}`
      : null;
    return {
      licensor_id: p.licensor_id, company_name: p.company_name, contact_email: p.contact_email,
      trolley_status: p.trolley_status, balance_cents: balance, minimum_payout_cents: minimum,
      statements: Number(p.statements), periods: (p.periods ?? []).sort(), ready: blocker === null, blocker,
    };
  });
}

/** Drafts a batch for the chosen licensors; anyone not ready is skipped with the reason. */
export async function createPayoutBatch(licensorIds: number[], actor: string) {
  const balances = (await payeeBalances()).filter((b) => licensorIds.includes(b.licensor_id));
  const skipped = balances.filter((b) => !b.ready).map((b) => `${b.company_name}: ${b.blocker}`);
  const ready = balances.filter((b) => b.ready);
  if (!ready.length) return { batchId: null, skipped };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batch = await client.query<{ id: number }>("INSERT INTO payout_batches (created_by) VALUES ($1) RETURNING id", [actor]);
    let total = 0;
    for (const b of ready) {
      // Lock in exactly which statements this payout covers.
      const st = await client.query<{ id: number; cents: string; period: string }>(
        `SELECT rs.id, ROUND(rs.net_amount * 100)::text AS cents, rs.period
         FROM royalty_statements rs JOIN licensors l ON l.rights_holder_id = rs.rights_holder_id
         WHERE l.id = $1 AND rs.status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM payouts p WHERE rs.id = ANY(p.statement_ids) AND p.status = ANY($2::text[]))
         FOR UPDATE OF rs`,
        [b.licensor_id, HOLDING]
      );
      const cents = st.rows.reduce((s, r) => s + Number(r.cents), 0);
      if (cents <= 0) continue;
      await client.query(
        "INSERT INTO payouts (batch_id, licensor_id, amount_cents, statement_ids, periods) VALUES ($1, $2, $3, $4, $5)",
        [batch.rows[0].id, b.licensor_id, cents, st.rows.map((r) => r.id), [...new Set(st.rows.map((r) => r.period))].sort()]
      );
      total += cents;
    }
    await client.query("UPDATE payout_batches SET total_cents = $2 WHERE id = $1", [batch.rows[0].id, total]);
    await client.query("COMMIT");
    return { batchId: batch.rows[0].id, skipped };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function cancelPayoutBatch(batchId: number) {
  const r = await query("DELETE FROM payout_batches WHERE id = $1 AND status = 'pending_review' AND trolley_batch_id IS NULL RETURNING id", [batchId]);
  return r.rows.length > 0;
}

/** Sends an approved batch to Trolley. Safe to retry: an existing Trolley batch is reused, not recreated. */
export async function sendPayoutBatch(batchId: number, actor: string) {
  const batch = (await query<{ status: string; trolley_batch_id: string | null }>(
    "SELECT status, trolley_batch_id FROM payout_batches WHERE id = $1", [batchId])).rows[0];
  if (!batch) throw new Error("Batch not found");
  if (!["pending_review", "error"].includes(batch.status)) throw new Error(`This batch is already ${batch.status}.`);

  const lines = await query<{ id: number; licensor_id: number; amount_cents: number; periods: string[]; trolley_recipient_id: string | null; trolley_status: string | null; company_name: string; contact_email: string }>(
    `SELECT p.id, p.licensor_id, p.amount_cents, p.periods, l.trolley_recipient_id, l.trolley_status, l.company_name, l.contact_email
     FROM payouts p JOIN licensors l ON l.id = p.licensor_id WHERE p.batch_id = $1 AND p.status = 'pending_review'`,
    [batchId]
  );
  const notReady = lines.rows.filter((l) => !l.trolley_recipient_id || l.trolley_status !== "active");
  if (notReady.length) throw new Error(`Payout setup isn't active for: ${notReady.map((l) => l.company_name).join(", ")}`);
  if (!lines.rows.length) throw new Error("This batch has no payments to send.");

  try {
    let trolleyBatchId = batch.trolley_batch_id;
    if (!trolleyBatchId) {
      const periods = [...new Set(lines.rows.flatMap((l) => l.periods))].sort();
      const created = await trolley.createBatch({
        description: `ReelMotion royalties ${periods.join(", ")} (batch #${batchId})`,
        payments: lines.rows.map((l) => ({
          recipientId: l.trolley_recipient_id!,
          amountCents: l.amount_cents,
          memo: `ReelMotion royalties ${l.periods.join(", ")}`.slice(0, 30),
          externalId: `reelmotion-payout-${l.id}`,
        })),
      });
      trolleyBatchId = created.id;
      await query("UPDATE payout_batches SET trolley_batch_id = $2 WHERE id = $1", [batchId, trolleyBatchId]);
    }
    await trolley.quoteAndProcess(trolleyBatchId);
    await query(
      "UPDATE payout_batches SET status = 'processing', sent_at = NOW(), sent_by = $2, error = NULL WHERE id = $1",
      [batchId, actor]
    );
    await query("UPDATE payouts SET status = 'processing', updated_at = NOW() WHERE batch_id = $1 AND status = 'pending_review'", [batchId]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await query("UPDATE payout_batches SET status = 'error', error = $2 WHERE id = $1", [batchId, message]);
    throw err;
  }

  for (const l of lines.rows) {
    email.send(l.contact_email, `ReelMotion payment of ${money(l.amount_cents)} is on its way`, email.layout(`
      <div class="card">
        <h1>Your royalty payment is on its way</h1>
        <p>ReelMotion has sent ${money(l.amount_cents)} for ${l.periods.join(", ")} to your payout account through Trolley.
        Arrival time depends on your payout method.</p>
        <a class="btn" href="${APP_URL}/portal">View statements</a>
      </div>`)).catch(() => {});
  }
  email.notifyAdmin(`Payout batch #${batchId} sent`, "PAYOUTS SENT", "A payout batch was sent through Trolley", [
    ["Payments", lines.rows.length],
    ["Total", money(lines.rows.reduce((s, l) => s + l.amount_cents, 0))],
    ["Sent by", actor],
  ]).catch(() => {});
}

const PAID = ["processed", "completed", "complete", "paid"];
const FAILED = ["failed", "returned", "cancelled", "canceled"];

/** Pulls payment statuses from Trolley; processed payments mark their statements paid. */
export async function syncPayoutBatch(batchId: number) {
  const batch = (await query<{ trolley_batch_id: string | null }>("SELECT trolley_batch_id FROM payout_batches WHERE id = $1", [batchId])).rows[0];
  if (!batch?.trolley_batch_id) return;
  const payments = await trolley.listBatchPayments(batch.trolley_batch_id);
  for (const tp of payments) {
    const id = Number((tp.externalId ?? "").replace("reelmotion-payout-", ""));
    if (!id) continue;
    const status = (tp.status ?? "").toLowerCase();
    if (PAID.includes(status)) {
      const p = await query<{ statement_ids: number[] }>(
        `UPDATE payouts SET status = 'paid', trolley_payment_id = $2, trolley_status = $3, paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
         WHERE id = $1 AND batch_id = $4 AND status <> 'paid' RETURNING statement_ids`,
        [id, tp.id, status, batchId]
      );
      if (p.rows[0]) {
        await query(
          `UPDATE royalty_statements SET status = 'paid', paid_at = NOW(), notes = COALESCE(notes || ' · ', '') || $2, updated_at = NOW()
           WHERE id = ANY($1::int[]) AND status = 'pending'`,
          [p.rows[0].statement_ids, `Paid via Trolley payout #${id}`]
        );
      }
    } else if (FAILED.includes(status)) {
      const reason = Array.isArray(tp.returnedReason) ? tp.returnedReason.join(", ") : tp.returnedReason ?? tp.failureReason ?? status;
      // A failed payout releases its statements so they can go in a later batch.
      await query(
        `UPDATE payouts SET status = 'failed', trolley_payment_id = $2, trolley_status = $3, failure_reason = $4, updated_at = NOW()
         WHERE id = $1 AND batch_id = $5 AND status = 'processing'`,
        [id, tp.id, status, reason, batchId]
      );
    } else {
      await query("UPDATE payouts SET trolley_payment_id = $2, trolley_status = $3, updated_at = NOW() WHERE id = $1 AND batch_id = $4",
        [id, tp.id, status, batchId]);
    }
  }
  const open = await query("SELECT 1 FROM payouts WHERE batch_id = $1 AND status = 'processing' LIMIT 1", [batchId]);
  await query(
    `UPDATE payout_batches SET last_synced_at = NOW(),
       status = CASE WHEN $2 THEN status ELSE 'complete' END,
       completed_at = CASE WHEN $2 THEN completed_at ELSE COALESCE(completed_at, NOW()) END
     WHERE id = $1`,
    [batchId, open.rows.length > 0]
  );
}

export async function syncOpenPayoutBatches() {
  if (!trolley.trolleyConfigured()) return;
  const open = await query<{ id: number }>("SELECT id FROM payout_batches WHERE status = 'processing'");
  for (const b of open.rows) {
    await syncPayoutBatch(b.id).catch((err) => console.error(`[payouts] sync batch ${b.id} failed:`, err));
  }
}

export async function listPayoutBatches() {
  const batches = await query(
    `SELECT b.*, COALESCE(json_agg(json_build_object(
        'id', p.id, 'licensor_id', p.licensor_id, 'company_name', l.company_name, 'amount_cents', p.amount_cents,
        'periods', p.periods, 'status', p.status, 'trolley_status', p.trolley_status, 'failure_reason', p.failure_reason,
        'paid_at', p.paid_at) ORDER BY l.company_name) FILTER (WHERE p.id IS NOT NULL), '[]') AS payouts
     FROM payout_batches b LEFT JOIN payouts p ON p.batch_id = b.id LEFT JOIN licensors l ON l.id = p.licensor_id
     GROUP BY b.id ORDER BY b.created_at DESC LIMIT 50`
  );
  return batches.rows;
}
