import { BrevoClient } from "@getbrevo/brevo";

const APP_URL = process.env.APP_URL ?? "https://reelmotionapp.com";
const ADMIN_EMAIL = "romediastudios@gmail.com";
const FROM_EMAIL = "noreply@reelmotionapp.com";
const FROM_NAME = "ReelMotion";

let _client: BrevoClient | null = null;

function client(): BrevoClient {
  if (!_client) {
    _client = new BrevoClient({ apiKey: process.env.BREVO_API_KEY ?? "" });
  }
  return _client;
}

// Returns whether the email was handed to Brevo successfully.
export async function send(to: string, subject: string, html: string): Promise<boolean> {
  if (!process.env.BREVO_API_KEY) {
    console.log(`[email] BREVO_API_KEY not set — skipping email to ${to}: ${subject}`);
    return false;
  }
  try {
    await client().transactionalEmails.sendTransacEmail({
      sender: { name: FROM_NAME, email: FROM_EMAIL },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    });
    console.log(`[email] Sent "${subject}" to ${to}`);
    return true;
  } catch (err) {
    console.error(`[email] Failed to send "${subject}" to ${to}:`, err);
    return false;
  }
}

// ─── Shared layout ────────────────────────────────────────────────────────────

// Email clients (Gmail especially) drop <style> rules, ignore flexbox, and recolor dark designs
// unevenly in dark mode. So emails use a light design with every style inlined on its element,
// and label/value rows are rendered as tables.
const C = { text: "#111827", body: "#374151", muted: "#6b7280", line: "#e5e7eb", red: "#E8001D", page: "#f4f4f5" };

const STYLES: Record<string, string> = {
  h1: `font-size:22px;line-height:1.3;font-weight:800;margin:0 0 12px;color:${C.text}`,
  h2: `font-size:17px;line-height:1.35;font-weight:800;margin:20px 0 8px;color:${C.text}`,
  p: `font-size:15px;line-height:1.6;margin:0 0 14px;color:${C.body}`,
  li: `font-size:14px;line-height:1.6;margin:0 0 6px;color:${C.body}`,
  ol: `margin:0 0 14px;padding-left:20px`,
  ul: `margin:0 0 14px;padding-left:20px`,
  th: `text-align:left;vertical-align:top;padding:8px;border:1px solid ${C.line};background:#f9fafb;color:${C.text};font-size:13px`,
  td: `vertical-align:top;padding:8px;border:1px solid ${C.line};color:${C.body};font-size:13px`,
  strong: `color:${C.text}`,
};

const CLASS_STYLES: Record<string, string> = {
  card: `background:#ffffff;border:1px solid ${C.line};border-radius:14px;padding:28px;margin:0 0 20px;color:${C.body}`,
  btn: `display:inline-block;background:${C.red};color:#ffffff;text-decoration:none;font-weight:800;font-size:14px;letter-spacing:0.03em;padding:13px 26px;border-radius:10px;margin-top:6px`,
  badge: `display:inline-block;background:#fee2e2;color:#b91c1c;border:1px solid #fecaca;border-radius:6px;font-size:12px;font-weight:700;padding:4px 10px;margin-bottom:14px`,
  small: `font-size:12px;line-height:1.5;color:${C.muted};margin:0`,
  meta: `font-size:12px;color:${C.muted};margin:0 0 16px`,
  blank: `background:#fef3c7;color:#92400e;padding:0 3px;border-radius:3px`,
  contract: `color:${C.body}`,
  terms: `width:100%;border-collapse:collapse;margin:0 0 14px`,
};

