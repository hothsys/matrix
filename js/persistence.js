// ═══════════════════════════════════════
// GZIP COMPRESS / DECOMPRESS (for backup files)
// ═══════════════════════════════════════
async function _compressGzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).blob();
}
async function _decompressGzip(blob) {
  const stream = blob.stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

// ═══════════════════════════════════════
// EXPORT DATA
// ═══════════════════════════════════════
function exportData() {
  document.getElementById("settings-dropdown").classList.remove("open");
  if (!photos.length && !albums.length) {
    showToast("No data to export", "error");
    return;
  }
  const realPhotos = photos.filter((p) => !p.isEmptyPin);
  const emptyCount = photos.length - realPhotos.length;
  if (realPhotos.length === 0) {
    showToast("No photos to export — only empty pins found", "error");
    return;
  }
  if (emptyCount > 0)
    showToast(
      `Exporting ${realPhotos.length} photo${realPhotos.length !== 1 ? "s" : ""} (${emptyCount} empty pin${emptyCount !== 1 ? "s" : ""} excluded)`,
      "info",
    );
  showProg(true);
  updProg(5, "Preparing data...");
  // Defer the heavy work so the progress bar renders immediately
  setTimeout(() => _doExport(), 50);
}
async function _doExport() {
  // Filter out empty pins; ensure dataUrl is a file path (not base64) for export.
  // After the IndexedDB refactor, dataUrl is already a path for most photos.
  // For any un-migrated photos still holding base64, convert to path.
  const exportPhotos = photos
    .filter((p) => !p.isEmptyPin)
    .map((p) => {
      if (p.dataUrl?.startsWith("data:")) {
        const { dataUrl, ...rest } = p;
        const ext = dataUrl.match(/data:image\/(\w+)/)?.[1] === "png" ? "png" : "jpg";
        return { ...rest, dataUrl: `matrix-photos/${p.id}.${ext}` };
      }
      return { ...p };
    });
  const payload = {
    version: 1,
    exportedAt: Date.now(),
    photos: exportPhotos,
    albums,
    geoCodeCache: { ..._geoCodeCache },
    geoCountryCache: { ..._geoCountryCache },
  };
  const json = JSON.stringify(payload);
  // Compress with gzip in chunks so we can report real progress
  const encoder = new TextEncoder();
  const totalBytes = json.length;
  const chunkSize = 256 * 1024;
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const compressed = [];
  const readAll = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      compressed.push(value);
    }
  })();
  let written = 0;
  for (let i = 0; i < totalBytes; i += chunkSize) {
    await writer.write(encoder.encode(json.slice(i, i + chunkSize)));
    written = Math.min(i + chunkSize, totalBytes);
    updProg(
      10 + Math.round((written / totalBytes) * 85),
      `Compressing... ${Math.round((written / totalBytes) * 100)}%`,
    );
  }
  await writer.close();
  await readAll;
  const blob = new Blob(compressed);
  updProg(100, "Done");
  await new Promise((r) => setTimeout(r, 2000));
  showProg(false);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const d = new Date();
  a.href = url;
  a.download = `matrix-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.json.gz`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  const emptyPins = photos.filter((p) => p.isEmptyPin).length;
  const realPhotos = photos.length - emptyPins;
  const parts = [`${realPhotos} photo${realPhotos !== 1 ? "s" : ""}`];
  if (emptyPins) parts.push(`${emptyPins} empty pin${emptyPins !== 1 ? "s" : ""}`);
  parts.push(`${albums.length} album${albums.length !== 1 ? "s" : ""}`);
  showToast(`Exported ${parts.join(", ")}`, "success");
}

