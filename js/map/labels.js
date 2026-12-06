// Label scale and visibility: zoom-dependent text sizes and the labels toggle.
// Reduce label sizes at low zoom levels (z1-6) to prevent oversized text on world view.
// Captures each layer's original text-size and applies a zoom-dependent scale reduction.
// Flattens into a single interpolation to avoid MapLibre's nested zoom-expression error.
const _origTextSizes = {};
const _labelScaleStops = [
  [1, 1.0],
  [4, 1.0],
  [6, 1.0],
  [8, 1.15],
  [12, 1.0],
];

function _scaledTextSize(orig) {
  // Numeric: straightforward multiply at each zoom stop
  if (typeof orig === "number") {
    const stops = _labelScaleStops.flatMap(([z, s]) => [z, Math.round(orig * s * 10) / 10]);
    return ["interpolate", ["linear"], ["zoom"], ...stops];
  }
  // Zoom-based interpolation: ["interpolate", [...], ["zoom"], z1, v1, z2, v2, ...]
  if (
    Array.isArray(orig) &&
    orig[0] === "interpolate" &&
    Array.isArray(orig[2]) &&
    orig[2][0] === "zoom"
  ) {
    const pairs = [];
    for (let i = 3; i < orig.length; i += 2) pairs.push([orig[i], orig[i + 1]]);
    // Linearly interpolate the original curve at a given zoom
    const lerp = (z) => {
      if (z <= pairs[0][0]) return pairs[0][1];
      if (z >= pairs[pairs.length - 1][0]) return pairs[pairs.length - 1][1];
      for (let i = 0; i < pairs.length - 1; i++) {
        if (z >= pairs[i][0] && z <= pairs[i + 1][0]) {
          const t = (z - pairs[i][0]) / (pairs[i + 1][0] - pairs[i][0]);
          return pairs[i][1] + t * (pairs[i + 1][1] - pairs[i][1]);
        }
      }
      return pairs[pairs.length - 1][1];
    };
    const stops = _labelScaleStops.flatMap(([z, s]) => [z, Math.round(lerp(z) * s * 10) / 10]);
    return ["interpolate", ["linear"], ["zoom"], ...stops];
  }
  // Other expression types (step, data-driven): leave unchanged to avoid errors
  return orig;
}

function applyLabelScale() {
  if (_mapStyle === "satellite" || _mapStyle === "satellite3d") return;
  const style = map.getStyle();
  if (!style?.layers) return;
  for (const layer of style.layers) {
    if (layer.id === "photo-pins-layer") continue;
    if (!layer.layout || layer.layout["text-field"] == null || layer.layout["text-field"] === "")
      continue;
    if (!_origTextSizes[layer.id]) {
      _origTextSizes[layer.id] = layer.layout["text-size"] ?? 12;
    }
    const scaled = _scaledTextSize(_origTextSizes[layer.id]);
    map.setLayoutProperty(layer.id, "text-size", scaled);
  }
}

function applyLabelVisibility() {
  if (_mapStyle === "satellite" || _mapStyle === "satellite3d") return;
  const vis = labelsVisible ? "visible" : "none";
  const style = map.getStyle();
  if (!style?.layers) return;
  for (const layer of style.layers) {
    if (layer.id === "photo-pins-layer") continue;
    if (layer.layout && layer.layout["text-field"] != null && layer.layout["text-field"] !== "") {
      map.setLayoutProperty(layer.id, "visibility", vis);
    }
  }
}
function toggleLabels() {
  labelsVisible = !labelsVisible;
  localStorage.setItem("matrix-labels", labelsVisible ? "visible" : "hidden");
  applyLabelVisibility();
  const btn = document.getElementById("labels-toggle-btn");
  if (btn) {
    btn.style.opacity = labelsVisible ? "1" : ".4";
    btn.title = labelsVisible ? "Hide labels" : "Show labels";
  }
}

// Called on a style swap so label sizes are re-captured from the new style.
function resetLabelSizes() {
  Object.keys(_origTextSizes).forEach((k) => {
    delete _origTextSizes[k];
  });
}

export { applyLabelScale, applyLabelVisibility, resetLabelSizes, toggleLabels };