/** Puts each element's style inline, keeping any style it already had (which wins). */
function inlineStyles(html: string): string {
  html = html.replace(/<(div|a|p|span|article|table)([^>]*?)class="([^"]+)"([^>]*)>/g, (m, tag: string, pre: string, cls: string, post: string) => {
    const add = cls.split(/\s+/).map((k) => CLASS_STYLES[k]).filter(Boolean).join(";");
    if (!add) return m;
    const attrs = `${pre}${post}`;
    const existing = /style="([^"]*)"/.exec(attrs);
    const rest = attrs.replace(/\s*style="[^"]*"/, "");
    return `<${tag}${rest} class="${cls}" style="${add};${existing?.[1] ?? ""}">`;
  });
  html = html.replace(/<(h1|h2|p|li|ol|ul|th|td|strong)(\s[^>]*)?>/g, (m, tag: string, attrs = "") => {
    if (/class="(small|meta)"/.test(attrs)) return m; // already styled by class
    const existing = /style="([^"]*)"/.exec(attrs);
    const rest = attrs.replace(/\s*style="[^"]*"/, "");
    return `<${tag}${rest} style="${STYLES[tag]};${existing?.[1] ?? ""}">`;
  });
  // Label/value rows become a two-column table. Done last so the generic cell styles above don't apply.
  html = html.replace(
    /<div class="row"><span class="label">([\s\S]*?)<\/span><span([^>]*)>([\s\S]*?)<\/span><\/div>/g,
    (_m, label: string, attrs: string, value: string) => {
      const extra = /style="([^"]*)"/.exec(attrs)?.[1] ?? "";
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border-bottom:1px solid ${C.line}"><tr>`
        + `<td style="padding:10px 12px 10px 0;width:38%;vertical-align:top;color:${C.muted};font-size:14px">${label}</td>`
        + `<td style="padding:10px 0;vertical-align:top;text-align:right;color:${C.text};font-size:14px;word-break:break-word;${extra}">${value}</td>`
        + `</tr></table>`;
    }
  );
  return html;
}

export function layout(body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light"/>
<meta name="supported-color-schemes" content="light"/>
</head>
<body style="margin:0;padding:0;background:${C.page};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:${C.body}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td style="text-align:left">
  <div style="font-size:22px;font-weight:900;letter-spacing:-0.03em;margin:0 0 24px;color:${C.text}">REEL<span style="color:${C.red}">MOTION</span></div>
  ${inlineStyles(body)}
  <p style="font-size:12px;line-height:1.5;color:${C.muted};margin:8px 0 0;border-top:1px solid ${C.line};padding-top:16px">© 2026 ReelMotion. All rights reserved.<br/>
  Questions? Reply to this email or visit <a href="${APP_URL}/support" style="color:${C.red}">reelmotionapp.com/support</a></p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;
}

// ─── User emails ──────────────────────────────────────────────────────────────

export async function sendWelcomeEmail(to: string, firstName: string): Promise<void> {
  const name = firstName || "there";
  await send(to, "Welcome to ReelMotion — Watch The Culture", layout(`
    <div class="card">
      <div class="badge">WELCOME</div>
      <h1>You're in, ${name}.</h1>
      <p>ReelMotion is the home for independent film culture — original stories, emerging filmmakers, and content you won't find anywhere else.</p>
      <p>Your account is ready. Browse free content now, or become a full member to unlock everything.</p>
      <a class="btn" href="${APP_URL}/browse">Start Watching</a>
    </div>
    <div class="card">
      <h1 style="font-size:16px;">Become a Member</h1>
      <p>Get unlimited access to all films, series, and exclusive content for just $2.08/month with an annual plan.</p>
      <a class="btn" href="${APP_URL}/subscribe">Join the Community →</a>
    </div>
  `));
}

export async function sendSubscriptionConfirmationEmail(
  to: string,
  firstName: string,
  plan: "monthly" | "yearly",
  amount: string,
  nextBillingDate: string
): Promise<void> {
  const name = firstName || "there";
  const planLabel = plan === "yearly" ? "Annual Membership" : "Monthly Membership";
  await send(to, "You're a ReelMotion Member — Welcome to the Community", layout(`
    <div class="card">
      <div class="badge">MEMBERSHIP CONFIRMED</div>
      <h1>You're officially a member, ${name}.</h1>
      <p>Your ${planLabel} is active. You now have unlimited access to all films, series, and exclusive ReelMotion content.</p>
      <div class="row"><span class="label">Plan</span><span>${planLabel}</span></div>
      <div class="row"><span class="label">Amount</span><span>${amount}</span></div>
      <div class="row"><span class="label">Next billing</span><span>${nextBillingDate}</span></div>
      <br/>
      <a class="btn" href="${APP_URL}/browse">Start Watching</a>
    </div>
    <p class="small">Manage your membership anytime at <a href="${APP_URL}/account" style="color:#E8001D;">Account Settings</a>.</p>
  `));
}

