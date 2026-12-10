import { pool, query } from "./db.js";
import { decrypt, encrypt, validAccountNumber, validRoutingNumber } from "./bankcrypto.js";

export const ACCOUNT_TYPES = ["checking", "savings"] as const;

export interface BankAccountSummary {
  id: number; licensor_id: number; holder_name: string; bank_name: string; account_type: string;
  account_last4: string; status: "pending_verification" | "verified"; submitted_by: string; submitted_at: string;
  verified_by: string | null; verified_at: string | null;
}

export interface BankInput {
  holder_name?: string; bank_name?: string; account_type?: string;
  routing_number?: string; account_number?: string; account_number_confirm?: string;
}

const digits = (s: string | undefined) => (s ?? "").replace(/[\s-]/g, "");

export function validateBankInput(b: BankInput): string | null {
  const holder = (b.holder_name ?? "").trim();
  const bank = (b.bank_name ?? "").trim();
  if (!holder || holder.length > 120) return "Enter the account holder's name as it appears at the bank.";
  if (!bank || bank.length > 120) return "Enter the bank's name.";
  if (!(ACCOUNT_TYPES as readonly string[]).includes(b.account_type ?? "")) return "Choose checking or savings.";
  if (!validRoutingNumber(digits(b.routing_number))) return "That routing number isn't valid. It's the 9-digit number on the bottom left of a check.";
  if (!validAccountNumber(digits(b.account_number))) return "Enter an account number of 4–17 digits.";
  if (digits(b.account_number) !== digits(b.account_number_confirm)) return "The account numbers don't match.";
  return null;
}

/** Saves new details (encrypted) and retires the previous account. New details start unverified. */
export async function saveBankAccount(licensorId: number, b: BankInput, submittedBy: string, ip: string | null) {
  const account = digits(b.account_number);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE bank_accounts SET superseded_at = NOW() WHERE licensor_id = $1 AND superseded_at IS NULL",
      [licensorId]
    );
    const r = await client.query<{ id: number }>(
      `INSERT INTO bank_accounts (licensor_id, holder_name, bank_name, account_type, routing_enc, account_enc, account_last4,
         submitted_by, submitted_ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [licensorId, b.holder_name!.trim(), b.bank_name!.trim(), b.account_type, encrypt(digits(b.routing_number)),
        encrypt(account), account.slice(-4), submittedBy, ip]
    );
    await client.query(
      "INSERT INTO bank_access_log (bank_account_id, action, actor, ip) VALUES ($1, 'submitted', $2, $3)",
      [r.rows[0].id, submittedBy, ip]
    );
    await client.query("COMMIT");
    return r.rows[0].id;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The current (not superseded) account per licensor, masked. */
export async function currentBankAccounts(licensorIds: number[]): Promise<Map<number, BankAccountSummary>> {
  if (!licensorIds.length) return new Map();
  const r = await query<BankAccountSummary>(
    `SELECT id, licensor_id, holder_name, bank_name, account_type, account_last4, status, submitted_by, submitted_at,
       verified_by, verified_at
     FROM bank_accounts WHERE licensor_id = ANY($1::int[]) AND superseded_at IS NULL`,
    [licensorIds]
  );
  return new Map(r.rows.map((a) => [a.licensor_id, a]));
}

export async function logBankAccess(id: number, action: string, actor: string, ip: string | null) {
  await query("INSERT INTO bank_access_log (bank_account_id, action, actor, ip) VALUES ($1, $2, $3, $4)", [id, action, actor, ip]);
}

/** Full numbers for paying in Relay. Every call is logged. */
export async function revealBankAccount(id: number, actor: string, ip: string | null) {
  const r = await query<{ routing_enc: string; account_enc: string; holder_name: string; bank_name: string; account_type: string }>(
    "SELECT routing_enc, account_enc, holder_name, bank_name, account_type FROM bank_accounts WHERE id = $1", [id]);
  const row = r.rows[0];
  if (!row) return null;
  await logBankAccess(id, "revealed", actor, ip);
  return {
    holder_name: row.holder_name, bank_name: row.bank_name, account_type: row.account_type,
    routing_number: decrypt(row.routing_enc), account_number: decrypt(row.account_enc),
  };
}

export async function verifyBankAccount(id: number, actor: string, ip: string | null) {
  const r = await query(
    `UPDATE bank_accounts SET status = 'verified', verified_by = $2, verified_at = NOW()
     WHERE id = $1 AND superseded_at IS NULL AND status = 'pending_verification' RETURNING id`,
    [id, actor]
  );
  if (r.rows.length) await logBankAccess(id, "verified", actor, ip);
  return r.rows.length > 0;
}
