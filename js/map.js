// Entry point for the map modules (hothsys/matrix #58).
// The concern modules are ES modules; this entry puts the names the remaining
// classic scripts and the inline handlers in index.html use as globals back on
// window, so the rest of the app keeps working unchanged.
import { fitAll, zoomOut } from "./map/camera.js";
import { initMap } from "./map/init.js";
import { _styleUrl, STYLE_DARK } from "./map/style.js";
import { setMapStyle, toggleStyleMenu } from "./map/style-menu.js";

window.initMap = initMap;
window.fitAll = fitAll;
window.zoomOut = zoomOut;
window.setMapStyle = setMapStyle;
window.toggleStyleMenu = toggleStyleMenu;
window._styleUrl = _styleUrl;
window.STYLE_DARK = STYLE_DARK;