export async function sendPaymentReceiptEmail(
  to: string,
  firstName: string,
  plan: "monthly" | "yearly",
  amount: string,
  nextBillingDate: string
): Promise<void> {
  const name = firstName || "there";
  const planLabel = plan === "yearly" ? "Annual Membership" : "Monthly Membership";
  await send(to, `ReelMotion Payment Receipt — ${amount}`, layout(`
    <div class="card">
      <div class="badge">PAYMENT RECEIVED</div>
      <h1>Payment confirmed, ${name}.</h1>
      <p>Thanks for your continued support of independent film.</p>
      <div class="row"><span class="label">Plan</span><span>${planLabel}</span></div>
      <div class="row"><span class="label">Amount charged</span><span>${amount}</span></div>
      <div class="row"><span class="label">Next billing date</span><span>${nextBillingDate}</span></div>
      <br/>
      <a class="btn" href="${APP_URL}/browse">Keep Watching</a>
    </div>
    <p class="small">To manage your subscription, visit <a href="${APP_URL}/account" style="color:#E8001D;">Account Settings</a>.</p>
  `));
}

export async function sendPaymentFailedEmail(to: string, firstName: string): Promise<void> {
  const name = firstName || "there";
  await send(to, "Action required — ReelMotion payment failed", layout(`
    <div class="card">
      <div class="badge" style="background:rgba(239,68,68,0.15);color:#ef4444;border-color:rgba(239,68,68,0.3);">PAYMENT FAILED</div>
      <h1>We couldn't process your payment, ${name}.</h1>
      <p>Your ReelMotion membership payment didn't go through. Your access may be interrupted if this isn't resolved.</p>
      <p>Please update your payment method to keep your membership active.</p>
      <a class="btn" href="${APP_URL}/account">Update Payment Method</a>
    </div>
    <p class="small">If you believe this is an error, reply to this email and we'll help you out.</p>
  `));
}

export async function sendCancellationEmail(
  to: string,
  firstName: string,
  accessUntil: string
): Promise<void> {
  const name = firstName || "there";
  await send(to, "Your ReelMotion membership has been canceled", layout(`
    <div class="card">
      <h1>Membership canceled, ${name}.</h1>
      <p>Your cancellation has been processed. You'll continue to have full access to ReelMotion until <strong>${accessUntil}</strong>.</p>
      <p>After that date your account will revert to free access. You can rejoin anytime.</p>
      <a class="btn" href="${APP_URL}/subscribe">Rejoin ReelMotion</a>
    </div>
    <p class="small">Changed your mind? You can resubscribe before ${accessUntil} with no interruption.</p>
  `));
}

export async function sendRenewalReminderEmail(
  to: string,
  firstName: string,
  plan: "monthly" | "yearly",
  amount: string,
  renewalDate: string
): Promise<void> {
  const name = firstName || "there";
  const planLabel = plan === "yearly" ? "Annual Membership" : "Monthly Membership";
  await send(to, `Your ReelMotion membership renews in 7 days — ${amount}`, layout(`
    <div class="card">
      <div class="badge">RENEWAL REMINDER</div>
      <h1>Your membership renews soon, ${name}.</h1>
      <p>Just a heads up — your ${planLabel} will automatically renew on <strong>${renewalDate}</strong> for <strong>${amount}</strong>.</p>
      <p>No action needed if you want to continue. You can manage or cancel anytime before then.</p>
      <a class="btn" href="${APP_URL}/account">Manage Membership</a>
    </div>
  `));
}

export async function sendAccessExpiringEmail(to: string, firstName: string, expiryDate: string): Promise<void> {
  const name = firstName || "there";
  await send(to, "Your ReelMotion access ends tomorrow", layout(`
    <div class="card">
      <div class="badge" style="background:rgba(245,158,11,0.15);color:#f59e0b;border-color:rgba(245,158,11,0.3);">ACCESS EXPIRING</div>
      <h1>Don't lose your access, ${name}.</h1>
      <p>Your ReelMotion membership access expires tomorrow on <strong>${expiryDate}</strong>.</p>
      <p>Rejoin now to keep watching — your watch history and account are saved.</p>
      <a class="btn" href="${APP_URL}/subscribe">Renew Membership</a>
    </div>
  `));
}

