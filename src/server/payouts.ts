import { pool, query } from "./db.js";
import * as email from "./email.js";
import { latestTaxForms } from "./taxforms.js";
import { currentBankAccounts } from "./bankaccounts.js";

// Payouts are sent manually from ReelMotion's Relay account and recorded here.
const APP_URL = process.env.APP_URL ?? "https://reelmotionapp.com";

// Payout statuses that hold their statements (so they can't be paid twice).
const HOLDING = ["pending_review", "paid"];

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

/** What each licensor is owed from finalized statements that aren't already in a payout. */
export async function payeeBalances() {
  const r = await query<{
    licensor_id: number; company_name: string; contact_email: string; payment_method: string | null;
    minimum_payout_cents: number | null; balance_cents: string; statements: string; periods: string[] | null;
  }>(`
    SELECT l.id AS licensor_id, l.company_name, l.contact_email,
      (SELECT c.payment_method FROM licensing_contracts c WHERE c.licensor_id = l.id AND c.status = 'signed'
       ORDER BY c.signed_at DESC LIMIT 1) AS payment_method,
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
  const ids = r.rows.map((p) => p.licensor_id);
  const [forms, banks] = await Promise.all([latestTaxForms(ids), currentBankAccounts(ids)]);
  return r.rows.map((p) => {
    const balance = Number(p.balance_cents);
    const minimum = p.minimum_payout_cents ?? 2500;
    const form = forms.get(p.licensor_id);
    const bank = banks.get(p.licensor_id);
    // The agreement requires a W-9 (or W-8) before the first payment; new bank details need verifying.
    const blocker = balance <= 0 ? "Nothing owed"
      : balance < minimum ? `Below ${money(minimum)} minimum (carries forward)`
      : !form ? "No W-9 on file"
      : form.status === "rejected" ? `${form.form_type} rejected, waiting for a new one`
      : !bank ? "No bank details on file"
      : bank.status !== "verified" ? `Bank details (••••${bank.account_last4}) not verified yet`
      : null;
    return {
      licensor_id: p.licensor_id, company_name: p.company_name, contact_email: p.contact_email,
      payment_method: p.payment_method ?? "ACH", balance_cents: balance, minimum_payout_cents: minimum,
      statements: Number(p.statements), periods: (p.periods ?? []).sort(), ready: blocker === null, blocker,
      tax_form: form ? { id: form.id, form_type: form.form_type, status: form.status } : null,
      bank: bank ? { id: bank.id, bank_name: bank.bank_name, account_type: bank.account_type, account_last4: bank.account_last4, status: bank.status } : null,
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

/** A batch can be canceled until any payout in it has been recorded as paid. */
export async function cancelPayoutBatch(batchId: number) {
  const r = await query(
    `DELETE FROM payout_batches WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.batch_id = $1 AND p.status = 'paid') RETURNING id`,
    [batchId]
  );
  return r.rows.length > 0;
}

async function closeBatchIfDone(batchId: number) {
  await query(
    `UPDATE payout_batches SET status = 'complete', completed_at = COALESCE(completed_at, NOW())
     WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM payouts WHERE batch_id = $1 AND status = 'pending_review')`,
    [batchId]
  );
}

/** Records a transfer sent from Relay: the payout and its statements become paid, and the licensor is emailed. */
export async function markPayoutPaid(payoutId: number, opts: { reference: string; paidOn: string; actor: string }) {
  const p = await query<{ batch_id: number; statement_ids: number[]; amount_cents: number; periods: string[]; licensor_id: number }>(
    `UPDATE payouts SET status = 'paid', reference = $2, paid_at = $3::date, paid_by = $4, updated_at = NOW()
     WHERE id = $1 AND status = 'pending_review'
     RETURNING batch_id, statement_ids, amount_cents, periods, licensor_id`,
    [payoutId, opts.reference, opts.paidOn, opts.actor]
  );
  const row = p.rows[0];
  if (!row) throw new Error("That payout isn't waiting to be paid.");
  await query(
    `UPDATE royalty_statements SET status = 'paid', paid_at = $2::date, notes = COALESCE(notes || ' · ', '') || $3, updated_at = NOW()
     WHERE id = ANY($1::int[]) AND status = 'pending'`,
    [row.statement_ids, opts.paidOn, `Paid via Relay (ref ${opts.reference}, payout #${payoutId})`]
  );
  await query(
    "UPDATE payout_batches SET status = 'processing', sent_at = COALESCE(sent_at, NOW()), sent_by = COALESCE(sent_by, $2) WHERE id = $1 AND status = 'pending_review'",
    [row.batch_id, opts.actor]
  );
  await closeBatchIfDone(row.batch_id);

  const l = (await query<{ contact_email: string }>("SELECT contact_email FROM licensors WHERE id = $1", [row.licensor_id])).rows[0];
  if (l) {
    email.send(l.contact_email, `ReelMotion payment of ${money(row.amount_cents)} sent`, email.layout(`
      <div class="card">
        <h1>Your royalty payment was sent</h1>
        <p>ReelMotion sent ${money(row.amount_cents)} for ${row.periods.join(", ")} by bank transfer on ${opts.paidOn}.
        Transfer reference: ${opts.reference.replace(/[<>&"]/g, "")}. Bank transfers usually arrive within 1–3 business days.</p>
        <a class="btn" href="${APP_URL}/portal">View statements</a>
      </div>`)).catch(() => {});
  }
}

/** Records a transfer that bounced or was never sent; its statements are released for a later batch. */
export async function markPayoutFailed(payoutId: number, opts: { reason: string; actor: string }) {
  const p = await query<{ batch_id: number }>(
    `UPDATE payouts SET status = 'failed', failure_reason = $2, paid_by = $3, updated_at = NOW()
     WHERE id = $1 AND status IN ('pending_review', 'paid') RETURNING batch_id`,
    [payoutId, opts.reason, opts.actor]
  );
  if (!p.rows[0]) throw new Error("That payout can't be marked failed.");
  // A payout recorded as paid by mistake also releases its statements.
  await query(
    `UPDATE royalty_statements SET status = 'pending', paid_at = NULL, updated_at = NOW()
     WHERE id = ANY((SELECT statement_ids FROM payouts WHERE id = $1)::int[]) AND status = 'paid'`,
    [payoutId]
  );
  await closeBatchIfDone(p.rows[0].batch_id);
}

export async function listPayoutBatches() {
  const batches = await query(
    `SELECT b.id, b.status, b.total_cents, b.created_by, b.created_at, b.completed_at,
       COALESCE(json_agg(json_build_object(
        'id', p.id, 'licensor_id', p.licensor_id, 'company_name', l.company_name, 'contact_email', l.contact_email,
        'amount_cents', p.amount_cents, 'periods', p.periods, 'status', p.status, 'reference', p.reference,
        'failure_reason', p.failure_reason, 'paid_at', p.paid_at, 'paid_by', p.paid_by,
        'bank_account_id', ba.id, 'bank_label', CASE WHEN ba.id IS NULL THEN NULL ELSE ba.bank_name || ' ••••' || ba.account_last4 END,
        'bank_verified', ba.status = 'verified') ORDER BY l.company_name)
        FILTER (WHERE p.id IS NOT NULL), '[]') AS payouts
     FROM payout_batches b LEFT JOIN payouts p ON p.batch_id = b.id LEFT JOIN licensors l ON l.id = p.licensor_id
     LEFT JOIN bank_accounts ba ON ba.licensor_id = p.licensor_id AND ba.superseded_at IS NULL
     GROUP BY b.id ORDER BY b.created_at DESC LIMIT 50`
  );
  return batches.rows;
}
