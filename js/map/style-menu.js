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

function setMapStyle(mode) {
  _mapStyle = mode;
  // Persist style preference (satellite/satellite3d reset to previous on reload)
  if (mode !== "satellite" && mode !== "satellite3d") localStorage.setItem("matrix-theme", mode);

  // Defer dark-map CSS class removal until pin icons are re-added with correct
  // compensation (otherwise pre-darkened images render without the CSS filter)
  const mapEl = document.getElementById("map");
  if (_mapStyle === "dark") mapEl.classList.add("dark-map");
  mapEl.classList.toggle(
    "sat-mode",
    ["satellite", "satellite3d", "terrain3d", "globe"].includes(_mapStyle),
  );

  // Labels toggle visibility
  const labelsWrap = document.getElementById("labels-toggle-wrap");
  if (labelsWrap)
    labelsWrap.style.visibility =
      _mapStyle === "satellite" || _mapStyle === "satellite3d" ? "hidden" : "visible";
  // Hide 3D buildings toggle in modes where buildings don't make sense
  const bldgWrap = document.getElementById("buildings-toggle-wrap");
  if (bldgWrap)
    bldgWrap.style.display = ["satellite", "satellite3d", "terrain3d", "globe"].includes(_mapStyle)
      ? "none"
      : "";

  _syncExportBtnState();

  // Update button label
  const labels = {
    light: "Light Map",
    enriched: "Terrain",
    dark: "Dark Map",
    satellite: "Satellite",
    satellite3d: "3D Satellite",
    terrain3d: "3D Terrain",
    globe: "Globe",
  };
  const btn = document.getElementById("tb-style-btn");
  if (btn) btn.textContent = `${labels[mode] || mode} ▾`;

  // Update active state in menu
  document.querySelectorAll(".style-menu-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.style === mode);
  });

  // Close the dropdown
  document.getElementById("style-menu").classList.remove("open");

  // Clean up terrain + projection before swapping styles so the style diff doesn't fail
  // (terrain-dem source added via map.addSource would cause a diff error if left attached)
  if (map.getTerrain()) map.setTerrain(null);
  if (map.setProjection) map.setProjection({ type: "mercator" });

  _doStyleSwap(_styleUrl());
}

export { setMapStyle, toggleStyleMenu };
