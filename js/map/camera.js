// Camera: marker-fade animation, zoom out, fit all photos.
// Fade out markers, clear them, run a map animation, then rebuild markers at the end
function animateMapClean(animFn) {
  _animatingMap = true;
  Object.values(domMarkers).forEach((m) => {
    m.getElement().style.transition = "opacity .2s ease";
    m.getElement().style.opacity = "0";
  });
  setTimeout(() => {
    Object.values(domMarkers).forEach((m) => {
      m.remove();
    });
    domMarkers = {};
    map.once("moveend", () => {
      _animatingMap = false;
      _refreshClustersNow();
    });
    animFn();
  }, 200);
}

function zoomOut() {
  if (activePopup) {
    activePopup.remove();
    activePopup = null;
  }
  animateMapClean(() => map.easeTo({ zoom: Math.max(map.getZoom() - 3, 1), duration: 1200 }));
}

function fitAll(animate = true) {
  if (activePopup) {
    activePopup.remove();
    activePopup = null;
  }
  const pts = photos.filter((p) => p.lat !== null);
  if (!pts.length) return;
  const lngs = pts.map((p) => p.lng),
    lats = pts.map((p) => p.lat);
  if (!animate) {
    if (pts.length === 1) map.jumpTo({ center: [pts[0].lng, pts[0].lat], zoom: 12 });
    else
      map.fitBounds(
        [
          [Math.min(...lngs), Math.min(...lats)],
          [Math.max(...lngs), Math.max(...lats)],
        ],
        { padding: 80, maxZoom: 12, duration: 0 },
      );
    _refreshClustersNow();
    return;
  }
  animateMapClean(() => {
    if (pts.length === 1)
      map.easeTo({ center: [pts[0].lng, pts[0].lat], zoom: 12, duration: 1400 });
    else
      map.fitBounds(
        [
          [Math.min(...lngs), Math.min(...lats)],
          [Math.max(...lngs), Math.max(...lats)],
        ],
        { padding: 80, maxZoom: 12, duration: 1400 },
      );
  });
}

export { animateMapClean, fitAll, zoomOut };
