function updateCacheSizeStatus() {
  fetch("/api/tiles/size")
    .then((r) => r.json())
    .then((d) => {
      const mb = (d.bytes / (1024 * 1024)).toFixed(0);
      const el = document.getElementById("cache-size-status");
      if (el) el.textContent = `${mb} MB used (${d.limitMB} MB limit)`;
    })
    .catch(() => {});
}
document.addEventListener("click", (e) => {
  if (!e.target.closest(".settings-btn") && !e.target.closest(".settings-dropdown")) {
    document.getElementById("settings-dropdown").classList.remove("open");
  }
  if (!e.target.closest("#map-style-wrap")) {
    document.getElementById("style-menu").classList.remove("open");
  }
});

// ═══════════════════════════════════════
// ═══════════════════════════════════════
// EMPTY MAP CACHE
// ═══════════════════════════════════════
async function emptyTileCache() {
  document.getElementById("settings-dropdown").classList.remove("open");
  // Confirm before wiping — this deletes all cached tiles from the matrix-tiles directory
  if (
    !confirm(
      "Are you sure you want to empty the map tile cache?\n\nThis will delete all cached tiles in the 'matrix-tiles' directory. Tiles will be re-downloaded as you browse.",
    )
  )
    return;
  try {
    const r = await fetch("/api/tiles/clear", { method: "DELETE" });
    const d = await r.json();
    if (d.ok) {
      // Also flush the SW Cache API (L1) so stale tiles aren't served from browser cache
      const cacheNames = await caches.keys();
      const tileCacheName = cacheNames.find((n) => n.endsWith("-tiles"));
      if (tileCacheName) await caches.delete(tileCacheName);
      showToast(
        `Map cache cleared — ${d.removed} file${d.removed !== 1 ? "s" : ""} removed`,
        "success",
      );
      updateCacheSizeStatus();
    } else {
      showToast("Failed to clear map cache", "error");
    }
  } catch {
    showToast("Cache clear failed — is serve.py running?", "error");
  }
}

// ─── Proactive tile caching ───
function lon2tile(lon, z) {
  return Math.floor(((lon + 180) / 360) * (1 << z));
}
function lat2tile(lat, z) {
  const r = Math.PI / 180;
  return Math.floor(
    ((1 - Math.log(Math.tan(lat * r) + 1 / Math.cos(lat * r)) / Math.PI) / 2) * (1 << z),
  );
}

// Shared helper: fetch tile URL templates from the map style
let _tileTemplatesCache = null;
async function getTileTemplates() {
  if (_tileTemplatesCache) return _tileTemplatesCache;
  // Tile templates come from vector styles — satellite uses raster so fall back to the last vector style
  const url = _mapStyle === "satellite" ? STYLE_DARK : _styleUrl();
  const styleResp = await fetch(url);
  if (!styleResp.ok) return [];
  const style = await styleResp.json();
  const templates = [];
  for (const src of Object.values(style.sources || {})) {
    if (src.tiles) {
      templates.push(...src.tiles);
    } else if (src.url) {
      try {
        const tjResp = await fetch(src.url);
        if (tjResp.ok) {
          const tj = await tjResp.json();
          if (tj.tiles) templates.push(...tj.tiles);
        }
      } catch {}
    }
  }
  _tileTemplatesCache = templates.filter((t) => !t.includes("natural_earth"));
  return _tileTemplatesCache;
}

// Fetch with timeout — prevents Safari from hanging on stalled connections
function fetchTile(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { mode: "cors", signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Build tile URLs for a set of locations at given zoom levels
function buildTileUrls(templates, locations, zooms, radiusFn) {
  const urls = [];
  const seen = new Set();
  for (const loc of locations) {
    for (const z of zooms) {
      const cx = lon2tile(loc.lng, z);
      const cy = lat2tile(loc.lat, z);
      const max = 1 << z;
      const r = radiusFn ? radiusFn(z) : 1;
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          const x = cx + dx,
            y = cy + dy;
          if (x < 0 || x >= max || y < 0 || y >= max) continue;
          for (const tmpl of templates) {
            const url = tmpl.replace("{z}", z).replace("{x}", x).replace("{y}", y);
            if (!seen.has(url)) {
              seen.add(url);
              urls.push(url);
            }
          }
        }
      }
    }
  }
  return urls;
}

async function cacheMapTiles() {
  if (_isOffline) return;
  // SW must be active to intercept fetches — without it, direct fetches hit CORS errors
  const reg = await navigator.serviceWorker?.ready;
  if (!reg?.active) return;
  try {
    const templates = await getTileTemplates();
    if (!templates.length) return;

    const tileUrls = [];

    // World view: zoom 0–3
    for (const tmpl of templates) {
      for (let z = 0; z <= 3; z++) {
        const max = 1 << z;
        for (let x = 0; x < max; x++) {
          for (let y = 0; y < max; y++) {
            tileUrls.push(tmpl.replace("{z}", z).replace("{x}", x).replace("{y}", y));
          }
        }
      }
    }

    // Pinned photo locations: more zoom levels, wider radius at high zoom
    const pinned = photos.filter((p) => p.lat !== null);
    const seen = new Set();
    const locs = pinned.filter((p) => {
      const k = locKey(p);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const pinUrls = buildTileUrls(templates, locs, [4, 6, 8, 10, 12, 14], (z) => (z >= 10 ? 2 : 1));
    tileUrls.push(...pinUrls);

    // Skip tiles already in the SW cache
    const cacheNames = await caches.keys();
    const tileCacheName = cacheNames.find((n) => n.endsWith("-tiles"));
    const swCache = tileCacheName ? await caches.open(tileCacheName) : null;
    const uncached = [];
    for (const url of tileUrls) {
      if (!swCache || !(await swCache.match(url))) uncached.push(url);
    }
    if (!uncached.length) return;

    // Fetch tiles — SW intercepts and caches via local server disk proxy
    // SW semaphores handle concurrency limiting
    let fetched = 0;
    const BATCH = 4;
    for (let i = 0; i < uncached.length; i += BATCH) {
      if (_isOffline) break;
      while (_mapBusy || (map && !map.areTilesLoaded()))
        await new Promise((r) => setTimeout(r, 500));
      const batch = uncached.slice(i, i + BATCH);
      await Promise.all(
        batch.map((url) =>
          fetchTile(url)
            .then(() => fetched++)
            .catch(() => {}),
        ),
      );
      await new Promise((r) => setTimeout(r, 100));
    }
    if (fetched)
      console.log(
        `Tile cache: prefetched ${fetched} tiles (${uncached.length} needed, ${tileUrls.length - uncached.length} already cached)`,
      );
  } catch (e) {
    console.warn("Tile cache prefetch failed:", e);
  }
}

// Event-driven tile caching: debounced, triggered when pins are added/moved
let _tileCacheDebounce = null;
function triggerTileCache() {
  clearTimeout(_tileCacheDebounce);
  _tileCacheDebounce = setTimeout(() => cacheMapTiles(), 5000);
}