export async function sendNeverSubscribedNudgeEmail(to: string, firstName: string): Promise<void> {
  const name = firstName || "there";
  await send(to, "Still thinking about joining ReelMotion?", layout(`
    <div class="card">
      <h1>You're missing the culture, ${name}.</h1>
      <p>You signed up for ReelMotion but haven't joined as a member yet. Unlock every film, series, and exclusive drop for just <strong>$2.08/month</strong> with an annual plan.</p>
      <a class="btn" href="${APP_URL}/subscribe">Join the Community</a>
    </div>
    <div class="card">
      <h1 style="font-size:16px;">What you get</h1>
      <div class="row"><span>All films &amp; series</span><span>✓</span></div>
      <div class="row"><span>Early access to new releases</span><span>✓</span></div>
      <div class="row"><span>Filmmaker Q&amp;As &amp; events</span><span>✓</span></div>
      <div class="row"><span>Support independent film culture</span><span>✓</span></div>
    </div>
  `));
}

export async function sendWinBackEmail(to: string, firstName: string): Promise<void> {
  const name = firstName || "there";
  await send(to, "We miss you at ReelMotion", layout(`
    <div class="card">
      <h1>Come back, ${name}.</h1>
      <p>It's been a while since you've been part of the community. A lot of new content has dropped since you left.</p>
      <p>Rejoin as a member and get back to watching independent film culture, filmmaker stories, and exclusive content.</p>
      <a class="btn" href="${APP_URL}/subscribe">Rejoin ReelMotion</a>
    </div>
  `));
}

// ─── Admin notification emails ────────────────────────────────────────────────

