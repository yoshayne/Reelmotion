import crypto from "crypto";
import { query } from "./db.js";

// Bump when the agreement wording changes; signed contracts keep the exact HTML they signed.
export const CONTRACT_TEMPLATE_VERSION = "catalog-license-2026-12-10";
export const INVITE_DAYS = 14;

export interface ContractRow {
  id: number;
  licensor_id: number;
  status: "draft" | "sent" | "signed" | "void";
  template_version: string;
  revenue_share_percent: string;
  effective_date: string | null;
  term_years: number;
  territory: string;
  exclusivity: string;
  governing_state: string;
  payment_method: string;
  minimum_payout_cents: number;
  sent_at: string | null;
  first_viewed_at: string | null;
  signed_at: string | null;
  signer_name: string | null;
  signer_title: string | null;
  signer_email: string | null;
  signed_hash: string | null;
  company_name: string;
  entity_description: string | null;
  address: string | null;
  contact_name: string | null;
  contact_email: string;
}

export const CONTRACT_SELECT = `
  SELECT c.id, c.licensor_id, c.status, c.template_version, c.revenue_share_percent,
    TO_CHAR(c.effective_date, 'YYYY-MM-DD') AS effective_date, c.term_years, c.territory, c.exclusivity,
    c.governing_state, c.payment_method, c.minimum_payout_cents, c.sent_at, c.first_viewed_at, c.signed_at,
    c.signer_name, c.signer_title, c.signer_email, c.signed_hash,
    l.company_name, l.entity_description, l.address, l.contact_name, l.contact_email
  FROM licensing_contracts c JOIN licensors l ON l.id = c.licensor_id`;

export function newInviteToken(): { token: string; hash: string; expiresAt: Date } {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token), expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000) };
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export async function logContractEvent(contractId: number, action: string, actor: string | null, details?: unknown, ip?: string | null) {
  await query(
    "INSERT INTO contract_events (contract_id, action, actor, details, ip) VALUES ($1, $2, $3, $4, $5)",
    [contractId, action, actor, details ? JSON.stringify(details) : null, ip ?? null]
  );
}

const esc = (s: string | number | null | undefined) =>
  String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const blank = (v: string | null | undefined, placeholder: string) =>
  v && v.trim() ? esc(v) : `<span class="blank">${esc(placeholder)}</span>`;

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const years = (n: number) => `${WORDS[n] ?? n} (${n}) year${n === 1 ? "" : "s"}`;