// ═══════════════════════════════════════
// IMPORT DATA
// ═══════════════════════════════════════
const _importInput = document.createElement("input");
_importInput.type = "file";
_importInput.accept = ".json,.json.gz,.gz";
_importInput.style.display = "none";
document.body.appendChild(_importInput);
_importInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  _importInput.value = "";
  if (!file) return;
  try {
    // Support both gzipped (.json.gz) and plain JSON (.json) backups
    let text;
    if (file.name.endsWith(".gz")) {
      text = await _decompressGzip(file);
    } else {
      text = await file.text();
    }
    const data = JSON.parse(text);
    if (!Array.isArray(data.photos) || !Array.isArray(data.albums)) {
      showToast("Invalid backup file — missing photos or albums", "error");
      return;
    }
    const totalPhotos = data.photos.length;
    const pinnedPhotos = data.photos.filter((p) => p.lat !== null).length;
    const totalAlbums = data.albums.length;
    const summary = `Import summary:\n• ${totalPhotos} photo${totalPhotos !== 1 ? "s" : ""} (${pinnedPhotos} pinned)\n• ${totalAlbums} album${totalAlbums !== 1 ? "s" : ""}\n\nProceed with import?`;
    if (!confirm(summary)) return;
    await doImport(data);
  } catch (err) {
    showToast("Failed to read backup file", "error");
    console.error("Import error:", err);
  }
});

function importData() {
  document.getElementById("settings-dropdown").classList.remove("open");
  _importInput.click();
}

function replaceBackupStores(data) {
  return writeBackupStores(data, true);
}

// One transaction over both stores, so a failed import stores nothing
function writeBackupStores(data, replace) {
  // Check record keys before scheduling any writes; the transaction also
  // rolls back both stores if an actual write fails (e.g. a duplicate key).
  for (const records of [data.photos, data.albums]) {
    for (const record of records) indexedDB.cmp(record?.id, record?.id);
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["photos", "albums"], "readwrite");
    let writeError;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(writeError || tx.error || new Error("Backup write aborted"));
    try {
      for (const name of ["photos", "albums"]) {
        const store = tx.objectStore(name);
        if (replace) store.clear();
        for (const record of data[name]) {
          if (replace) store.add(record);
          else store.put(record);
        }
      }
    } catch (err) {
      writeError = err;
      tx.abort();
    }
  });
}

async function doImport(data) {
  const hasExisting = photos.length > 0 || albums.length > 0;
  let mode = "replace";
  if (hasExisting) {
    mode = prompt(
      'You have existing data.\nType "merge" to add new items only, or "replace" to overwrite everything.\n\n(merge / replace)',
      "merge",
    );
    if (!mode) return;
    mode = mode.trim().toLowerCase();
    if (mode !== "merge" && mode !== "replace") {
      showToast("Import cancelled", "error");
      return;
    }
  }

  let addedPhotos = 0,
    addedAlbums = 0,
    skippedPhotos = 0,
    skippedAlbums = 0;

  if (mode === "replace") {
    try {
      // Both stores are replaced atomically. No in-memory change or redraw
      // happens until IndexedDB confirms the whole backup was stored.
      await replaceBackupStores(data);
    } catch (err) {
      showToast("Backup was not imported. Your existing library is unchanged.", "error");
      console.error("Replace import failed:", err);
      return;
    }
    photos.length = 0;
    albums.length = 0;
    for (const photo of data.photos) photos.push(photo);
    for (const album of data.albums) albums.push(album);
    addedPhotos = data.photos.length;
    addedAlbums = data.albums.length;
  } else {
    // Merge — skip duplicates by _dk for photos, id for albums
    const newPhotos = [];
    for (const p of data.photos) {
      const same = (x) => x._dk === p._dk || x.id === p.id;
      if (photos.some(same) || newPhotos.some(same)) {
        skippedPhotos++;
        continue;
      }
      newPhotos.push(p);
      addedPhotos++;
    }
    const newAlbums = [];
    for (const a of data.albums) {
      const same = (x) => x.id === a.id;
      if (albums.some(same) || newAlbums.some(same)) {
        skippedAlbums++;
        continue;
      }
      newAlbums.push(a);
      addedAlbums++;
    }
    try {
      // Memory is updated only once IndexedDB confirms both stores
      await writeBackupStores({ photos: newPhotos, albums: newAlbums }, false);
    } catch (err) {
      showToast("Backup was not imported. Your existing library is unchanged.", "error");
      console.error("Merge import failed:", err);
      return;
    }
    photos.push(...newPhotos);
    albums.push(...newAlbums);
  }

  // Restore geo caches if present in the imported data
  if (data.geoCodeCache) Object.assign(_geoCodeCache, data.geoCodeCache);
  if (data.geoCountryCache) Object.assign(_geoCountryCache, data.geoCountryCache);
  refreshAll({ albums: true });
  if (photos.filter((p) => p.lat !== null).length) fitAll();
  const msg =
    `Imported ${addedPhotos} photos, ${addedAlbums} albums` +
    (skippedPhotos || skippedAlbums ? ` (${skippedPhotos + skippedAlbums} skipped)` : "");
  showToast(msg, "success");
}