// Comma-separated list in ADMIN_NOTIFY_EMAILS overrides the default admin inbox.
function adminRecipients(): string[] {
  const list = (process.env.ADMIN_NOTIFY_EMAILS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [ADMIN_EMAIL];
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

async function sendToAdmins(subject: string, html: string): Promise<void> {
  await Promise.all(adminRecipients().map((to) => send(to, subject, html)));
}

// Generic admin alert: one badge, a headline, and label/value rows.
export async function notifyAdmin(
  subject: string,
  badge: string,
  title: string,
  rows: Array<[string, string | number | null | undefined]>,
  tone: "default" | "warning" = "default"
): Promise<void> {
  const badgeStyle = tone === "warning"
    ? ' style="background:rgba(239,68,68,0.15);color:#ef4444;border-color:rgba(239,68,68,0.3);"'
    : "";
  const html = layout(`
    <div class="card">
      <div class="badge"${badgeStyle}>${esc(badge)}</div>
      <h1>${esc(title)}</h1>
      ${rows.map(([label, value]) => `<div class="row"><span class="label">${esc(label)}</span><span>${esc(String(value ?? "—"))}</span></div>`).join("")}
      <br/>
      <a class="btn" href="${APP_URL}/admin">View in Admin</a>
    </div>
  `);
  await Promise.all(adminRecipients().map((to) => send(to, subject, html)));
}

export async function notifyAdminNewUser(userEmail: string, displayName: string | null): Promise<void> {
  await sendToAdmins(`New ReelMotion sign-up: ${userEmail}`, layout(`
    <div class="card">
      <div class="badge">NEW USER</div>
      <h1>New member signed up</h1>
      <div class="row"><span class="label">Email</span><span>${userEmail}</span></div>
      <div class="row"><span class="label">Name</span><span>${displayName || "—"}</span></div>
      <br/>
      <a class="btn" href="${APP_URL}/admin">View in Admin</a>
    </div>
  `));
}

export async function notifyAdminNewSubscription(
  userEmail: string,
  plan: "monthly" | "yearly",
  amount: string
): Promise<void> {
  await sendToAdmins(`New subscriber: ${userEmail} — ${plan} ${amount}`, layout(`
    <div class="card">
      <div class="badge">NEW SUBSCRIBER</div>
      <h1>New subscription purchased</h1>
      <div class="row"><span class="label">Email</span><span>${userEmail}</span></div>
      <div class="row"><span class="label">Plan</span><span>${plan === "yearly" ? "Annual" : "Monthly"} — ${amount}</span></div>
      <br/>
      <a class="btn" href="${APP_URL}/admin">View in Admin</a>
    </div>
  `));
}

export async function notifyAdminPaymentFailed(userEmail: string): Promise<void> {
  await sendToAdmins(`Payment failed: ${userEmail}`, layout(`
    <div class="card">
      <div class="badge" style="background:rgba(239,68,68,0.15);color:#ef4444;border-color:rgba(239,68,68,0.3);">PAYMENT FAILED</div>
      <h1>Member payment failed</h1>
      <div class="row"><span class="label">Email</span><span>${userEmail}</span></div>
      <p>The user has been notified. You may want to follow up manually.</p>
      <a class="btn" href="${APP_URL}/admin">View in Admin</a>
    </div>
  `));
}

export async function notifyAdminCancellation(userEmail: string): Promise<void> {
  await sendToAdmins(`Cancellation: ${userEmail}`, layout(`
    <div class="card">
      <div class="badge">CANCELLATION</div>
      <h1>Membership canceled</h1>
      <div class="row"><span class="label">Email</span><span>${userEmail}</span></div>
      <a class="btn" href="${APP_URL}/admin">View in Admin</a>
    </div>
  `));
}

// ─── Acting Class emails ──────────────────────────────────────────────────────

export async function sendClassRegistrationConfirmation(
  to: string,
  name: string,
  packageName: string,
  classDate: string,
  classTime: string,
  pricePaid: string,
): Promise<void> {
  const firstName = name?.split(" ")[0] || "there";
  await send(to, `You're registered — ${packageName}`, layout(`
    <div class="card">
      <div class="badge" style="background:rgba(6,182,212,0.12);color:#22d3ee;border-color:rgba(6,182,212,0.3);">REGISTRATION CONFIRMED</div>
      <h1>You're in, ${firstName}.</h1>
      <p>Your spot is confirmed for <strong>${packageName}</strong>. We can't wait to work with you.</p>
      <div class="row"><span class="label">Class</span><span>${packageName}</span></div>
      <div class="row"><span class="label">Date</span><span>${classDate}</span></div>
      <div class="row"><span class="label">Time</span><span>${classTime}</span></div>
      <div class="row"><span class="label">Amount paid</span><span>${pricePaid}</span></div>
      <br/>
      <p><strong>What to bring:</strong></p>
      <p>Come prepared with an audition side (monologue or scene) if you have one — we'll provide one if not. Wear solid, neutral colors. No busy patterns.</p>
      <p>Questions or need to reschedule? Reply to this email or DM us directly.</p>
      <a class="btn" href="${APP_URL}/classes">View Classes</a>
    </div>
    <div class="card">
      <h1 style="font-size:16px;">The Self-Tape Room</h1>
      <p>Real skills. Real practice. Real opportunities.</p>
      <p class="small">TRAIN · RECORD · IMPROVE · REPEAT</p>
    </div>
  `));
}

export async function notifyAdminClassRegistration(
  customerEmail: string,
  customerName: string,
  packageName: string,
  classDate: string,
  classTime: string,
  pricePaid: string,
): Promise<void> {
  await sendToAdmins(`New class registration: ${customerName || customerEmail} — ${packageName}`, layout(`
    <div class="card">
      <div class="badge" style="background:rgba(6,182,212,0.12);color:#22d3ee;border-color:rgba(6,182,212,0.3);">NEW REGISTRATION</div>
      <h1>Someone just booked a class</h1>
      <div class="row"><span class="label">Name</span><span>${customerName || "—"}</span></div>
      <div class="row"><span class="label">Email</span><span>${customerEmail}</span></div>
      <div class="row"><span class="label">Package</span><span>${packageName}</span></div>
      <div class="row"><span class="label">Date</span><span>${classDate}</span></div>
      <div class="row"><span class="label">Time</span><span>${classTime}</span></div>
      <div class="row"><span class="label">Amount</span><span>${pricePaid}</span></div>
      <br/>
      <a class="btn" href="${APP_URL}/admin/acting-classes">View Registrations</a>
    </div>
  `));
}

export async function notifyAdminContestEntry(
  submitterEmail: string,
  submitterName: string
): Promise<void> {
  await sendToAdmins(`New contest entry: ${submitterName}`, layout(`
    <div class="card">
      <div class="badge">CONTEST ENTRY</div>
      <h1>New submission received</h1>
      <div class="row"><span class="label">Name</span><span>${submitterName}</span></div>
      <div class="row"><span class="label">Email</span><span>${submitterEmail}</span></div>
      <br/>
      <a class="btn" href="${APP_URL}/admin">View Submissions</a>
    </div>
  `));
}
