import { verifiedAccessEmail } from "../_shared/access-auth.js";

export function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T12:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const DELIVERY_SCHEMA = "CREATE TABLE IF NOT EXISTS mytime_report_delivery (account_email TEXT NOT NULL, week_ending TEXT NOT NULL, event TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (account_email, week_ending, event))";
async function availableDeliveryDatabases(env) {
  const databases = [];
  for (const [name, db] of [["primary", env?.MYTIME_DB], ["backup", env?.MYTIME_BACKUP_DB]]) {
    if (!db) continue;
    try {
      await db.prepare(DELIVERY_SCHEMA).run();
      databases.push({ name, db });
    } catch (error) {
      console.error("myTIME delivery ledger unavailable:", name, String(error?.message || error).slice(0, 120));
    }
  }
  return databases;
}
async function deliveryPrior(databases, key) {
  const rows = await Promise.all(databases.map(async ({ db }) => {
    try {
      return await db.prepare("SELECT status, updated_at FROM mytime_report_delivery WHERE account_email = ? AND week_ending = ? AND event = ?")
        .bind(key.email, key.weekEnding, key.event).first();
    } catch { return null; }
  }));
  const present = rows.filter(Boolean);
  if (present.some(row => row.status === "sent")) return { status: "sent" };
  if (present.some(row => row.status === "pending")) return present.filter(row => row.status === "pending").sort((a,b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
  return present.sort((a,b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] || null;
}
async function setDeliveryStatus(databases, key, status) {
  const results = await Promise.all(databases.map(async ({ db }) => {
    try {
      await db.prepare("INSERT INTO mytime_report_delivery (account_email, week_ending, event, status) VALUES (?, ?, ?, ?) ON CONFLICT(account_email, week_ending, event) DO UPDATE SET status = excluded.status, updated_at = CURRENT_TIMESTAMP")
        .bind(key.email, key.weekEnding, key.event, status).run();
      return true;
    } catch (error) {
      console.error("myTIME delivery ledger write failed:", String(error?.message || error).slice(0, 120));
      return false;
    }
  }));
  if (!results.some(Boolean)) throw new Error("Both primary and backup delivery ledgers are unavailable.");
}

export async function onRequestPost({ request, env }) {
  const origin = request.headers.get("Origin");
  if (!origin) return json({ error: "Missing origin" }, 403);
  let originUrl;
  try { originUrl = new URL(origin); } catch { return json({ error: "Invalid origin" }, 403); }
  if (originUrl.protocol !== "https:" || !(
    originUrl.hostname === "time.fossna.cloud" ||
    originUrl.hostname === "foss-time.pages.dev" ||
    originUrl.hostname.endsWith(".foss-time.pages.dev")
  )) {
    return json({ error: "Origin not allowed" }, 403);
  }
  let accountEmail;
  try { accountEmail = await verifiedAccessEmail(request); }
  catch (error) { return json({ error: error?.message || "A signed-in FOSS account is required." }, 401); }
  if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
    return json({ error: "Content-Type must be application/json" }, 415);
  }
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 1_000_000) return json({ error: "Payload too large" }, 413);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (!body || !body.payload || typeof body.payload !== "object" || Array.isArray(body.payload)) {
    return json({ error: "Expected a JSON payload" }, 400);
  }
  const configuredUrl = typeof env?.MYTIME_MAKE_WEBHOOK_URL === "string" ? env.MYTIME_MAKE_WEBHOOK_URL : "";
  const suppliedUrl = typeof body.url === "string" ? body.url : "";
  const targetValue = suppliedUrl || configuredUrl;
  if (!targetValue) return json({ error: "The managed Make connection is not configured on this deployment." }, 503);
  let target;
  try { target = new URL(targetValue); } catch { return json({ error: "Invalid configured Make webhook" }, 500); }
  if (target.protocol !== "https:" || !["hook.us2.make.com", "hook.make.com"].includes(target.hostname) || target.username || target.password || target.search || target.hash) {
    return json({ error: "Only official Make.com webhook URLs are allowed" }, 400);
  }
  const isWeekly = body.payload.event === "weekly_timecard_report" && !body.payload.test;
  let deliveryKey = null;
  let deliveryDbs = [];
  if (isWeekly) {
    deliveryDbs = await availableDeliveryDatabases(env);
    if (!deliveryDbs.length) return json({ error: "Primary and backup cloud delivery ledgers are unavailable." }, 503);
    const dates = Array.isArray(body.payload.records)
      ? body.payload.records.map(r => String(r.date || "")).filter(isCalendarDate).sort()
      : [];
    const weekEnding = isCalendarDate(String(body.payload.periodEnd || ""))
      ? body.payload.periodEnd
      : dates[dates.length - 1];
    if (!weekEnding) return json({ error: "A valid weekly report end date is required." }, 400);
    deliveryKey = { email: accountEmail, weekEnding, event: "weekly_timecard_report" };
    const prior = await deliveryPrior(deliveryDbs, deliveryKey);
    if (prior?.status === "sent") return json({ ok: true, provider: "make", accepted: true, duplicate: true, message: "This weekly report was already delivered." });
    const pendingAge = prior?.updated_at ? Date.now() - Date.parse(prior.updated_at + "Z") : 0;
    if (prior?.status === "pending" && pendingAge >= 0 && pendingAge < 10 * 60 * 1000) {
      return json({ error: "This weekly report is already being delivered. Check the delivery status before retrying." }, 409);
    }
    try { await setDeliveryStatus(deliveryDbs, deliveryKey, "pending"); }
    catch { return json({ error: "Could not mark the weekly report as pending in either cloud database." }, 503); }
  }
  try {
    const upstream = await fetch(target.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(body.payload)
    });
    if (!upstream.ok) {
      if (deliveryKey) await setDeliveryStatus(deliveryDbs, deliveryKey, "failed");
      return json({ error: "Make.com returned HTTP " + upstream.status }, 502);
    }
    if (deliveryKey) await setDeliveryStatus(deliveryDbs, deliveryKey, "sent");
    return json({ ok: true, provider: "make", accepted: true, status: upstream.status, message: "Make accepted the payload; check the scenario run and mailbox for final delivery." });
  } catch {
    if (deliveryKey) await env.MYTIME_DB.prepare("UPDATE mytime_report_delivery SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE account_email = ? AND week_ending = ? AND event = ?").bind(deliveryKey.email, deliveryKey.weekEnding, deliveryKey.event).run();
    return json({ error: "Could not reach Make.com" }, 502);
  }
}
export async function onRequest() {
  return json({ error: "Method not allowed" }, 405);
}
function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
