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
async function writeSnapshot(env, trigger) {
  let stage = "check-bindings";
  try {
    if (!env.MYTIME_DB || !env.MYTIME_BACKUP_DB || !env.MYTIME_BACKUPS) {
      throw new Error("One or more required bindings are missing (MYTIME_DB, MYTIME_BACKUP_DB, MYTIME_BACKUPS).");
    }
    stage = "read-primary-d1";
    const primary = await snapshot(env.MYTIME_DB, "primary");
    stage = "read-backup-d1";
    const backup = await snapshot(env.MYTIME_BACKUP_DB, "backup");
    stage = "serialize";
    const started = new Date();
    const payload = {
      format: "myTIME-d1-logical-backup-v1",
      createdAt: started.toISOString(),
      trigger,
      primary,
      backup
    };
    const serialized = JSON.stringify(payload);
    stage = "compress";
    const compressedStream = new Response(serialized).body.pipeThrough(new CompressionStream("gzip"));
    const compressedBytes = await new Response(compressedStream).arrayBuffer();
    const key = (trigger === "manual" ? "manual/" : "daily/") +
      started.toISOString().slice(0, 10) + "/mytime-" +
      started.toISOString().replace(/[:.]/g, "-") + ".json.gz";
    stage = "write-r2";
    await env.MYTIME_BACKUPS.put(key, compressedBytes, {
      httpMetadata: { contentType: "application/gzip", contentDisposition: 'attachment; filename="mytime-backup.json.gz"' },
      customMetadata: {
        format: payload.format,
        createdAt: started.toISOString(),
        trigger,
        primaryRows: String(primary.tables.mytime_user_data.length),
        backupRows: String(backup.tables.mytime_user_data.length)
      }
    });
    stage = "verify-r2";
    const object = await env.MYTIME_BACKUPS.head(key);
    if (!object || object.size <= 0) throw new Error("R2 accepted the write but the verification read did not find the snapshot.");
    const primaryRevision = Math.max(0, ...primary.tables.mytime_user_data.map(row => Number(row.revision || 0)));
    const backupRevision = Math.max(0, ...backup.tables.mytime_user_data.map(row => Number(row.revision || 0)));
    let logWarning = null;
    try {
      stage = "write-backup-log";
      await ensureLog(env.MYTIME_BACKUP_DB);
      await env.MYTIME_BACKUP_DB.prepare(
        "INSERT INTO mytime_backup_log (object_key, created_at, primary_revision, backup_revision, object_bytes, status) VALUES (?, ?, ?, ?, ?, 'success')"
      ).bind(key, started.toISOString(), primaryRevision, backupRevision, object.size).run();
    } catch (error) {
      logWarning = "Snapshot is safely stored in R2, but the backup history log could not be updated.";
      console.error("myTIME backup log write failed:", String(error?.message || error).slice(0, 180));
    }
    return {
      ok: true,
      objectKey: key,
      createdAt: started.toISOString(),
      compressedBytes: object.size,
      primaryRevision,
      backupRevision,
      rowCounts: {
        primary: Object.fromEntries(TABLES.map(table => [table, primary.tables[table].length])),
        backup: Object.fromEntries(TABLES.map(table => [table, backup.tables[table].length]))
      },
      warning: logWarning
    };
  } catch (error) {
    const detail = String(error?.message || error || "Unknown error").replace(/[\r\n\t]+/g, " ").slice(0, 240);
    console.error("myTIME backup failed:", { stage, name: error?.name || "Error", message: detail });
    return { ok: false, stage, error: detail };
  }
}
export async function onRequestGet({ request, env }) {
  try {
    await requireAdmin(request);
    if (!env.MYTIME_BACKUPS || !env.MYTIME_BACKUP_DB) return json({ ok: false, error: "R2 backup storage or backup database binding is unavailable." }, 503);
    const [log, listed] = await Promise.all([
      latestLog(env.MYTIME_BACKUP_DB),
      env.MYTIME_BACKUPS.list({ limit: 1000 })
    ]);
    const objects = listed.objects || [];
    return json({
      ok: true,
      snapshotCount: objects.length,
      latestBackup: log ? {
        objectKey: log.object_key, createdAt: log.created_at,
        primaryRevision: log.primary_revision, backupRevision: log.backup_revision,
        bytes: log.object_bytes, status: log.status
      } : null,
      latestObject: objects[0] ? { key: objects[0].key, uploaded: objects[0].uploaded, size: objects[0].size } : null
    });
  } catch (error) {
    if (error instanceof Response) return error;
    const detail = String(error?.message || error || "Unknown error").replace(/[\r\n\t]+/g, " ").slice(0, 200);
    console.error("myTIME backup status error:", detail);
    return json({ ok: false, error: "Could not read backup status: " + detail }, 500);
  }
}
export async function onRequestPost({ request, env }) {
  try {
    await requireAdmin(request);
  } catch (error) {
    if (error instanceof Response) return error;
    const detail = String(error?.message || error || "Authentication failed").replace(/[\r\n\t]+/g, " ").slice(0, 180);
    console.error("myTIME backup authorization failed:", detail);
    return json({ ok: false, error: "Backup authorization failed: " + detail }, 401);
  }
  const result = await writeSnapshot(env, "manual");
  return json(result, result.ok ? 200 : 500);
}
