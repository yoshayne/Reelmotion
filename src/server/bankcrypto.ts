import crypto from "crypto";

// Licensor bank numbers are encrypted with AES-256-GCM before they reach the database.
// The key lives only in BANK_DETAILS_ENCRYPTION_KEY (32 bytes, base64): `openssl rand -base64 32`.
export const KEY_VERSION = 1;

function key(): Buffer {
  const raw = process.env.BANK_DETAILS_ENCRYPTION_KEY;
  if (!raw) throw new Error("BANK_DETAILS_ENCRYPTION_KEY is not set");
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("BANK_DETAILS_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  return buf;
}

export function bankEncryptionConfigured(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

/** "v1:<iv>:<tag>:<ciphertext>", all base64. */
export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v${KEY_VERSION}:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

export function decrypt(payload: string): string {
  const [version, iv, tag, data] = payload.split(":");
  if (version !== `v${KEY_VERSION}` || !iv || !tag || !data) throw new Error("Unsupported encrypted value");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

/** US ABA routing number: 9 digits with a valid check digit. */
export function validRoutingNumber(r: string): boolean {
  if (!/^\d{9}$/.test(r)) return false;
  const d = r.split("").map(Number);
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0;
}

export function validAccountNumber(a: string): boolean {
  return /^\d{4,17}$/.test(a);
}
