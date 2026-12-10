import type Stripe from "stripe";
import { stripe } from "./stripe.js";
import { query } from "./db.js";

// Actual tax on an invoice (API 2025-03-31.basil uses total_taxes; older shape kept as fallback).
export function invoiceTaxCents(inv: Stripe.Invoice): number {
  const totals = (inv as unknown as { total_taxes?: { amount: number }[] | null }).total_taxes;
  if (Array.isArray(totals)) return totals.reduce((s, t) => s + (t.amount ?? 0), 0);
  return (inv as unknown as { tax?: number | null }).tax ?? 0;
}

async function chargeIdForInvoice(invoiceId: string): Promise<string | null> {
  const payments = await stripe.invoicePayments.list({
    invoice: invoiceId,
    limit: 10,
    expand: ["data.payment.payment_intent"],
  });
  for (const p of payments.data) {
    if (p.status !== "paid") continue;
    const pay = p.payment;
    if (pay.charge) return typeof pay.charge === "string" ? pay.charge : pay.charge.id;
    const pi = pay.payment_intent;
    if (pi && typeof pi !== "string" && pi.latest_charge) {
      return typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge.id;
    }
  }
  return null;
}

export async function upsertRefund(refund: Stripe.Refund) {
  const chargeId = typeof refund.charge === "string" ? refund.charge : refund.charge?.id;
  if (!chargeId) return;
  const payment = await query<{ stripe_invoice_id: string }>(
    "SELECT stripe_invoice_id FROM payments WHERE stripe_charge_id = $1 LIMIT 1",
    [chargeId]
  );
  if (!payment.rows[0]) return; // not a ReelMotion payment
  await query(
    `INSERT INTO refunds (stripe_refund_id, stripe_charge_id, stripe_invoice_id, amount_cents, status, refunded_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (stripe_refund_id) DO UPDATE SET amount_cents = EXCLUDED.amount_cents, status = EXCLUDED.status`,
    [refund.id, chargeId, payment.rows[0].stripe_invoice_id, refund.amount, refund.status ?? "succeeded",
      new Date(refund.created * 1000).toISOString()]
  );
}

export async function syncRefundsForCharge(chargeId: string) {
  for await (const refund of stripe.refunds.list({ charge: chargeId, limit: 100 })) {
    await upsertRefund(refund);
  }
}

// Fills in tax, the charge, and Stripe's actual fee for payments that don't have them yet.
export async function enrichPayments(limit = 100) {
  const pending = await query<{ stripe_invoice_id: string; tax_cents: number | null; stripe_charge_id: string | null }>(
    `SELECT stripe_invoice_id, tax_cents, stripe_charge_id FROM payments
     WHERE (fee_cents IS NULL OR tax_cents IS NULL)
       AND (fee_checked_at IS NULL OR fee_checked_at < NOW() - INTERVAL '1 hour')
     ORDER BY paid_at DESC LIMIT $1`,
    [limit]
  );
  let enriched = 0;
  const errors: string[] = [];
  for (const p of pending.rows) {
    try {
      let tax = p.tax_cents;
      if (tax === null) tax = invoiceTaxCents(await stripe.invoices.retrieve(p.stripe_invoice_id));
      const chargeId = p.stripe_charge_id ?? (await chargeIdForInvoice(p.stripe_invoice_id));
      let fee: number | null = null;
      if (chargeId) {
        const charge = await stripe.charges.retrieve(chargeId, { expand: ["balance_transaction"] });
        const bt = charge.balance_transaction;
        if (bt && typeof bt !== "string") fee = bt.fee;
      }
      await query(
        `UPDATE payments SET tax_cents = $2, stripe_charge_id = $3, fee_cents = $4, fee_checked_at = NOW()
         WHERE stripe_invoice_id = $1`,
        [p.stripe_invoice_id, tax, chargeId, fee]
      );
      if (chargeId) await syncRefundsForCharge(chargeId);
      if (fee !== null) enriched++;
    } catch (err) {
      errors.push(`${p.stripe_invoice_id}: ${err instanceof Error ? err.message : String(err)}`);
      await query("UPDATE payments SET fee_checked_at = NOW() WHERE stripe_invoice_id = $1", [p.stripe_invoice_id]).catch(() => {});
    }
  }
  return { checked: pending.rows.length, enriched, errors };
}

// Picks up refunds issued in the last year on ReelMotion charges.
export async function syncRecentRefunds() {
  const since = Math.floor(Date.now() / 1000) - 366 * 86_400;
  let count = 0;
  for await (const refund of stripe.refunds.list({ created: { gte: since }, limit: 100 })) {
    await upsertRefund(refund);
    count++;
  }
  return count;
}
