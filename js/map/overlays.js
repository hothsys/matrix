// Map overlays: zoom/pitch/coords debug readouts and the exaggeration control.
function _initMapOverlays() {
  const mapEl = document.getElementById("map");
  const zoomEl = document.createElement("div");
  zoomEl.id = "zoom-debug";
  zoomEl.style.cssText =
    "position:absolute;bottom:24px;left:8px;background:rgba(0,0,0,.6);color:#fff;font-size:11px;padding:2px 6px;border-radius:4px;z-index:10;pointer-events:none;font-family:monospace";
  mapEl.appendChild(zoomEl);
  const pitchWrap = document.createElement("div");
  pitchWrap.id = "pitch-wrap";
  pitchWrap.style.cssText =
    "position:absolute;bottom:24px;left:70px;display:none;align-items:center;z-index:10;background:rgba(0,0,0,.6);border-radius:4px;font-family:monospace;font-size:11px;color:#fff";
  const pitchEl = document.createElement("span");
  pitchEl.id = "pitch-debug";
  pitchEl.style.cssText = "padding:2px 6px;pointer-events:none";
  const resetViewEl = document.createElement("button");
  resetViewEl.id = "reset-view-btn";
  resetViewEl.title = "Reset north";
  resetViewEl.textContent = "⊙";
  resetViewEl.style.cssText =
    "background:none;color:#fff;font-size:15px;border:none;border-left:1px solid rgba(255,255,255,.2);cursor:pointer;padding:0 6px;font-family:monospace;display:none;line-height:1";
  resetViewEl.addEventListener("click", () => {
    map.easeTo({ bearing: 0, duration: 500 });
  });
  pitchWrap.appendChild(pitchEl);
  pitchWrap.appendChild(resetViewEl);
  mapEl.appendChild(pitchWrap);
  const exaggerationEl = document.createElement("div");
  exaggerationEl.id = "exaggeration-ctrl";
  exaggerationEl.style.cssText =
    "position:absolute;bottom:24px;left:310px;background:rgba(0,0,0,.6);color:#fff;font-size:11px;padding:2px 8px;border-radius:4px;z-index:10;font-family:monospace;display:none;align-items:center;gap:6px";
  exaggerationEl.innerHTML =
    '⛰ <input type="range" id="exaggeration-slider" min="1" max="3" step="0.1" value="1.2" style="width:70px;accent-color:#fff;vertical-align:middle"> <span id="exaggeration-val">1.2×</span>';
  mapEl.appendChild(exaggerationEl);
  document.getElementById("exaggeration-slider").addEventListener("input", (e) => {
    const val = parseFloat(e.target.value);
    document.getElementById("exaggeration-val").textContent = `${val.toFixed(1)}×`;
    if (map.getTerrain()) map.setTerrain({ source: "terrain-dem", exaggeration: val });
  });
  const coordsEl = document.createElement("div");
  coordsEl.id = "coords-debug";
  coordsEl.style.cssText =
    "position:absolute;bottom:24px;right:50px;background:rgba(0,0,0,.6);color:#fff;font-size:11px;padding:2px 6px;border-radius:4px;z-index:10;pointer-events:none;font-family:monospace;display:none";
  mapEl.appendChild(coordsEl);
  map.on("mousemove", (e) => {
    coordsEl.textContent = `${e.lngLat.lat.toFixed(4)}°, ${e.lngLat.lng.toFixed(4)}°`;
    coordsEl.style.display = "";
  });
  map.getCanvas().addEventListener("mouseout", () => {
    coordsEl.style.display = "none";
  });
  const updateZoom = () => {
    zoomEl.textContent = `z${map.getZoom().toFixed(2)}`;
    const is3D = _mapStyle === "terrain3d" || _mapStyle === "satellite3d";
    if (is3D) {
      pitchWrap.style.display = "flex";
      pitchEl.textContent = `p${map.getPitch().toFixed(0)}° b${map.getBearing().toFixed(0)}°`;
      const tilted = Math.abs(map.getBearing()) > 1;
      resetViewEl.style.display = tilted ? "" : "none";
    } else {
      pitchWrap.style.display = "none";
    }
    const exCtrl = document.getElementById("exaggeration-ctrl");
    if (exCtrl) exCtrl.style.display = is3D ? "flex" : "none";
  };
  map.on("zoom", updateZoom);
  map.on("pitch", updateZoom);
  map.on("rotate", updateZoom);
  map.on("moveend", updateZoom);
  map.on("moveend", _onMapMoveForSearch);
  map.on("moveend", _onMapMoveForPrefetch);
  updateZoom();
}

export { _initMapOverlays };
