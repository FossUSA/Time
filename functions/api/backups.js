import { verifiedAccessEmail } from "../_shared/access-auth.js";
const ADMIN_EMAIL = "jowu@fossna.com";
const TABLES = ["mytime_user_data", "mytime_accounts", "mytime_report_delivery"];
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
async function requireAdmin(request) {
  const email = await verifiedAccessEmail(request);
  if (email !== ADMIN_EMAIL) throw new Response("Not found", { status: 404 });
  return email;
}
async function snapshot(db, label) {
  const tables = {};
  for (const table of TABLES) {
    const result = await db.prepare("SELECT * FROM " + table).all();
    tables[table] = result.results || [];
  }
  return { label, tables };
}
async function ensureLog(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS mytime_backup_log (id INTEGER PRIMARY KEY AUTOINCREMENT, object_key TEXT NOT NULL, created_at TEXT NOT NULL, primary_revision INTEGER NOT NULL DEFAULT 0, backup_revision INTEGER NOT NULL DEFAULT 0, object_bytes INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL)").run();
}
async function latestLog(db) {
  await ensureLog(db);
  return db.prepare("SELECT object_key, created_at, primary_revision, backup_revision, object_bytes, status FROM mytime_backup_log ORDER BY id DESC LIMIT 1").first();
}
export async function onRequestGet({ request, env }) {
  try {
    await requireAdmin(request);
    if (!env.MYTIME_BACKUPS || !env.MYTIME_BACKUP_DB) return json({ ok: false, error: "R2 backup storage or backup database binding is unavailable." }, 503);
    const [log, listed] = await Promise.all([
      latestLog(env.MYTIME_BACKUP_DB),
      env.MYTIME_BACKUPS.list({ prefix: "daily/", limit: 1000 })
    ]);
    return json({
      ok: true,
      snapshotCount: listed.objects?.length || 0,
      latestBackup: log ? {
        objectKey: log.object_key, createdAt: log.created_at,
        primaryRevision: log.primary_revision, backupRevision: log.backup_revision,
        bytes: log.object_bytes, status: log.status
      } : null,
      latestObject: listed.objects?.[0] ? { key: listed.objects[0].key, uploaded: listed.objects[0].uploaded, size: listed.objects[0].size } : null
    });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("myTIME backup status error:", error);
    return json({ ok: false, error: "Could not read backup status." }, 500);
  }
}
export async function onRequestPost({ request, env }) {
  try {
    await requireAdmin(request);
    if (!env.MYTIME_DB || !env.MYTIME_BACKUP_DB || !env.MYTIME_BACKUPS) return json({ ok: false, error: "Primary D1, backup D1, or R2 storage binding is unavailable." }, 503);
    const started = new Date();
    const [primary, backup] = await Promise.all([
      snapshot(env.MYTIME_DB, "primary"),
      snapshot(env.MYTIME_BACKUP_DB, "backup")
    ]);
    const payload = {
      format: "myTIME-d1-logical-backup-v1",
      createdAt: started.toISOString(),
      trigger: "manual",
      primary, backup
    };
    const serialized = JSON.stringify(payload);
    const compressed = new Response(serialized).body.pipeThrough(new CompressionStream("gzip"));
    const key = "manual/" + started.toISOString().slice(0, 10) + "/mytime-" + started.toISOString().replace(/[:.]/g, "-") + ".json.gz";
    await env.MYTIME_BACKUPS.put(key, compressed, {
      httpMetadata: { contentType: "application/gzip" },
      customMetadata: {
        format: payload.format, createdAt: started.toISOString(),
        primaryRows: String(primary.tables.mytime_user_data.length),
        backupRows: String(backup.tables.mytime_user_data.length)
      }
    });
    await ensureLog(env.MYTIME_BACKUP_DB);
    const primaryRevision = Math.max(0, ...primary.tables.mytime_user_data.map(row => Number(row.revision || 0)));
    const backupRevision = Math.max(0, ...backup.tables.mytime_user_data.map(row => Number(row.revision || 0)));
    await env.MYTIME_BACKUP_DB.prepare(
      "INSERT INTO mytime_backup_log (object_key, created_at, primary_revision, backup_revision, object_bytes, status) VALUES (?, ?, ?, ?, ?, 'success')"
    ).bind(key, started.toISOString(), primaryRevision, backupRevision, new TextEncoder().encode(serialized).length).run();
    return json({ ok: true, objectKey: key, createdAt: started.toISOString(), primaryRevision, backupRevision });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("myTIME manual backup error:", error);
    return json({ ok: false, error: "Could not create the R2 backup. The existing D1 records were not changed." }, 500);
  }
}
