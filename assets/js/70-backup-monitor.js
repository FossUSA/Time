(() => {
  const $ = (id) => document.getElementById(id);
  const last = $("mytimeBackupLast");
  const count = $("mytimeBackupCount");
  const status = $("mytimeBackupStatus");
  const run = $("mytimeBackupNow");
  const refresh = $("mytimeBackupRefresh");
  if (!last || !count || !status || !run || !refresh) return;
  const fmt = (value) => {
    if (!value) return "Not yet run";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
  };
  async function load() {
    status.textContent = "Checking backup service…";
    try {
      const response = await fetch("/api/backups", { credentials: "same-origin", cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not load backup status.");
      last.textContent = fmt(data.latestBackup?.createdAt || data.latestObject?.uploaded);
      count.textContent = String(data.snapshotCount ?? 0);
      status.textContent = data.latestBackup
        ? "Backup service connected. Latest snapshot: " + data.latestBackup.objectKey
        : "Backup service connected. No R2 snapshot has been created yet.";
    } catch (error) {
      last.textContent = "Unavailable";
      count.textContent = "—";
      status.textContent = error.message || "Backup status could not be loaded.";
    }
  }
  run.addEventListener("click", async () => {
    run.disabled = true;
    run.textContent = "Creating backup…";
    status.textContent = "Reading both D1 databases and writing a compressed snapshot to R2…";
    try {
      const response = await fetch("/api/backups", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "backup-now" })
      });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "Backup failed.");
      status.textContent = "Backup completed successfully: " + data.objectKey;
      await load();
    } catch (error) {
      status.textContent = error.message || "Backup failed.";
    } finally {
      run.disabled = false;
      run.textContent = "Run backup now";
    }
  });
  refresh.addEventListener("click", load);
  load();
})();