// ═══════════════════════════════════════
// HTTP AUTO-SAVE (works in all browsers via serve.py)
// ═══════════════════════════════════════
let _autoSaveAvailable = false;
let _autoSaveTimer = null;
let _autoSaveInFlight = false;
let _autoSaveQueued = false;
let _autoSaveFailed = false;
const _savedPhotoDisk = new Set(); // track which photo IDs have been uploaded to disk

async function checkAutoSaveServer() {
  try {
    await fetch("/api/data", { method: "GET" });
    _autoSaveAvailable = true;
  } catch {
    _autoSaveAvailable = false;
  }
  updateAutoSaveIndicator();
}

function updateAutoSaveIndicator() {
  const menuStatus = document.getElementById("autosave-menu-status");
  if (_autoSaveFailed) {
    if (menuStatus) menuStatus.textContent = "Backup not updated. Will retry on the next save.";
  } else if (_autoSaveAvailable) {
    if (menuStatus) menuStatus.textContent = "Active — saving to matrix-data.json";
  } else {
    if (menuStatus) menuStatus.textContent = "Run serve.py to enable";
  }
}

async function autoSave() {
  if (!_autoSaveAvailable) return;
  // Never overlap saves: queue one follow-up so the latest state lands last
  // and a late older save cannot overwrite it.
  if (_autoSaveInFlight) {
    _autoSaveQueued = true;
    return;
  }
  _autoSaveInFlight = true;
  try {
    do {
      _autoSaveQueued = false;
      await autoSaveOnce();
    } while (_autoSaveQueued && _autoSaveAvailable);
  } finally {
    _autoSaveInFlight = false;
  }
}

async function autoSaveOnce() {
  try {
    // Wait for every upload before returning, even when one fails. Otherwise
    // a queued save could retry files from the previous save still in flight.
    const snapshot = photos.slice();
    const uploads = snapshot.filter((p) => !_savedPhotoDisk.has(p.id) && !p.isEmptyPin);
    const outcomes = await Promise.allSettled(uploads.map((p) => uploadPhotoFile(p)));
    const failure = outcomes.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;

    // Build metadata only for the same photos whose uploads were checked.
    const metaPhotos = snapshot.map((p) => {
      if (p.isEmptyPin) return { ...p }; // empty pins have no image files
      return {
        ...p,
        dataUrl: photoDiskPath(p, p.dataUrl, ""),
        thumbUrl: photoDiskPath(p, p.thumbUrl, "_thumb"),
      };
    });
    const payload = {
      version: 2,
      exportedAt: Date.now(),
      photos: metaPhotos,
      albums,
      geoCodeCache: { ..._geoCodeCache },
      geoCountryCache: { ..._geoCountryCache },
    };
    const r = await fetch("/api/data", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!r.ok) throw new Error(`Backup write failed (${r.status})`);
    _autoSaveFailed = false;
    updateAutoSaveIndicator();
  } catch (err) {
    console.warn("Auto-save failed:", err);
    if (!_autoSaveFailed) showToast("Backup not updated. Will retry on the next save.", "error");
    _autoSaveFailed = true;
    updateAutoSaveIndicator();
  }
}

function scheduleAutoSave() {
  if (!_autoSaveAvailable) return;
  clearTimeout(_autoSaveTimer);
  _autoSaveTimer = setTimeout(autoSave, 2000);
}

