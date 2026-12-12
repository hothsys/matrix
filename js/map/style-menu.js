// Map style dropdown: menu toggle and style switching.

import { _styleUrl } from "./style.js";
import { _doStyleSwap, _syncExportBtnState } from "./theme.js";

function toggleStyleMenu(e) {
  e?.stopPropagation();
  const menu = document.getElementById("style-menu");
  menu.classList.toggle("open");
  // Update active indicator
  menu.querySelectorAll(".style-menu-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.style === _mapStyle);
  });
}

async function setMapStyle(mode) {
  const previousStyle = _mapStyle;
  const applyMode = (value) => {
    _mapStyle = value;
    // Persist style preference (satellite/satellite3d reset to previous on reload)
    if (value !== "satellite" && value !== "satellite3d")
      localStorage.setItem("matrix-theme", value);
  };
  applyMode(mode);

  const labels = {
    light: "Light Map",
    enriched: "Terrain",
    dark: "Dark Map",
    satellite: "Satellite",
    satellite3d: "3D Satellite",
    terrain3d: "3D Terrain",
    globe: "Globe",
  };
  const applyPresentation = (value) => {
    // Defer dark-map CSS class removal until pin icons are re-added with correct
    // compensation (otherwise pre-darkened images render without the CSS filter)
    const mapEl = document.getElementById("map");
    if (value === "dark") mapEl.classList.add("dark-map");
    mapEl.classList.toggle(
      "sat-mode",
      ["satellite", "satellite3d", "terrain3d", "globe"].includes(value),
    );

    // Labels toggle visibility
    const labelsWrap = document.getElementById("labels-toggle-wrap");
    if (labelsWrap)
      labelsWrap.style.visibility =
        value === "satellite" || value === "satellite3d" ? "hidden" : "visible";
    // Hide 3D buildings toggle in modes where buildings don't make sense
    const bldgWrap = document.getElementById("buildings-toggle-wrap");
    if (bldgWrap)
      bldgWrap.style.display = ["satellite", "satellite3d", "terrain3d", "globe"].includes(value)
        ? "none"
        : "";

    _syncExportBtnState();

    const btn = document.getElementById("tb-style-btn");
    if (btn) btn.textContent = `${labels[value] || value} ▾`;
    document.querySelectorAll(".style-menu-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.style === value);
    });
  };
  applyPresentation(mode);
  document.getElementById("style-menu").classList.remove("open");

  try {
    await _doStyleSwap(_styleUrl());
  } catch (err) {
    // A failed style swap must not leave the UI claiming the new mode while the
    // old style is still on the canvas. Restore the last working mode and surface it.
    console.error("[style] style swap failed; staying on", previousStyle, err);
    applyMode(previousStyle);
    applyPresentation(previousStyle);
    return;
  }

  // Clean up terrain + projection before swapping styles so the style diff doesn't fail
  // (terrain-dem source added via map.addSource would cause a diff error if left attached)
  const cleanupTerrain = () => {
    if (map.getTerrain()) map.setTerrain(null);
    if (map.setProjection) map.setProjection({ type: "mercator" });
  };
  if (map.isStyleLoaded()) cleanupTerrain();
  else map.once("idle", cleanupTerrain);
}

export { setMapStyle, toggleStyleMenu };
