import crypto from "crypto";

// Trolley payouts API (https://developers.trolley.com). Sandbox and live use the same host with different keys.
// TROLLEY_API_BASE exists only to point tests at a local fake; leave it unset in production.
const BASE = process.env.TROLLEY_API_BASE || "https://api.trolley.com";
const WIDGET = "https://widget.trolley.com";

export function trolleyConfigured(): boolean {
  return !!(process.env.TROLLEY_ACCESS_KEY && process.env.TROLLEY_SECRET_KEY);
}

function keys() {
  const access = process.env.TROLLEY_ACCESS_KEY;
  const secret = process.env.TROLLEY_SECRET_KEY;
  if (!access || !secret) throw new Error("Trolley isn't configured (TROLLEY_ACCESS_KEY / TROLLEY_SECRET_KEY).");
  return { access, secret };
}

export class TrolleyError extends Error {
  constructor(message: string, public status: number, public codes: string[]) {
    super(message);
  }
}

/** Signed request: HMAC-SHA256 over "timestamp\nMETHOD\npath\nbody\n", sent as "prsign key:sig" with X-PR-Timestamp. */
async function request<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const { access, secret } = keys();
  const ts = Math.floor(Date.now() / 1000).toString();
  const payload = body === undefined ? "" : JSON.stringify(body);
  const signature = crypto.createHmac("sha256", secret).update(`${ts}\n${method}\n${path}\n${payload}\n`).digest("hex");
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `prsign ${access}:${signature}`,
      "X-PR-Timestamp": ts,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    body: payload || undefined,
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; errors?: { code?: string; message?: string }[] } & T;
  if (!res.ok || data.ok === false) {
    const errs = data.errors ?? [];
    throw new TrolleyError(
      errs.map((e) => e.message || e.code).filter(Boolean).join("; ") || `Trolley request failed (${res.status})`,
      res.status,
      errs.map((e) => e.code ?? "").filter(Boolean)
    );
  }
  return data;
}

export interface TrolleyRecipient { id: string; status: string; email?: string; complianceStatus?: string }

export async function createRecipient(opts: { companyName: string; email: string; referenceId: string }): Promise<TrolleyRecipient> {
  const r = await request<{ recipient: TrolleyRecipient }>("POST", "/v1/recipients", {
    type: "business",
    name: opts.companyName,
    email: opts.email,
    referenceId: opts.referenceId,
  });
  return r.recipient;
}

export async function getRecipient(id: string): Promise<TrolleyRecipient> {
  const r = await request<{ recipient: TrolleyRecipient }>("GET", `/v1/recipients/${encodeURIComponent(id)}`);
  return r.recipient;
}

/**
 * Signed onboarding widget URL where the recipient enters payout details and tax forms.
 * Valid for about 30 seconds, so build it per page load.
 */
export function widgetUrl(opts: { email: string; referenceId: string }): string {
  const { access, secret } = keys();
  const params = new URLSearchParams({
    ts: Math.floor(Date.now() / 1000).toString(),
    key: access,
    email: opts.email,
    refid: opts.referenceId,
    hideEmail: "false",
    roEmail: "true",
    locale: "en",
    products: "pay,tax",
  });
  const query = params.toString().replace(/\+/g, "%20");
  const sign = crypto.createHmac("sha256", secret).update(query).digest("hex");
  return `${WIDGET}?${query}&sign=${sign}`;
}

export interface TrolleyBatch { id: string; status: string }
export interface TrolleyPayment { id: string; status: string; externalId?: string; recipient?: { id?: string }; returnedReason?: string[] | string; failureReason?: string }

export async function createBatch(opts: {
  description: string;
  payments: { recipientId: string; amountCents: number; memo: string; externalId: string }[];
}): Promise<TrolleyBatch> {
  const r = await request<{ batch: TrolleyBatch }>("POST", "/v1/batches", {
    currency: "USD",
    description: opts.description,
    payments: opts.payments.map((p) => ({
      recipient: { id: p.recipientId },
      amount: (p.amountCents / 100).toFixed(2),
      currency: "USD",
      memo: p.memo,
      externalId: p.externalId,
    })),
  });
  return r.batch;
}

export async function quoteAndProcess(batchId: string): Promise<TrolleyBatch> {
  await request("POST", `/v1/batches/${encodeURIComponent(batchId)}/generate-quote`, {});
  const r = await request<{ batch: TrolleyBatch }>("POST", `/v1/batches/${encodeURIComponent(batchId)}/start-processing`, {});
  return r.batch;
}

export async function getBatch(batchId: string): Promise<TrolleyBatch> {
  const r = await request<{ batch: TrolleyBatch }>("GET", `/v1/batches/${encodeURIComponent(batchId)}`);
  return r.batch;
}

export async function listBatchPayments(batchId: string): Promise<TrolleyPayment[]> {
  const out: TrolleyPayment[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await request<{ payments: TrolleyPayment[]; meta?: { pages?: number } }>(
      "GET", `/v1/batches/${encodeURIComponent(batchId)}/payments?page=${page}&pageSize=100`);
    out.push(...(r.payments ?? []));
    if (!r.meta?.pages || page >= r.meta.pages) break;
  }
  return out;
}
