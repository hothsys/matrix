// Extra layers: vivid parks, aeroway, mountain peaks, 3D buildings, pin layers.
// Apply vivid parks, airport runways, mountain peaks, and optional 3D buildings
function applyExtraLayers() {
  const hasOmt = map.getSource?.("openmaptiles");
  if (!hasOmt || ["satellite", "satellite3d", "globe"].includes(_mapStyle)) return;

  // Vivid park fill — more saturated green over the base park layer
  if (!map.getLayer("matrix-park-vivid")) {
    map.addLayer(
      {
        id: "matrix-park-vivid",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "park",
        minzoom: 5,
        paint: {
          "fill-color": "#5aab5a",
          "fill-opacity": ["interpolate", ["linear"], ["zoom"], 5, 0.08, 12, 0.18],
        },
      },
      "park_outline",
    );
  }

  // Airport runway & taxiway fill — visible from zoom 9+
  if (!map.getLayer("matrix-aeroway-fill")) {
    map.addLayer(
      {
        id: "matrix-aeroway-fill",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "aeroway",
        minzoom: 9,
        filter: ["match", ["geometry-type"], ["Polygon", "MultiPolygon"], true, false],
        paint: {
          "fill-color": "#d8d4cb",
          "fill-opacity": 0.6,
        },
      },
      "aeroway_fill",
    );
  }
  if (!map.getLayer("matrix-aeroway-runway")) {
    map.addLayer({
      id: "matrix-aeroway-runway",
      type: "line",
      source: "openmaptiles",
      "source-layer": "aeroway",
      minzoom: 10,
      filter: ["==", ["get", "class"], "runway"],
      paint: {
        "line-color": "#c8c4bb",
        "line-width": ["interpolate", ["exponential", 1.2], ["zoom"], 10, 1, 18, 12],
      },
    });
  }

  // Mountain peak labels — shows summit names at zoom 10+
  if (!map.getLayer("matrix-mountain-peaks")) {
    map.addLayer({
      id: "matrix-mountain-peaks",
      type: "symbol",
      source: "openmaptiles",
      "source-layer": "poi",
      minzoom: 10,
      filter: ["==", ["get", "class"], "mountain"],
      layout: {
        "text-field": ["coalesce", ["get", "name_en"], ["get", "name"]],
        "text-font": ["Noto Sans Bold"],
        "text-size": 11,
        "text-anchor": "top",
        "text-offset": [0, 0.5],
        "icon-image": "mountain_11",
        "icon-size": 0.8,
        "icon-allow-overlap": false,
        "text-allow-overlap": false,
      },
      paint: {
        "text-color": _mapStyle === "dark" ? "#a0b8c0" : "#5a7a8a",
        "text-halo-color": _mapStyle === "dark" ? "#1a2530" : "#ffffff",
        "text-halo-width": 1.5,
      },
    });
  }

  // 3D buildings — only when toggled on, zoom 15+
  apply3DBuildings();
}

function apply3DBuildings() {
  if (!map.getSource?.("openmaptiles")) return;
  const noBuildings = ["satellite", "satellite3d", "terrain3d", "globe"];
  const shouldShow = buildings3DVisible && !noBuildings.includes(_mapStyle);
  // Toggle the style's native fill-extrusion layers (OpenFreeMap styles include 3D buildings)
  const styleLayers = map.getStyle()?.layers || [];
  const nativeExtrusions = styleLayers.filter(
    (l) => l.type === "fill-extrusion" && l.id !== "matrix-buildings-3d",
  );
  if (nativeExtrusions.length) {
    const vis = shouldShow ? "visible" : "none";
    nativeExtrusions.forEach((l) => {
      map.setLayoutProperty(l.id, "visibility", vis);
    });
  } else if (shouldShow && !map.getLayer("matrix-buildings-3d")) {
    // Style lacks native 3D buildings — add custom layer (e.g. dark mode)
    const firstSymbol = styleLayers.find((l) => l.type === "symbol");
    map.addLayer(
      {
        id: "matrix-buildings-3d",
        type: "fill-extrusion",
        source: "openmaptiles",
        "source-layer": "building",
        minzoom: 15,
        paint: {
          "fill-extrusion-color": _mapStyle === "dark" ? "#2a2e3a" : "#d9d6d0",
          "fill-extrusion-height": ["get", "render_height"],
          "fill-extrusion-base": ["get", "render_min_height"],
          "fill-extrusion-opacity": 0.75,
        },
      },
      firstSymbol?.id,
    );
  } else if (!shouldShow && map.getLayer("matrix-buildings-3d")) {
    map.removeLayer("matrix-buildings-3d");
  }
  const btn = document.getElementById("tb-3d-buildings");
  if (btn) btn.style.opacity = buildings3DVisible ? "1" : ".4";
}

function toggle3DBuildings() {
  buildings3DVisible = !buildings3DVisible;
  localStorage.setItem("matrix-3d-buildings", buildings3DVisible ? "visible" : "hidden");
  apply3DBuildings();
}

function addPinLayers() {
  if (!map.getSource("photo-pins")) {
    map.addSource("photo-pins", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getLayer("photo-pins-layer")) {
    map.addLayer({
      id: "photo-pins-layer",
      type: "symbol",
      source: "photo-pins",
      layout: {
        "icon-image": ["get", "iconId"],
        "icon-size": 1,
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "icon-anchor": "center",
      },
    });
  }
  // Click handler for canvas-rendered pins
  map.on("click", "photo-pins-layer", (e) => {
    if (!e.features?.length) return;
    const f = e.features[0];
    const lat = parseFloat(f.properties.lat);
    const lng = parseFloat(f.properties.lng);
    if (Number.isNaN(lat) || Number.isNaN(lng)) return;
    e.originalEvent.stopPropagation();
    if (_playbackActive) {
      stopPlayback();
      return;
    }
    try {
      openPinPopup(lat, lng);
    } catch (err) {
      console.error(err);
    }
    const isEmpty = f.properties.iconId === "pin-empty";
    if (!isEmpty) {
      // Zoom in by at most 4 levels from current zoom, capped at 14
      // Prevents a jarring jump from low zoom levels (e.g. zoom 3 → 14)
      const targetZoom = Math.min(Math.max(map.getZoom(), map.getZoom() + 4), 14);
      const needsZoom = map.getZoom() < targetZoom;
      const dist = Math.hypot(map.getCenter().lng - lng, map.getCenter().lat - lat);
      const alreadyThere = dist < 0.005 && !needsZoom;
      if (!alreadyThere) {
        // In 3D Terrain (pitched view), offset the focal point downward in screen space
        // so the pin appears in the visible ground area rather than drifting off-screen
        const pitchOffset =
          _mapStyle === "terrain3d" || _mapStyle === "satellite3d"
            ? [0, Math.round(map.transform?.height * 0.15 || 100)]
            : [0, 0];
        map.flyTo({
          center: [lng, lat],
          zoom: targetZoom,
          speed: 0.8,
          curve: 1.0,
          essential: true,
          offset: pitchOffset,
          easing: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
        });
      }
    }
  });
  map.on("mouseenter", "photo-pins-layer", () => {
    map.getCanvas().style.cursor = "pointer";
  });
  map.on("mouseleave", "photo-pins-layer", () => {
    map.getCanvas().style.cursor = "";
  });
}

export { addPinLayers, apply3DBuildings, applyExtraLayers, toggle3DBuildings };
