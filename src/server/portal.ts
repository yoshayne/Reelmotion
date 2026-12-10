import crypto from "crypto";
import type { Context, Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { query } from "./db.js";
import { redis } from "./redis.js";
import * as email from "./email.js";
import { hashToken } from "./contracts.js";
import type { PeriodCalculation } from "./royalties.js";
import { latestTaxForms, saveTaxForm } from "./taxforms.js";
import { bankEncryptionConfigured } from "./bankcrypto.js";
import { type BankInput, currentBankAccounts, saveBankAccount, validateBankInput } from "./bankaccounts.js";

const APP_URL = process.env.APP_URL ?? "https://reelmotionapp.com";
const COOKIE = "rm_portal";
const LOGIN_MINUTES = 30;
const SESSION_DAYS = 30;

const newToken = () => crypto.randomBytes(32).toString("base64url");
const normalizeEmail = (e: string) => e.trim().toLowerCase();

// Five sign-in emails per address and twenty per IP per hour; fails open if Redis is down.
async function allowLoginRequest(emailAddr: string, ip: string | null): Promise<boolean> {
  try {
    for (const [key, limit] of [[`portal_login:e:${emailAddr}`, 5], [`portal_login:ip:${ip ?? "?"}`, 20]] as const) {
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, 3600);
      if (n > limit) return false;
    }
  } catch { /* allow */ }
  return true;
}

/** The licensor email behind the current portal session, or null. */
async function portalEmail(c: Context): Promise<string | null> {
  const token = getCookie(c, COOKIE);
  if (!token) return null;
  const r = await query<{ email: string }>(
    "UPDATE portal_sessions SET last_seen_at = NOW() WHERE token_hash = $1 AND expires_at > NOW() RETURNING email",
    [hashToken(token)]
  );
  return r.rows[0]?.email ?? null;
}

interface LicensorRow { id: number; company_name: string; contact_name: string | null; rights_holder_id: number | null }

async function licensorsFor(emailAddr: string) {
  const r = await query<LicensorRow>(
    `SELECT DISTINCT l.id, l.company_name, l.contact_name, l.rights_holder_id
     FROM licensors l JOIN licensing_contracts c ON c.licensor_id = l.id
     WHERE LOWER(l.contact_email) = $1 AND c.status = 'signed'
     ORDER BY l.company_name`,
    [emailAddr]
  );
  return r.rows;
}