function fmtDate(d: string | null) {
  if (!d) return null;
  return new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** The agreement as HTML, filled from the contract's deal terms. Mirrors the ReelMotion Content Acquisition Agreement. */
export function renderContractHtml(c: ContractRow): string {
  const pct = Number(c.revenue_share_percent);
  const retained = Math.round((100 - pct) * 100) / 100;
  const minPayout = `$${(c.minimum_payout_cents / 100).toFixed(2)}`;
  const row = (k: string, v: string) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`;

  return `
<article class="contract">
<h1>ReelMotion Content Acquisition Agreement</h1>
<p class="meta">Template ${esc(c.template_version)} · Contract #${c.id}</p>

<h2>Deal Terms</h2>
<table class="terms">
${row("Licensor (company name)", blank(c.company_name, "[COMPANY NAME]"))}
${row("Licensor type of entity and state", blank(c.entity_description, "[e.g. California limited liability company]"))}
${row("Licensor address", blank(c.address, "[ADDRESS]"))}
${row("Licensor contact and email", `${blank(c.contact_name, "[NAME]")}, ${esc(c.contact_email)}`)}
${row("Licensee", "ReelMotion")}
${row("Revenue Share Percentage (paid to Licensor)", `${pct}%`)}
${row("ReelMotion Retained Percentage", `${retained}%`)}
${row("Effective Date", blank(fmtDate(c.effective_date), "[DATE OF SIGNATURE]"))}
${row("Initial Term", `${years(c.term_years)} from the Effective Date`)}
${row("Territory", esc(c.territory))}
${row("Exclusivity", esc(c.exclusivity))}
${row("Licensed Catalog", "All titles Licensor delivers or makes available to ReelMotion (Schedule A)")}
</table>

<h2>1. Parties and Definitions</h2>
<p>This Content Acquisition Agreement (the "Agreement") is entered into as of the Effective Date between ReelMotion ("ReelMotion" or "Licensee") and the Licensor named in the Deal Terms ("Licensor"). Licensor owns or controls the rights to the films and programs it delivers or makes available to ReelMotion, which together form the "Licensed Catalog" (each a "Licensed Title"), and ReelMotion operates a curated subscription streaming network.</p>
<ol>
<li><strong>Accounting Period</strong> means each calendar month, measured in Coordinated Universal Time (UTC).</li>
<li><strong>Gross Subscription Collections</strong> means subscription payments successfully collected by ReelMotion from subscribers during an Accounting Period.</li>
<li><strong>Net Subscription Revenue</strong> means Gross Subscription Collections for the Accounting Period, minus: (a) sales and similar taxes collected from subscribers; (b) actual payment-processing fees charged by ReelMotion's payment processor; and (c) the revenue portion (excluding tax) of refunds and reversals issued during that Accounting Period.</li>
<li><strong>Paying Viewer</strong> means a subscriber on a paid subscription plan at the time of viewing. Viewers on a free trial, on a free account, or with complimentary access are not Paying Viewers. A subscriber in a promotional free period granted after paying for at least one billing period remains a Paying Viewer.</li>
<li><strong>Qualified Viewing Time</strong> means time a Paying Viewer actually plays a title, counted as follows: (a) a viewer's time on a title counts only after that viewer has watched at least three (3) minutes of it, at which point all of that viewer's time on the title counts; (b) each portion of a title counts once per viewer, so rewatching a portion adds no further time; (c) skipped-over portions do not count; and (d) playback by ReelMotion staff, automated traffic, or invalid playback events does not count.</li>
<li><strong>Eligible Titles</strong> means all titles on the ReelMotion service that, during the Accounting Period, are under a signed agreement providing for compensation by share of viewing time, including the Licensed Titles.</li>
<li><strong>Revenue Share Percentage</strong> means the percentage stated in the Deal Terms.</li>
</ol>

<h2>2. Grant of Rights, Term and Delivery</h2>
<ol>
<li><strong>License.</strong> Licensor grants ReelMotion a license, with the exclusivity stated in the Deal Terms, to stream, publicly perform and make available the Licensed Titles to ReelMotion subscribers in the Territory during the Term, on the web, mobile apps, connected TV devices and any other platform ReelMotion operates.</li>
<li><strong>Promotion.</strong> ReelMotion may use excerpts (up to three minutes per title), trailers, key art, titles, and the names and approved likenesses of cast and crew to promote the Licensed Titles and the ReelMotion service.</li>
<li><strong>Term.</strong> The Agreement runs for the Initial Term and renews automatically for successive one-year periods unless either party gives written notice of non-renewal at least sixty (60) days before the end of the current term.</li>
<li><strong>Delivery.</strong> For each Licensed Title, Licensor will deliver within thirty (30) days of signing, or of making the title available: a high-resolution video master (minimum 1080p), stereo audio, English closed captions or subtitles, key art, a synopsis, and cast and crew credits.</li>
<li><strong>Catalog management.</strong> ReelMotion may, at its sole discretion and without further approval from Licensor, add any title in the Licensed Catalog to the service, remove it, or replace it with another Licensed Catalog title, and decides when and how each title is published. ReelMotion will notify Licensor in writing (email is sufficient) within five (5) business days of each addition, removal or replacement. Every title added is licensed on the terms of this Agreement, including the Revenue Share Percentage, without an amendment. Removal stops future Qualified Viewing Time for that title but does not reduce amounts already earned. Licensor's warranties in Section 4 apply to every title in the Licensed Catalog.</li>
<li><strong>Ownership.</strong> Licensor keeps all ownership of the Licensed Titles. ReelMotion receives only the rights stated in this Agreement.</li>
</ol>

<h2>3. Compensation, Statements and Payment</h2>
<ol>
<li><strong>Revenue share.</strong> For each Accounting Period, each Licensed Title earns a share of Net Subscription Revenue in proportion to its Qualified Viewing Time: Title Revenue = Net Subscription Revenue × (the title's Qualified Viewing Time ÷ the Qualified Viewing Time of all Eligible Titles). Licensor receives the Revenue Share Percentage (${pct}%) of each Title Revenue, and ReelMotion retains the remainder. A Licensed Title earns only for the days it is on the service, from the date ReelMotion adds it until the date ReelMotion removes it.</li>
<li><strong>Refunds.</strong> A refund or reversal reduces Net Subscription Revenue in the Accounting Period in which it is issued, and so reduces the next payment to Licensor. Finalized statements are not recalculated.</li>
<li><strong>No viewing.</strong> If no Eligible Title has Qualified Viewing Time in an Accounting Period, no revenue share is earned for that period.</li>
<li><strong>Rounding.</strong> Amounts are calculated in U.S. cents. Any cent left over from rounding is retained by ReelMotion.</li>
<li><strong>Statements.</strong> Within thirty (30) days after each Accounting Period closes, ReelMotion will provide a statement showing, for each Licensed Title: its Qualified Viewing Time, total Qualified Viewing Time of all Eligible Titles, its percentage share, Net Subscription Revenue (with taxes, fees and refunds itemized), Title Revenue, the Licensor payment, and any adjustments. Statements will not disclose other licensors' private information.</li>
<li><strong>Payment.</strong> ReelMotion will pay the amount shown on each statement within fifteen (15) days of issuing it, by ${esc(c.payment_method)} to the account Licensor designates through ReelMotion's payout provider. Amounts under ${minPayout} carry forward to the next statement.</li>
<li><strong>Tax forms.</strong> Licensor will provide a completed IRS Form W-9 (or W-8, if applicable) before the first payment. ReelMotion may withhold amounts required by law.</li>
<li><strong>Audit.</strong> Once per calendar year, with thirty (30) days' written notice, Licensor may have its accountant review ReelMotion's records supporting statements from the prior twenty-four (24) months, at Licensor's expense.</li>
</ol>

<h2>4. Warranties, Termination and General Terms</h2>
<ol>
<li><strong>Licensor warranties.</strong> Licensor represents that it owns or controls all rights needed to grant this license for every title in the Licensed Catalog, including music, footage, likeness and performance rights; that each Licensed Title does not infringe any third party's rights or violate any law; and that no further payment to any guild, performer, composer or other third party is owed by ReelMotion for exhibiting the Licensed Titles.</li>
<li><strong>Indemnity.</strong> Licensor will defend and indemnify ReelMotion against third-party claims arising from a breach of these warranties. ReelMotion will defend and indemnify Licensor against third-party claims arising from ReelMotion's breach of this Agreement.</li>
<li><strong>Termination.</strong> Either party may terminate this Agreement on thirty (30) days' written notice if the other party materially breaches it and does not cure the breach within that period. ReelMotion may remove a Licensed Title immediately upon receiving a credible rights claim.</li>
<li><strong>Effect of termination.</strong> ReelMotion will stop streaming the Licensed Titles within thirty (30) days of termination and will pay all amounts earned through the last day the titles were available.</li>
<li><strong>Limitation of liability.</strong> Except for indemnity obligations, neither party is liable for indirect, incidental or consequential damages, and each party's total liability is limited to the amounts paid or payable under this Agreement in the twelve (12) months before the claim.</li>
<li><strong>General.</strong> This Agreement is governed by the laws of the State of ${esc(c.governing_state)}. It is the entire agreement between the parties on its subject and may be changed only in a writing signed by both parties. Neither party may assign it without the other's consent, except to a successor of its business. Notices go to the addresses in the Deal Terms. The parties agree to sign electronically; electronic signatures and records have the same effect as originals.</li>
</ol>

<h2>Schedule A: Licensed Catalog</h2>
<p>The Licensed Catalog is every title Licensor delivers or makes available to ReelMotion during the Term, including titles delivered after signing. ReelMotion's catalog records, including the date each title was added to and removed from the service, are the running record of the Licensed Catalog and are visible to Licensor in its ReelMotion licensor portal.</p>
</article>`.trim();
}
