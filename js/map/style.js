// Style patching: style URLs, dark-label fixes, and pre-setStyle JSON patches.
function _styleUrl() {
  if (_mapStyle === "satellite" || _mapStyle === "satellite3d") return STYLE_SAT;
  if (_mapStyle === "dark") return STYLE_DARK;
  return STYLE_STREET; // light, enriched, terrain3d, globe all use Liberty as base
}
const STYLE_STREET = "https://tiles.openfreemap.org/styles/liberty";
const STYLE_DARK = "https://tiles.openfreemap.org/styles/dark";
const STYLE_SAT = {
  version: 8,
  sources: {
    sat: {
      type: "raster",
      tiles: [
        "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg",
      ],
      tileSize: 256,
      maxzoom: 18,
    },
  },
  layers: [
    {
      id: "sat",
      type: "raster",
      source: "sat",
      paint: {
        "raster-fade-duration": 0,
        "raster-saturation": 0.15,
        "raster-contrast": 0.08,
        "raster-brightness-max": 0.95,
      },
    },
  ],
};
function normalizeDarkLabels() {
  // Dark style uses uppercase + regular weight on all place labels.
  // Override to match Liberty style: title case and bold font.
  const layers = [
    "place_country_major",
    "place_country_minor",
    "place_country_other",
    "place_city",
    "place_city_large",
    "place_state",
    "place_town",
    "place_village",
    "place_suburb",
  ];
  // Country layers also need size overrides to match Liberty
  const sizeOverrides = {
    place_country_major: ["interpolate", ["linear"], ["zoom"], 1, 9, 4, 17],
    place_country_minor: ["interpolate", ["linear"], ["zoom"], 2, 9, 5, 17],
    place_country_other: ["interpolate", ["linear"], ["zoom"], 3, 9, 7, 17],
  };
  // Dark labels are normalized only for the Dark Map style. Applying the
  // same Bold font/size overrides after switching to Liberty-based styles
  // corrupts their native labels, so this routine is Dark-only.
  if (_mapStyle !== "dark") return;
  for (const id of layers) {
    if (!map.getLayer(id)) continue;
    map.setLayoutProperty(id, "text-transform", "none");
    map.setLayoutProperty(id, "text-font", ["Noto Sans Bold"]);
    if (sizeOverrides[id]) map.setLayoutProperty(id, "text-size", sizeOverrides[id]);
  }
  // Hide state boundaries (country boundaries patched in _patchStyleBoundaries)
  if (map.getLayer("boundary_state")) map.setLayoutProperty("boundary_state", "visibility", "none");
  // Shrink non-Latin country labels (e.g. Arabic, Cyrillic) to 70% of the Latin label size.
  // Both styles use concat(latin, "\n", nonlatin) — replace with format() for per-segment scaling.
  const countryLayers = [
    "place_country_major",
    "place_country_minor",
    "place_country_other",
    "label_country_1",
    "label_country_2",
    "label_country_3",
  ];
  const fmt = [
    "format",
    [
      "case",
      ["has", "name:nonlatin"],
      ["get", "name:latin"],
      ["coalesce", ["get", "name_en"], ["get", "name"]],
    ],
    {},
    ["case", ["has", "name:nonlatin"], ["concat", "\n", ["get", "name:nonlatin"]], ""],
    { "font-scale": 0.7 },
  ];
  for (const id of countryLayers) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "text-field", fmt);
  }
}

// Move all symbol (label) layers above road/line layers so text isn't hidden behind streets.
function raiseLabelsAboveRoads() {
  const style = map.getStyle();
  if (!style?.layers) return;
  const symbolIds = style.layers
    .filter((l) => l.type === "symbol" && l.id !== "photo-pins-layer")
    .map((l) => l.id);
  for (const id of symbolIds) {
    try {
      map.moveLayer(id);
    } catch (_) {}
  }
  // Ensure photo pins are always on top
  if (map.getLayer("photo-pins-layer")) {
    try {
      map.moveLayer("photo-pins-layer");
    } catch (_) {}
  }
}

// Patch a style JSON before setStyle() so water customizations render from the first frame.
// - Removes text halo from water labels
// Patch dark style boundary layers: show non-maritime country boundaries with subtle color.
// Must be done pre-setStyle so the filter applies from the first frame.
function _patchStyleBoundaries(styleObj) {
  if (_mapStyle !== "dark" || !styleObj || !styleObj.layers) return;
  for (const layer of styleObj.layers) {
    if (layer.id === "boundary_country_z0-4" || layer.id === "boundary_country_z5-") {
      // Exclude maritime boundaries (coastline outlines)
      const noMaritime = ["!=", ["get", "maritime"], 1];
      if (Array.isArray(layer.filter) && layer.filter[0] === "all") {
        layer.filter.push(noMaritime);
      } else if (layer.filter) {
        layer.filter = ["all", layer.filter, noMaritime];
      } else {
        layer.filter = noMaritime;
      }
      if (!layer.paint) layer.paint = {};
      layer.paint["line-color"] = "rgba(140,160,190,0.28)";
    }
  }
}

