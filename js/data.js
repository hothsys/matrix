// ═══════════════════════════════════════
// INIT
// ═══════════════════════════════════════
function setLoadingStatus(msg) {
  const el = document.getElementById("map-loading-status");
  if (el) el.textContent = msg;
}

async function init() {
  // Force stale service workers to update (non-blocking)
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker
      .getRegistration()
      .then((r) => r?.update())
      .catch(() => {});
  }
  setLoadingStatus("Loading map…");
  // Start map + DB load in parallel — they're independent
  const mapReady = initMap();
  setLoadingStatus("Loading data…");
  await openDB();
  const [savedPhotos, savedAlbums] = await Promise.all([dbGetAll("photos"), dbGetAll("albums")]);
  setLoadingStatus("Loading photos…");
  await mapReady;
  photos.push(...savedPhotos);
  albums.push(...savedAlbums);
  rebuildPhotoMap();
  rebuildPhotoList();
  buildTimeline();
  rebuildAlbumList();
  updateStats();
  const dismissSpinner = () => {
    const mapLoading = document.getElementById("map-loading");
    if (mapLoading) {
      mapLoading.classList.add("done");
      setTimeout(() => mapLoading.remove(), 400);
    }
  };
  const ready = () => {
    setLoadingStatus("Placing pins…");
    // Wait one animation frame so the map is truly ready to accept images
    requestAnimationFrame(() => {
      buildClusterIndex();
      if (savedPhotos.length) {
        fitAll();
        const realCount = savedPhotos.filter((p) => !p.isEmptyPin).length;
        if (realCount)
          showToast(
            `Loaded ${realCount} photo${realCount !== 1 ? "s" : ""}${savedAlbums.length ? ` and ${savedAlbums.length} album${savedAlbums.length !== 1 ? "s" : ""}` : ""}`,
            "success",
          );
      }
      dismissSpinner();
    });
  };
  // Ensure map is truly ready — use 'idle' which fires after tiles + style are fully rendered
  setLoadingStatus("Rendering map…");
  const waitForMap = () => {
    if (map.loaded() && map.isStyleLoaded()) {
      ready();
    } else {
      map.once("idle", ready);
    }
  };
  if (map.loaded() || map.isStyleLoaded()) waitForMap();
  else map.on("load", waitForMap);
  // Safety net: force-remove spinner after 10s in case map never fires idle
  setTimeout(dismissSpinner, 10000);
  // Check if serve.py is running and auto-restore if needed (non-blocking)
  checkAutoSaveServer().then(() => checkAutoRestore());
  // Backfill country codes from restored cache (non-blocking, no API calls)
  setTimeout(() => {
    const needCC = photos.filter((p) => p.lat !== null && !p.countryCode);
    if (!needCC.length) return;
    let filled = 0;
    for (const p of needCC) {
      const key = `${p.lat.toFixed(4)}_${p.lng.toFixed(4)}`;
      if (_geoCodeCache[key]) {
        p.countryCode = _geoCodeCache[key];
        dbPut("photos", p);
        filled++;
      }
    }
    if (filled) {
      updateCountriesBar();
      scheduleAutoSave();
      buildClusterIndex();
    }
  }, 500);
  // Proactive tile caching — start after a short delay so it doesn't compete with initial load
  setTimeout(() => cacheMapTiles(), 10000);
}

// ═══════════════════════════════════════
// OFFLINE SUPPORT
// ═══════════════════════════════════════
let _isOffline = !navigator.onLine;

function updateOfflineState(offline) {
  _isOffline = offline;
  const banner = document.getElementById("offline-banner");
  if (banner) banner.classList.toggle("show", offline);
}

window.addEventListener("online", () => updateOfflineState(false));
window.addEventListener("offline", () => updateOfflineState(true));

// Register service worker (skip Safari — its SW implementation causes persistent
// tile loading failures, "Context is stopped" errors, and stale cache issues)
const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
if ("serviceWorker" in navigator && !isSafari) {
  navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .catch((err) => console.warn("SW registration failed:", err));
} else if (isSafari && navigator.serviceWorker) {
  // Unregister any existing SW in Safari to clean up stale state
  navigator.serviceWorker.getRegistrations().then((regs) =>
    regs.forEach((r) => {
      r.unregister();
    }),
  );
}

// Show offline banner on load if needed
document.addEventListener("DOMContentLoaded", () => updateOfflineState(!navigator.onLine));

init().catch(console.error);