export function registerPortalRoutes(app: Hono, clientIp: (c: Context) => string | null) {
  // Always answers the same way, so the page never reveals whether an email has a contract.
  app.post("/api/portal/login", async (c) => {
    const body = await c.req.json<{ email?: string }>().catch(() => ({} as { email?: string }));
    const addr = normalizeEmail(body.email ?? "");
    const reply = c.json({ sent: true, message: "If that email has a signed ReelMotion agreement, a sign-in link is on its way." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return reply;
    if (!(await allowLoginRequest(addr, clientIp(c)))) return reply;
    if (!(await licensorsFor(addr)).length) return reply;

    const token = newToken();
    await query(
      "INSERT INTO portal_login_tokens (token_hash, email, expires_at) VALUES ($1, $2, NOW() + ($3 || ' minutes')::interval)",
      [hashToken(token), addr, String(LOGIN_MINUTES)]
    );
    const link = `${APP_URL}/portal/login/${token}`;
    await email.send(addr, "Your ReelMotion licensor portal sign-in link", email.layout(`
      <div class="card">
        <h1>Sign in to your licensor portal</h1>
        <p>See your agreement, your titles on ReelMotion and your monthly statements. This link works once and expires in ${LOGIN_MINUTES} minutes.</p>
        <a class="btn" href="${link}">Sign in</a>
        <p class="small">If you didn't ask for this, you can ignore this email.</p>
      </div>`));
    return reply;
  });

  app.post("/api/portal/session", async (c) => {
    const body = await c.req.json<{ token?: string }>().catch(() => ({} as { token?: string }));
    if (!body.token) return c.json({ error: "This sign-in link isn't valid." }, 400);
    const used = await query<{ email: string }>(
      `UPDATE portal_login_tokens SET used_at = NOW()
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW() RETURNING email`,
      [hashToken(body.token)]
    );
    if (!used.rows.length) return c.json({ error: "This sign-in link has expired or was already used. Request a new one." }, 410);
    const session = newToken();
    await query(
      "INSERT INTO portal_sessions (token_hash, email, expires_at) VALUES ($1, $2, NOW() + ($3 || ' days')::interval)",
      [hashToken(session), used.rows[0].email, String(SESSION_DAYS)]
    );
    setCookie(c, COOKIE, session, {
      httpOnly: true, secure: APP_URL.startsWith("https"), sameSite: "Lax", path: "/", maxAge: SESSION_DAYS * 86_400,
    });
    return c.json({ signedIn: true });
  });

  app.post("/api/portal/logout", async (c) => {
    const token = getCookie(c, COOKIE);
    if (token) await query("DELETE FROM portal_sessions WHERE token_hash = $1", [hashToken(token)]);
    deleteCookie(c, COOKIE, { path: "/" });
    return c.json({ signedOut: true });
  });

  app.get("/api/portal/me", async (c) => {
    const addr = await portalEmail(c);
    if (!addr) return c.json({ error: "Not signed in" }, 401);
    const licensors = await licensorsFor(addr);
    if (!licensors.length) return c.json({ error: "No signed agreement for this email." }, 403);
    const ids = licensors.map((l) => l.id);
    const holderIds = licensors.map((l) => l.rights_holder_id).filter((x): x is number => x !== null);

    const [contracts, catalog] = await Promise.all([
      query(
        `SELECT c.id, c.licensor_id, c.revenue_share_percent, TO_CHAR(c.effective_date, 'YYYY-MM-DD') AS effective_date,
           c.term_years, c.territory, c.exclusivity, c.signed_at, c.signer_name, c.signer_title, c.signed_hash
         FROM licensing_contracts c WHERE c.licensor_id = ANY($1::int[]) AND c.status = 'signed' ORDER BY c.signed_at DESC`,
        [ids]
      ),
      query(
        `SELECT ct.id, ct.contract_id, v.title, s.title AS series_title, v.season_number, v.episode_number,
           ct.added_at, ct.removed_at
         FROM contract_titles ct
         JOIN licensing_contracts c ON c.id = ct.contract_id
         JOIN videos v ON v.id = ct.video_id LEFT JOIN series s ON s.id = v.series_id
         WHERE c.licensor_id = ANY($1::int[])
         ORDER BY ct.removed_at IS NOT NULL, s.title NULLS LAST, v.season_number NULLS LAST, v.episode_number NULLS LAST, v.title`,
        [ids]
      ),
    ]);
    const payouts = await query(
      `SELECT p.id, p.licensor_id, p.amount_cents, p.periods, p.status, p.paid_at, p.reference
       FROM payouts p
       WHERE p.licensor_id = ANY($1::int[]) AND p.status = 'paid'
       ORDER BY p.paid_at DESC`,
      [ids]
    );
    return c.json({
      email: addr,
      licensors: licensors.map((l) => ({ id: l.id, company_name: l.company_name, contact_name: l.contact_name })),
      contracts: contracts.rows,
      catalog: catalog.rows,
      statements: await statementsFor(holderIds),
      bankDetailsEnabled: bankEncryptionConfigured(),
      bankAccounts: Object.fromEntries([...(await currentBankAccounts(ids)).entries()].map(([lid, a]) => [lid, {
        holder_name: a.holder_name, bank_name: a.bank_name, account_type: a.account_type, account_last4: a.account_last4,
        status: a.status, submitted_at: a.submitted_at,
      }])),
      taxForms: Object.fromEntries([...(await latestTaxForms(ids)).entries()].map(([lid, f]) => [lid, {
        form_type: f.form_type, file_name: f.file_name, status: f.status, review_note: f.review_note, uploaded_at: f.uploaded_at,
      }])),
      payouts: payouts.rows,
    });
  });

  // Bank details for manual payouts. Numbers are encrypted before saving and never shown back in full.
  app.post("/api/portal/bank-account", async (c) => {
    const addr = await portalEmail(c);
    if (!addr) return c.json({ error: "Not signed in" }, 401);
    if (!bankEncryptionConfigured()) return c.json({ error: "Bank details can't be saved right now. Please try again later or contact ReelMotion." }, 503);
    try {
      const n = await redis.incr(`portal_bank:${addr}`);
      if (n === 1) await redis.expire(`portal_bank:${addr}`, 3600);
      if (n > 10) return c.json({ error: "Too many attempts. Try again in an hour." }, 429);
    } catch { /* allow if Redis is down */ }
    const b = await c.req.json<BankInput & { licensor_id?: number }>().catch(() => ({} as BankInput & { licensor_id?: number }));
    const licensor = (await licensorsFor(addr)).find((l) => l.id === Number(b.licensor_id));
    if (!licensor) return c.json({ error: "Not found" }, 404);
    const invalid = validateBankInput(b);
    if (invalid) return c.json({ error: invalid }, 400);

    await saveBankAccount(licensor.id, b, addr, clientIp(c));
    const last4 = (b.account_number ?? "").replace(/[\s-]/g, "").slice(-4);
    const contact = (await query<{ contact_email: string }>("SELECT contact_email FROM licensors WHERE id = $1", [licensor.id])).rows[0]?.contact_email;
    // Alert the address on the contract, so an unexpected change gets noticed.
    if (contact) {
      email.send(contact, "Your ReelMotion payout bank details were changed", email.layout(`
        <div class="card">
          <h1>Payout bank details updated</h1>
          <p>The bank account for ${licensor.company_name.replace(/[<>&"]/g, "")}'s ReelMotion payments was set to an account ending in ${last4}
          on ${new Date().toUTCString()}.</p>
          <p>If you didn't make this change, contact ReelMotion right away. Payments to new bank details are held until ReelMotion verifies them.</p>
        </div>`)).catch(() => {});
    }
    email.notifyAdmin(`Bank details changed: ${licensor.company_name}`, "BANK DETAILS", "A licensor changed their payout bank account", [
      ["Company", licensor.company_name],
      ["Account ending", last4],
      ["Changed by", addr],
      ["Next step", "Confirm with the licensor by phone, then mark verified in Acquisitions"],
    ], "warning").catch(() => {});
    return c.json({ saved: true });
  });

  // W-9 / W-8 upload. Stored privately; only admins can open it, and each view is logged.
  app.post("/api/portal/tax-form", async (c) => {
    const addr = await portalEmail(c);
    if (!addr) return c.json({ error: "Not signed in" }, 401);
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) return c.json({ error: "Choose a file to upload." }, 400);
    const licensorId = Number(form?.get("licensor_id"));
    const licensor = (await licensorsFor(addr)).find((l) => l.id === licensorId);
    if (!licensor) return c.json({ error: "Not found" }, 404);
    const saved = await saveTaxForm({ licensorId, formType: String(form?.get("form_type") ?? ""), file, uploadedBy: addr });
    if ("error" in saved) return c.json({ error: saved.error }, 400);
    email.notifyAdmin(`Tax form uploaded: ${licensor.company_name}`, "TAX FORM", "A licensor uploaded a tax form", [
      ["Company", licensor.company_name],
      ["Form", String(form?.get("form_type"))],
      ["Uploaded by", addr],
    ]).catch(() => {});
    return c.json({ uploaded: true });
  });

  app.get("/api/portal/contracts/:id", async (c) => {
    const addr = await portalEmail(c);
    if (!addr) return c.json({ error: "Not signed in" }, 401);
    const r = await query<{ signed_html: string; signed_hash: string; signed_at: string }>(
      `SELECT c.signed_html, c.signed_hash, c.signed_at FROM licensing_contracts c JOIN licensors l ON l.id = c.licensor_id
       WHERE c.id = $1 AND c.status = 'signed' AND LOWER(l.contact_email) = $2`,
      [Number(c.req.param("id")), addr]
    );
    if (!r.rows[0]) return c.json({ error: "Not found" }, 404);
    return c.json(r.rows[0]);
  });
}

/**
 * Monthly statements from finalized periods, showing only this licensor's titles.
 * Platform-wide figures (gross, tax, fees, refunds, net, total pool time) are included because the
 * agreement requires them on statements; other licensors' titles and payouts are never included.
 */
async function statementsFor(rightsHolderIds: number[]) {
  if (!rightsHolderIds.length) return [];
  const periods = await query<{ period: string; snapshot: PeriodCalculation; finalized_at: string }>(
    "SELECT period, snapshot, finalized_at FROM revenue_periods WHERE status = 'finalized' AND snapshot IS NOT NULL ORDER BY period DESC"
  );
  const payments = await query<{ period: string; video_id: number; status: string; paid_at: string | null }>(
    "SELECT period, video_id, status, paid_at FROM royalty_statements WHERE rights_holder_id = ANY($1::int[])",
    [rightsHolderIds]
  );
  const mine = new Set(rightsHolderIds);
  const out = [];
  for (const p of periods.rows) {
    const s = p.snapshot;
    const lines = [];
    for (const t of s.titles) {
      for (const r of t.rights) {
        if (!mine.has(r.rights_holder_id)) continue;
        const pay = payments.rows.find((x) => x.period === p.period && x.video_id === t.id);
        lines.push({
          video_id: t.id,
          title: `${t.series_title ? `${t.series_title} · ` : ""}${t.episode_number != null ? `S${t.season_number ?? 1}E${t.episode_number} · ` : ""}${t.title}`,
          qualified_seconds: t.qualified_seconds,
          share: t.share,
          title_revenue_cents: t.attributed_cents,
          percent: r.royalty_percent,
          payout_cents: r.payout_cents,
          status: pay?.status ?? "pending",
          paid_at: pay?.paid_at ?? null,
        });
      }
    }
    if (!lines.length) continue;
    out.push({
      period: p.period,
      finalized_at: p.finalized_at,
      waterfall: s.waterfall,
      total_eligible_seconds: s.totalEligibleSeconds,
      lines,
      total_cents: lines.reduce((sum, l) => sum + l.payout_cents, 0),
      paid: lines.every((l) => l.status === "paid"),
    });
  }
  return out;
}