// - Sets water label color (darker blue for light, readable blue for dark)
// - Adds missing ocean point label layer to dark style
// - Sets ocean fill color for light mode
function _patchStyleWater(styleObj) {
  if (!styleObj?.layers) return styleObj;
  // Remove unsupported layer types that cause MapLibre v5 validation errors
  styleObj.layers = styleObj.layers.filter((l) => l.type !== "sky");
  if (styleObj.sky) delete styleObj.sky;
  if (styleObj.terrain) delete styleObj.terrain;
  // Strip natural-earth terrain raster in Light Map (not enriched) to speed up rendering
  if (_mapStyle === "light") {
    styleObj.layers = styleObj.layers.filter((l) => l.id !== "natural_earth");
    if (styleObj.sources) delete styleObj.sources.ne2_shaded;
  }
  // Apple Maps Dark palette — neutral dark land, distinctly blue water.
  // Colors pre-compensated for canvas filter brightness(1.8) contrast(0.9).
  if (_mapStyle === "dark") {
    const waterColor = "#17212b";
    for (const layer of styleObj.layers) {
      if (!layer.paint) layer.paint = {};
      if (layer.type === "fill" && /^water/.test(layer.id)) {
        layer.paint["fill-color"] = waterColor;
      }
    }
    // Coastline glow — subtle blue edge where water meets land
    const waterIdx = styleObj.layers.findIndex((l) => l.id === "water");
    if (waterIdx !== -1) {
      styleObj.layers.splice(waterIdx + 1, 0, {
        id: "water-glow",
        type: "line",
        source: "openmaptiles",
        "source-layer": "water",
        filter: [
          "all",
          ["match", ["geometry-type"], ["MultiPolygon", "Polygon"], true, false],
          ["!=", ["get", "brunnel"], "tunnel"],
        ],
        paint: {
          "line-color": "#1a3a5c",
          "line-width": ["interpolate", ["linear"], ["zoom"], 0, 2, 6, 3.5, 12, 5],
          "line-blur": ["interpolate", ["linear"], ["zoom"], 0, 3, 6, 6, 12, 10],
          "line-opacity": 0.8,
        },
      });
    }
  }
  const color = _mapStyle === "dark" ? "#6a9fd8" : "#2c5f8a";
  let hasPointLabel = false;
  for (const layer of styleObj.layers) {
    if (layer.type === "symbol" && layer.id.startsWith("water_name")) {
      if (!layer.paint) layer.paint = {};
      layer.paint["text-halo-width"] = 0;
      delete layer.paint["text-halo-color"];
      layer.paint["text-color"] = color;
      if (layer.id === "water_name_point_label") hasPointLabel = true;
    }
  }
  // Hide major city labels at zoom 10+ so they don't mislead when right-clicking returns a sub-area
  const cityLayers = ["place_city", "place_city_large", "label_city", "label_city_capital"];
  // Show state/province labels only at zoom 2.5+
  const stateLayers = ["place_state", "label_state"];
  for (const layer of styleObj.layers) {
    if (cityLayers.includes(layer.id)) {
      layer.maxzoom = 10;
    }
    if (stateLayers.includes(layer.id)) {
      layer.minzoom = 2.5;
    }
  }

  // Dark style lacks a point-based water label layer — add one for ocean names
  // Guard on openmaptiles source existing (satellite style uses a different source)
  if (_mapStyle === "dark" && !hasPointLabel && styleObj.sources?.openmaptiles) {
    const insertIdx = styleObj.layers.findIndex((l) => l.id === "water_name");
    const pointLayer = {
      id: "water_name_point_label",
      type: "symbol",
      source: "openmaptiles",
      "source-layer": "water_name",
      filter: ["match", ["geometry-type"], ["MultiPoint", "Point"], true, false],
      layout: {
        "text-field": [
          "case",
          ["has", "name:nonlatin"],
          ["concat", ["get", "name:latin"], "\n", ["get", "name:nonlatin"]],
          ["coalesce", ["get", "name_en"], ["get", "name"]],
        ],
        "text-font": ["Noto Sans Italic"],
        "text-letter-spacing": 0.2,
        "text-max-width": 5,
        "text-size": ["interpolate", ["linear"], ["zoom"], 0, 10, 8, 14],
      },
      paint: { "text-color": color, "text-halo-width": 0 },
    };
    if (insertIdx !== -1) styleObj.layers.splice(insertIdx + 1, 0, pointLayer);
    else styleObj.layers.push(pointLayer);
  }

  // Add labels for oceans missing from OpenMapTiles vector tiles.
  // Guard on glyphs URL existing — satellite style has no font support.
  if (!styleObj.glyphs) return styleObj;
  const missingOceans = [
    { name: "Indian Ocean", coords: [73, -20] },
    { name: "Arctic Ocean", coords: [0, 80] },
  ];
  styleObj.sources["missing-oceans"] = {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: missingOceans.map((o) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: o.coords },
        properties: { name: o.name, name_en: o.name },
      })),
    },
  };
  styleObj.layers.push({
    id: "missing_ocean_labels",
    type: "symbol",
    source: "missing-oceans",
    layout: {
      "text-field": ["get", "name_en"],
      "text-font": ["Noto Sans Italic"],
      "text-letter-spacing": 0.2,
      "text-max-width": 5,
      "text-size": ["interpolate", ["linear"], ["zoom"], 0, 10, 8, 14],
    },
    paint: { "text-color": color, "text-halo-width": 0 },
  });

  return styleObj;
}

export {
  _patchStyleBoundaries,
  _patchStyleWater,
  _styleUrl,
  normalizeDarkLabels,
  raiseLabelsAboveRoads,
  STYLE_DARK,
  STYLE_SAT,
  STYLE_STREET,
};
