import { query } from "./db.js";
import { uploadFile } from "./storage.js";

// Kept out of the public image proxy (see /api/images/*).
export const TAX_FORM_PREFIX = "tax-forms";
export const TAX_FORM_TYPES = ["W-9", "W-8BEN", "W-8BEN-E"] as const;
export const MAX_TAX_FORM_BYTES = 10 * 1024 * 1024;

// Identify the file by its first bytes rather than trusting its name or the browser's type.
function sniff(buf: Buffer): { contentType: string; ext: string } | null {
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return { contentType: "application/pdf", ext: ".pdf" };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { contentType: "image/png", ext: ".png" };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { contentType: "image/jpeg", ext: ".jpg" };
  return null;
}

export async function saveTaxForm(opts: {
  licensorId: number; formType: string; file: File; uploadedBy: string;
}): Promise<{ id: number } | { error: string }> {
  if (!(TAX_FORM_TYPES as readonly string[]).includes(opts.formType)) return { error: "Choose W-9, W-8BEN or W-8BEN-E." };
  if (opts.file.size <= 0) return { error: "That file is empty." };
  if (opts.file.size > MAX_TAX_FORM_BYTES) return { error: "Files can be up to 10 MB." };
  const buf = Buffer.from(await opts.file.arrayBuffer());
  const kind = sniff(buf);
  if (!kind) return { error: "Upload a PDF, JPG or PNG." };
  const safeName = (opts.file.name || "tax-form").replace(/[^\w.\- ]+/g, "_").slice(0, 120);
  // Random storage key; the original name is kept only as a label.
  const key = await uploadFile(buf, `form${kind.ext}`, kind.contentType, `${TAX_FORM_PREFIX}/licensor-${opts.licensorId}`);
  const r = await query<{ id: number }>(
    `INSERT INTO tax_forms (licensor_id, form_type, file_key, file_name, content_type, size_bytes, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [opts.licensorId, opts.formType, key, safeName, kind.contentType, buf.length, opts.uploadedBy]
  );
  return { id: r.rows[0].id };
}

export interface TaxFormSummary {
  id: number; licensor_id: number; form_type: string; file_name: string; status: "received" | "accepted" | "rejected";
  review_note: string | null; uploaded_at: string; uploaded_by: string; reviewed_at: string | null; reviewed_by: string | null;
}

/** The most recent form for each licensor. */
export async function latestTaxForms(licensorIds: number[]): Promise<Map<number, TaxFormSummary>> {
  if (!licensorIds.length) return new Map();
  const r = await query<TaxFormSummary>(
    `SELECT DISTINCT ON (licensor_id) id, licensor_id, form_type, file_name, status, review_note, uploaded_at, uploaded_by,
       reviewed_at, reviewed_by
     FROM tax_forms WHERE licensor_id = ANY($1::int[]) ORDER BY licensor_id, uploaded_at DESC`,
    [licensorIds]
  );
  return new Map(r.rows.map((f) => [f.licensor_id, f]));
}

export async function logTaxFormAccess(taxFormId: number, action: string, actor: string, ip: string | null) {
  await query("INSERT INTO tax_form_access_log (tax_form_id, action, actor, ip) VALUES ($1, $2, $3, $4)", [taxFormId, action, actor, ip]);
}
