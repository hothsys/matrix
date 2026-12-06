// Map init: fetch and patch the style, create the MapLibre map, wire handlers.

import { _initMapControls } from "./controls.js";
import { addPinLayers } from "./layers.js";
import { _initMapOverlays } from "./overlays.js";
import {
  _patchStyleBoundaries,
  _patchStyleWater,
  _styleUrl,
  STYLE_DARK,
  STYLE_STREET,
} from "./style.js";
import { initTheme, seedStyleJsonCache } from "./theme.js";

async function initMap() {
  initTheme();
  // Fetch and patch style JSON before creating the map to prevent halo flash
  const styleUrl = _styleUrl();
  let initStyle;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    const r = await fetch(styleUrl, { signal: ac.signal });
    clearTimeout(timer);
    const json = await r.json();
    seedStyleJsonCache(styleUrl, json); // seed cache so first style switch is instant
    initStyle = JSON.parse(JSON.stringify(json));
    _patchStyleWater(initStyle);
    _patchStyleBoundaries(initStyle);
  } catch (_) {
    initStyle = styleUrl;
  }
  // Pre-warm the other style into cache so the first switch is instant
  const otherUrl = styleUrl === STYLE_DARK ? STYLE_STREET : STYLE_DARK;
  fetch(otherUrl)
    .then((r) => r.json())
    .then((j) => {
      seedStyleJsonCache(otherUrl, j);
    })
    .catch(() => {});
  map = new maplibregl.Map({
    container: "map",
    style: initStyle,
    center: [0, 20],
    zoom: 1.8,
    attributionControl: false,
    maxTileCacheSize: 200,
    canvasContextAttributes: { preserveDrawingBuffer: true },
  });
  // Suppress non-critical style validation errors (sky/terrain-dem references in
  // unpatched style JSON when the pre-fetch falls back to URL loading)
  const _suppressedErrors = /sky|terrain-dem|non-existing layer|same source.*hillshade/i;
  map.on("error", (e) => {
    const msg = e.error?.message || e.message || "";
    if (!_suppressedErrors.test(msg)) console.error("MapLibre error:", msg);
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  // Recover from WebGL context loss (Safari loses context after sleep or memory pressure)
  const canvas = map.getCanvas();
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault(); // allow context to be restored
    console.warn("WebGL context lost — waiting for restore");
  });
  canvas.addEventListener("webglcontextrestored", () => {
    console.log("WebGL context restored — reinitializing map");
    map.triggerRepaint();
  });
  // Safety net: if map is still blank after 8 seconds, show a reload prompt
  setTimeout(() => {
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl || gl.isContextLost()) {
      console.warn("Map canvas has no WebGL context — prompting reload");
      showToast("Map failed to load — please refresh the page", "error");
    }
  }, 8000);
  // Provide a transparent 1x1 placeholder for any missing sprite images (e.g. POI icons)
  map.on("styleimagemissing", (e) => {
    if (!map.hasImage(e.id)) {
      map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) });
    }
  });
  map.on("load", () => {
    addPinLayers();
    map.on("moveend", refreshClusters);
    _initMapOverlays();
    _initMapControls();
  });
  map.on("movestart", () => {
    _mapBusy = true;
  });
  map.on("moveend", () => {
    _mapBusy = false;
  });

  // Right-click on map to pin a location
  map.on("contextmenu", async (e) => {
    try {
      e.preventDefault();
      // Detect water vs land early — water clicks are allowed at any zoom,
      // Water clicks allowed at any zoom; land clicks require zoom >= 5.
      // Satellite/terrain3d/globe have no vector layers for water detection.
      const allHits = map.queryRenderedFeatures(e.point);
      const noVectorLayers = ["satellite", "satellite3d", "terrain3d", "globe"].includes(_mapStyle);
      const isWater =
        !noVectorLayers &&
        allHits.some((f) => f.layer.type === "fill" && /^(water|ocean)/.test(f.layer.id));
      // If style is mid-transition (queryRenderedFeatures returns nothing), treat as land
      if (!isWater && map.getZoom() < 5) return;
      const { lng, lat } = e.lngLat;
      // Close any existing popups
      if (activePopup) {
        activePopup.remove();
        activePopup = null;
      }
      if (destMarkerObj) {
        destMarkerObj.marker.remove();
        if (destMarkerObj.popup) destMarkerObj.popup.remove();
        destMarkerObj = null;
      }

      // Show loading popup
      const loadingPopup = new maplibregl.Popup({
        maxWidth: "240px",
        closeButton: true,
        anchor: "left",
        offset: 20,
      })
        .setLngLat([lng, lat])
        .setHTML(
          `<div class="dest-popup"><div class="dest-popup-name">Looking up location...</div></div>`,
        )
        .addTo(map);

      let clickedLabel = null;
      let labelCoords = null; // use feature's own coordinates for geocoding when a label is clicked
      if (isWater) {
        // On water: search a wider area for water name labels (the label text
        // may not be exactly at the click point)
        const r = 80;
        const box = [
          [e.point.x - r, e.point.y - r],
          [e.point.x + r, e.point.y + r],
        ];
        const waterHits = map.queryRenderedFeatures(box);
        for (const f of waterHits) {
          if (f.layer.type !== "symbol") continue;
          if (!/water|ocean/.test(f.layer.id)) continue;
          const n = f.properties.name_en || f.properties["name:latin"] || f.properties.name;
          if (n) {
            clickedLabel = n;
            break;
          }
        }
      } else {
        // On land: prefer any place/POI label the user clicked on directly,
        // skip roads, water, and our own pin layer.
        for (const f of allHits) {
          if (f.layer.type !== "symbol") continue;
          const id = f.layer.id;
          if (id === "photo-pins-layer") continue;
          if (/^(road|highway|water|ferry|aeroway|boundary)/.test(id)) continue;
          const n = f.properties.name_en || f.properties["name:latin"] || f.properties.name;
          if (n) {
            clickedLabel = n;
            // Use the feature's actual coordinates for reverse geocode — the click
            // point may be offset from the city center (e.g. Dubrovnik near Bosnia border)
            const geom = f.geometry;
            if (geom && geom.type === "Point") {
              labelCoords = { lng: geom.coordinates[0], lat: geom.coordinates[1] };
            }
            break;
          }
        }
      }

      // Reverse geocode using label's own coordinates when available (more accurate
      // for border cities like Dubrovnik), otherwise fall back to click point
      const geoLat = labelCoords ? labelCoords.lat : lat;
      const geoLng = labelCoords ? labelCoords.lng : lng;
      const geoName = await reverseGeocode(geoLat, geoLng);
      const cacheKey = `${geoLat.toFixed(4)}_${geoLng.toFixed(4)}`;
      const placeName = clickedLabel || geoName || `${lat.toFixed(4)}°, ${lng.toFixed(4)}°`;
      const country = _geoCountryCache[cacheKey] || "";

      loadingPopup.remove();

      // Elevation — only in 3D Terrain mode
      let elevationStr = "";
      if (_mapStyle === "terrain3d" || _mapStyle === "satellite3d") {
        try {
          const elev = map.queryTerrainElevation([lng, lat]);
          if (elev !== null && elev !== undefined) {
            elevationStr = `${Math.round(elev).toLocaleString()}m`;
          }
        } catch {
          // Elevation error when zoom exceeds source maxzoom — ignore
        }
      }

      // Create dest marker + confirmation popup
      const el = document.createElement("div");
      el.className = "dest-pin-el";
      el.innerHTML = '<div class="dest-pin-el-inner">📍</div>';
      const marker = new maplibregl.Marker({ element: el, anchor: "top-left", offset: [-14, -28] })
        .setLngLat([lng, lat])
        .addTo(map);
      marker.getElement().addEventListener("click", (ev) => {
        ev.stopPropagation();
        reopenDestPopup();
      });

      const displayName = country && country !== placeName ? `${placeName}, ${country}` : placeName;
      const popup = new maplibregl.Popup({ maxWidth: "240px", closeButton: true, offset: 30 })
        .setLngLat([lng, lat])
        .setHTML(
          `<div class="dest-popup"><div class="dest-popup-name">${esc(displayName)}</div>${elevationStr ? `<div class="dest-popup-detail">⛰ ${elevationStr} elevation</div>` : ""}<button class="dest-popup-btn" onclick="openPinPickerAt(${lat},${lng})">＋ Add photos to this location</button><button class="dest-popup-btn" onclick="pinEmptyLocation(${lat},${lng})">📌 Pin this location</button><div class="dest-popup-coords">${lat.toFixed(3)}, ${lng.toFixed(3)}</div></div>`,
        )
        .addTo(map);
      popup.on("close", () => {
        if (destMarkerObj) {
          destMarkerObj.marker.remove();
          destMarkerObj = null;
        }
      });

      destMarkerObj = { marker, popup };
    } catch (err) {
      console.error("[right-click] ERROR in handler:", err);
    }
  });

  // Window-level capture handler — fires before anything else can intercept.
  window.addEventListener(
    "click",
    (e) => {
      const wrapper = e.target.closest?.(".pin-el");
      if (!wrapper?.dataset.lat) return;
      const lat = parseFloat(wrapper.dataset.lat);
      const lng = parseFloat(wrapper.dataset.lng);
      if (Number.isNaN(lat) || Number.isNaN(lng)) return;
      try {
        openPinPopup(lat, lng);
      } catch (err) {
        console.error(err);
      }
      const k = locKey({ lat, lng });
      const isEmpty = photos.filter((p) => locKey(p) === k).every((p) => p.isEmptyPin);
      if (!isEmpty) {
        const targetZoom = Math.max(map.getZoom(), 14);
        const dist = Math.hypot(map.getCenter().lng - lng, map.getCenter().lat - lat);
        const alreadyThere = dist < 0.005 && map.getZoom() >= 13;
        if (!alreadyThere)
          map.flyTo({ center: [lng, lat], zoom: targetZoom, duration: 1200, offset: [0, 150] });
      }
    },
    true,
  ); // capture phase at window level — nothing can intercept before this
}

// Ctrl+Shift+D to trigger demo
// Ctrl+Shift+G to trigger globe rotation demo
// See js/demo.js for implementations

export { initMap };
