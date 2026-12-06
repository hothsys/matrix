// Map controls: labels and 3D-buildings toggle buttons, tile spinner.

import { applyLabelScale, applyLabelVisibility, toggleLabels } from "./labels.js";
import { applyExtraLayers, toggle3DBuildings } from "./layers.js";
import { normalizeDarkLabels, raiseLabelsAboveRoads } from "./style.js";
import { _applyTerrainAndProjection } from "./theme.js";

function _initMapControls() {
  normalizeDarkLabels();
  raiseLabelsAboveRoads();
  const ctrlContainer = document.querySelector(".maplibregl-ctrl-bottom-right");
  const navGroup = ctrlContainer?.querySelector(".maplibregl-ctrl-group");
  if (ctrlContainer && navGroup) {
    const wrap = document.createElement("div");
    wrap.className = "maplibregl-ctrl maplibregl-ctrl-group";
    wrap.id = "labels-toggle-wrap";
    const btn = document.createElement("button");
    btn.id = "labels-toggle-btn";
    btn.type = "button";
    btn.className = "maplibregl-ctrl-labels";
    btn.title = labelsVisible ? "Hide labels" : "Show labels";
    btn.setAttribute("aria-label", "Toggle labels");
    btn.style.opacity = labelsVisible ? "1" : ".4";
    btn.innerHTML =
      '<span style="font-size:13px;font-weight:700;line-height:29px;display:block;color:var(--text);opacity:.7;font-family:var(--font)">Aa</span>';
    btn.addEventListener("click", toggleLabels);
    wrap.appendChild(btn);
    navGroup.after(wrap);

    const bldgWrap = document.createElement("div");
    bldgWrap.className = "maplibregl-ctrl maplibregl-ctrl-group";
    bldgWrap.id = "buildings-toggle-wrap";
    const bldgBtn = document.createElement("button");
    bldgBtn.id = "tb-3d-buildings";
    bldgBtn.type = "button";
    bldgBtn.title = "3D Buildings (zoom 15+)";
    bldgBtn.setAttribute("aria-label", "Toggle 3D buildings");
    bldgBtn.style.opacity = buildings3DVisible ? "1" : ".4";
    bldgBtn.innerHTML =
      '<span style="font-size:11px;font-weight:700;line-height:29px;display:block;color:var(--text);opacity:.7;font-family:var(--font)">3D</span>';
    bldgBtn.addEventListener("click", toggle3DBuildings);
    bldgWrap.appendChild(bldgBtn);
    if (["satellite", "satellite3d", "terrain3d", "globe"].includes(_mapStyle))
      bldgWrap.style.display = "none";
    navGroup.before(bldgWrap);
  }
  applyLabelScale();
  applyLabelVisibility();
  applyExtraLayers();
  _applyTerrainAndProjection();
  const tileSpinner = document.getElementById("tile-spinner");
  map.on("dataloading", () => {
    tileSpinner?.classList.add("active");
  });
  map.on("idle", () => {
    tileSpinner?.classList.remove("active");
  });
}

export { _initMapControls };