async function checkAutoRestore() {
  if (!_autoSaveAvailable) return;

  try {
    const r = await fetch("/api/data");
    if (!r.ok) return;
    const data = await r.json();

    // Always restore geo caches from auto-save (they're not in IndexedDB)
    if (data.geoCodeCache) Object.assign(_geoCodeCache, data.geoCodeCache);
    if (data.geoCountryCache) Object.assign(_geoCountryCache, data.geoCountryCache);
    if (Object.keys(_geoCodeCache).length) updateCountriesBar();

    // Check if disk backup has photos not in IndexedDB
    if (photos.length > 0) {
      // Apply country codes from restored cache to photos that are missing them
      let ccFilled = 0;
      for (const p of photos) {
        if (p.lat !== null && !p.countryCode) {
          const key = `${p.lat.toFixed(4)}_${p.lng.toFixed(4)}`;
          if (_geoCodeCache[key]) {
            p.countryCode = _geoCodeCache[key];
            dbPut("photos", p);
            ccFilled++;
          }
        }
      }
      if (ccFilled) {
        updateCountriesBar();
        buildClusterIndex();
      }
      // Skip re-uploading photos already on disk, and save the ones that aren't
      await markPhotosOnDisk(photos);
      if (photos.some((p) => !_savedPhotoDisk.has(p.id))) scheduleAutoSave();

      // Sync: check if disk has photos missing from this browser
      if (Array.isArray(data.photos) && data.photos.length) {
        const localIds = new Set(photos.map((p) => p.id));
        const missing = data.photos.filter((p) => !localIds.has(p.id));
        if (missing.length) {
          const msg = `Found ${missing.length} photo${missing.length !== 1 ? "s" : ""} on disk not in this browser.\nSync from disk backup?`;
          if (confirm(msg)) {
            showToast("Syncing photos from disk...", "success");
            for (const p of missing) {
              const photo = { ...p };
              if (data.version >= 2) {
                if (photo.dataUrl && !photo.dataUrl.startsWith("data:")) {
                  photo.dataUrl = await fetchAsDataUrl(`/${photo.dataUrl}`);
                }
                if (photo.thumbUrl && !photo.thumbUrl.startsWith("data:")) {
                  photo.thumbUrl = await fetchAsDataUrl(`/${photo.thumbUrl}`);
                }
              }
              photos.push(photo);
              await dbPut("photos", photo);
              _savedPhotoDisk.add(photo.id);
            }
            // Sync albums too
            if (Array.isArray(data.albums)) {
              const localAlbumIds = new Set(albums.map((a) => a.id));
              for (const a of data.albums) {
                if (!localAlbumIds.has(a.id)) {
                  albums.push(a);
                  await dbPut("albums", a);
                }
              }
            }
            refreshAll({ albums: true });
            showToast(
              `Synced ${missing.length} photo${missing.length !== 1 ? "s" : ""}`,
              "success",
            );
          }
        }
      }
      return;
    }

    if (!Array.isArray(data.photos) || !data.photos.length) return;
    if (
      confirm(
        `Found backup with ${data.photos.length} photos and ${data.albums.length} albums.\nRestore from auto-save?`,
      )
    ) {
      // Convert file paths back to base64 data URLs for IndexedDB
      if (data.version >= 2) {
        showToast("Restoring photos from disk...", "info");
        const converted = [];
        for (const p of data.photos) {
          const photo = { ...p };
          if (photo.dataUrl && !photo.dataUrl.startsWith("data:")) {
            photo.dataUrl = await fetchAsDataUrl(`/${photo.dataUrl}`);
          }
          if (photo.thumbUrl && !photo.thumbUrl.startsWith("data:")) {
            photo.thumbUrl = await fetchAsDataUrl(`/${photo.thumbUrl}`);
          }
          converted.push(photo);
        }
        data.photos = converted;
      }
      await doImport(data);
      // Mark all restored photos as already on disk
      data.photos.forEach((p) => {
        _savedPhotoDisk.add(p.id);
      });
    }
  } catch {
    // No backup or can't read — fine
  }
}
