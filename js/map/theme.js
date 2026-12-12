// Theme (light/dark/satellite/3D/globe): style init, swapping, terrain and projection.

import { applyLabelScale, applyLabelVisibility, resetLabelSizes } from "./labels.js";
import { addPinLayers, applyExtraLayers } from "./layers.js";
import {
  _patchStyleBoundaries,
  _patchStyleWater,
  normalizeDarkLabels,
  raiseLabelsAboveRoads,
} from "./style.js";

function initTheme() {
  const stored = localStorage.getItem("matrix-theme");
  if (stored && ["dark", "light", "enriched", "terrain3d", "globe"].includes(stored)) {
    _mapStyle = stored;
  } else {
    _mapStyle = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  applyTheme();
}
function _syncExportBtnState() {
  const exportBtn = document.getElementById("tb-export-video");
  if (exportBtn) {
    exportBtn.disabled = _mapStyle === "globe";
    exportBtn.title =
      _mapStyle === "globe"
        ? "Export Video is not available in Globe mode"
        : "Export trip animation as video";
  }
}

function applyTheme() {
  document.getElementById("map")?.classList.toggle("dark-map", _mapStyle === "dark");
  _tileTemplatesCache = null;
  const btn = document.getElementById("tb-style-btn");
  const labels = {
    light: "Light Map",
    enriched: "Terrain",
    dark: "Dark Map",
    satellite: "Satellite",
    satellite3d: "3D Satellite",
    terrain3d: "3D Terrain",
    globe: "Globe",
  };
  if (btn) btn.textContent = `${labels[_mapStyle] || _mapStyle} ▾`;
  document.querySelectorAll(".style-menu-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.style === _mapStyle);
  });
  _syncExportBtnState();
}
// Cache fetched style JSONs so switching between styles is instant after the first load
const _styleJsonCache = {};

// Shared helper: swap MapLibre style with pre-fetched + patched JSON.
// Caches raw style JSON by URL so repeat switches skip the network entirely.
async function _doStyleSwap(style) {
  const go = async () => {
    resetLabelSizes();
    let styleObj;
    if (typeof style === "string") {
      // Use cached style JSON if available, otherwise fetch and cache
      if (_styleJsonCache[style]) {
        styleObj = JSON.parse(JSON.stringify(_styleJsonCache[style]));
      } else {
        try {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 5000);
          const r = await fetch(style, { signal: ac.signal });
          clearTimeout(timer);
          const json = await r.json();
          _styleJsonCache[style] = json;
          styleObj = JSON.parse(JSON.stringify(json));
        } catch (_) {
          styleObj = style;
        }
      }
    } else {
      styleObj = JSON.parse(JSON.stringify(style));
    }
    if (typeof styleObj === "object") {
      _patchStyleWater(styleObj);
      _patchStyleBoundaries(styleObj);
    }
    map.setStyle(styleObj);
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      _pinIconsAdded.clear();
      if (!map.getSource("photo-pins")) addPinLayers();
      normalizeDarkLabels();
      raiseLabelsAboveRoads();
      applyLabelScale();
      applyLabelVisibility();
      applyExtraLayers();
      // Re-add pin icons from pixel cache (fast) and refresh clusters
      // without rebuilding the Supercluster index (unchanged)
      // Update dark-map CSS class after pin icons are re-added with correct compensation
      document.getElementById("map")?.classList.toggle("dark-map", _mapStyle === "dark");
      // Apply terrain + projection BEFORE refreshing clusters so markers
      // are positioned under the correct projection (globe vs mercator)
      _applyTerrainAndProjection();
      if (scIndex) {
        const pinned = photos.filter((p) => p.lat !== null);
        const seen = new Set();
        pinned.forEach((p) => {
          const k = locKey(p);
          if (seen.has(k)) return;
          seen.add(k);
          ensurePinIcon(p);
        });
        Object.values(domMarkers).forEach((m) => {
          m.remove();
        });
        domMarkers = {};
        _refreshClustersNow();
      } else {
        buildClusterIndex();
      }
    };
    map.once("styledata", () => setTimeout(restore, 100));
    setTimeout(restore, 600);
  };
  go();
}

function _applyTerrainAndProjection() {
  const is3D = _mapStyle === "terrain3d" || _mapStyle === "satellite3d";
  const isGlobe = _mapStyle === "globe";

  // Set projection FIRST — before any camera moves — so easeTo never runs under the wrong projection
  if (map.setProjection) {
    // Add atmospheric fog for depth perception in 3D modes
    if (map.setFog) {
      map.setFog({
        color: "white",
        "high-color": "#add8e6",
        "horizon-blend": 0.3,
        atmosphere: 0.5,
      });
    }
    map.setProjection({ type: isGlobe ? "globe" : "mercator" });
  }

  // Terrain — AWS Terrain Tiles (free, no API key, terrarium encoding)
  if (is3D) {
    // Use separate sources for terrain mesh and hillshade to improve rendering quality
    if (!map.getSource("terrain-dem")) {
      map.addSource("terrain-dem", {
        type: "raster-dem",
        tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
        tileSize: 512,
        maxzoom: 15,
        encoding: "terrarium",
      });
    }
    if (!map.getSource("hillshade-dem")) {
      map.addSource("hillshade-dem", {
        type: "raster-dem",
        tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
        tileSize: 512,
        maxzoom: 15,
        encoding: "terrarium",
      });
    }
    const sliderEl = document.getElementById("exaggeration-slider");
    const exaggeration = sliderEl ? parseFloat(sliderEl.value) : 1.2;
    map.setTerrain({ source: "terrain-dem", exaggeration });
    map.setPaintProperty("terrain-dem", "raster-blur", 3);
    // Add sky layer for atmospheric background in 3D
    if (map.getLayer("sky") === undefined) {
      map.addLayer({
        id: "sky",
        type: "sky",
        paint: {
          "sky-type": "gradient",
          "sky-gradient": [
            "interpolate",
            ["linear"],
            ["sky-radial-progress"],
            0,
            "rgba(255,255,255,0)",
            0.5,
            "#87cefa",
            1,
            "#4682b4",
          ],
        },
      });
    }
    if (_mapStyle !== "satellite3d" && !map.getLayer("terrain-hillshade")) {
      // Insert below the first road/label layer so hillshading shows through
      const firstSymbol = map
        .getStyle()
        .layers.find((l) => l.type === "line" || l.type === "symbol");
      map.addLayer(
        {
          id: "terrain-hillshade",
          type: "hillshade",
          source: "hillshade-dem",
          paint: {
            "hillshade-exaggeration": 1.0,
            "hillshade-illumination-direction": 270,
            "hillshade-illumination-anchor": "viewport",
            "hillshade-shadow-color": "#1a2a35",
            "hillshade-highlight-color": "#f0f4f8",
            "hillshade-accent-color": "#2d4a5a",
          },
        },
        firstSymbol?.id,
      );
      // Add 3D building extrusion if OpenMapTiles source is present
      if (map.getSource("openmaptiles") && !map.getLayer("3d-buildings")) {
        map.addLayer(
          {
            id: "3d-buildings",
            source: "openmaptiles",
            "source-layer": "building",
            type: "fill-extrusion",
            minzoom: 15,
            paint: {
              "fill-extrusion-color": "#ddd",
              "fill-extrusion-height": ["get", "height"],
              "fill-extrusion-base": ["get", "min_height"],
              "fill-extrusion-opacity": 0.6,
            },
          },
          "terrain-hillshade",
        );
      }
    }
    map.easeTo({ pitch: 50, bearing: 0, duration: 800 });
  } else {
    if (map.getTerrain()) map.setTerrain(null);
    if (map.getLayer("terrain-hillshade")) map.removeLayer("terrain-hillshade");
    // setStyle does not remove runtime-added DEM sources. Remove them once the
    // style is loaded, after terrain/hillshade are detached, so a later 3D style
    // starts with fresh sources.
    const removeDemSources = () => {
      if (map.getSource("terrain-dem")) map.removeSource("terrain-dem");
      if (map.getSource("hillshade-dem")) map.removeSource("hillshade-dem");
    };
    if (map.isStyleLoaded()) removeDemSources();
    else map.once("idle", removeDemSources);
    if (isGlobe) {
      map.setMinZoom(1);
      map.flyTo({ center: [0, 0], zoom: 2, pitch: 0, bearing: 0, duration: 800 });
    } else {
      map.setMinZoom(-2);
      map.jumpTo({ pitch: 0, bearing: 0 });
    }
  }
}

function seedStyleJsonCache(url, json) {
  _styleJsonCache[url] = json;
}

export {
  _applyTerrainAndProjection,
  _doStyleSwap,
  _syncExportBtnState,
  applyTheme,
  initTheme,
  seedStyleJsonCache,
};
