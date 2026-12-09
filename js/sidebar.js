// ═══════════════════════════════════════
// SIDEBAR TABS
// ═══════════════════════════════════════
function switchSideTab(tab) {
  document.querySelectorAll(".stab").forEach((b, i) => {
    b.classList.toggle("active", ["photos", "timeline", "albums"][i] === tab);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.remove("active");
  });
  document.getElementById(`tab-${tab}`).classList.add("active");
}

// STATS
// ═══════════════════════════════════════
function updateStats() {
  const real = photos.filter((p) => !p.isEmptyPin);
  document.getElementById("stat-photos").textContent = real.length;
  document.getElementById("stat-pinned").textContent = real.filter((p) => p.lat !== null).length;
  document.getElementById("stat-albums").textContent = albums.length;
  updateCountriesBar();
}


// ═══════════════════════════════════════
// COUNTRIES BAR
// ═══════════════════════════════════════
function applyCountryCode(cacheKey, photosAtLoc) {
  const cc = _geoCodeCache[cacheKey];
  if (!cc) return;
  let changed = false;
  for (const p of photosAtLoc) {
    if (p.countryCode !== cc) {
      p.countryCode = cc;
      dbPut("photos", p);
      changed = true;
    }
  }
  if (changed) {
    updateCountriesBar();
    scheduleAutoSave();
  }
}

const _countryNames = new Intl.DisplayNames(["en"], { type: "region" });
function countryName(code) {
  try {
    return _countryNames.of(code);
  } catch {
    return code;
  }
}

function updateCountriesBar() {
  const bar = document.getElementById("countries-bar");
  const flagsEl = document.getElementById("countries-flags");
  // Build map of country code → earliest photo date (for chronological ordering)
  const earliest = {};
  photos.forEach((p) => {
    if (!p.countryCode) return;
    const key = photoSortKey(p);
    if (!earliest[p.countryCode] || key < earliest[p.countryCode]) earliest[p.countryCode] = key;
  });
  const codes = Object.keys(earliest);
  if (!codes.length) {
    bar.style.display = "none";
    flagsEl.innerHTML = "";
    return;
  }
  const sorted = codes.sort((a, b) =>
    earliest[a] < earliest[b] ? -1 : earliest[a] > earliest[b] ? 1 : 0,
  );
  const hasPhotos = new Set(
    photos
      .filter((p) => p.countryCode && p.lat !== null && !p.isEmptyPin)
      .map((p) => p.countryCode),
  );
  flagsEl.innerHTML = sorted
    .map(
      (c) =>
        `<span data-name="${esc(countryName(c))}" data-cc="${c}"${hasPhotos.has(c) ? " data-has-photos" : ""}>${countryFlag(c)}</span>`,
    )
    .join(" ");
  bar.style.display = "block";
  const labelEl = document.querySelector("#countries-bar .cb-label");
  labelEl.textContent =
    sorted.length === 1 ? "1 Country Visited" : `${sorted.length} Countries Visited`;
  // Show/hide toggle if flags overflow 2 rows
  const toggle = document.getElementById("countries-toggle");
  requestAnimationFrame(() => {
    const isOverflowing = flagsEl.scrollHeight > flagsEl.clientHeight + 2;
    toggle.style.display =
      isOverflowing || !flagsEl.classList.contains("collapsed") ? "block" : "none";
    if (toggle.style.display === "block") {
      toggle.classList.toggle("expanded", !flagsEl.classList.contains("collapsed"));
    }
  });
}

function toggleCountriesBar() {
  const flagsEl = document.getElementById("countries-flags");
  const toggle = document.getElementById("countries-toggle");
  const collapsed = flagsEl.classList.contains("collapsed");
  if (collapsed) {
    // Expand: set max-height to actual content height for smooth animation
    flagsEl.style.maxHeight = `${flagsEl.scrollHeight}px`;
    flagsEl.classList.remove("collapsed");
    toggle.classList.add("expanded");
    // After transition, remove inline max-height so it can grow if flags change
    setTimeout(() => {
      flagsEl.style.maxHeight = "";
    }, 300);
  } else {
    // Collapse: set current height first, then animate to collapsed height
    flagsEl.style.maxHeight = `${flagsEl.scrollHeight}px`;
    requestAnimationFrame(() => {
      flagsEl.classList.add("collapsed");
      flagsEl.style.maxHeight = "";
      toggle.classList.remove("expanded");
    });
  }
}
// Country flag hover → show name in status bar
(() => {
  const flagsEl = document.getElementById("countries-flags");
  const statusEl = document.getElementById("cb-status");
  flagsEl.addEventListener("mouseover", (e) => {
    const span = e.target.closest("span[data-name]");
    if (span) {
      statusEl.textContent = span.dataset.name;
      statusEl.style.opacity = "1";
    }
  });
  flagsEl.addEventListener("mouseleave", () => {
    statusEl.textContent = "\u00a0";
    statusEl.style.opacity = ".5";
  });
  flagsEl.addEventListener("click", (e) => {
    const span = e.target.closest("span[data-cc]");
    if (span) toggleCountryStrip(span.dataset.cc);
  });
})();

// ═══════════════════════════════════════
// COUNTRY FILM STRIP
// ═══════════════════════════════════════
let _stripCountry = null;

function toggleCountryStrip(cc) {
  if (_stripCountry === cc) {
    closeCountryStrip();
    return;
  }
  openCountryStrip(cc);
}

function openCountryStrip(cc) {
  const strip = document.getElementById("country-strip");
  const photosEl = document.getElementById("country-strip-photos");
  const labelEl = document.getElementById("country-strip-label");

  const countryPhotos = photos
    .filter((p) => p.countryCode === cc && p.lat !== null && !p.isEmptyPin)
    .sort((a, b) => (photoSortKey(a) < photoSortKey(b) ? -1 : 1));

  if (!countryPhotos.length) return;

  _stripCountry = cc;
  labelEl.innerHTML = `<span class="strip-flag">${countryFlag(cc)}</span>${esc(countryName(cc))}`;
  photosEl.innerHTML = "";

  const ids = countryPhotos.map((p) => p.id);
  countryPhotos.forEach((p, i) => {
    const img = document.createElement("img");
    img.className = "strip-thumb";
    img.src = p.thumbUrl;
    img.alt = p.placeName || p.name || "";
    img.loading = "lazy";
    img.addEventListener("click", () => {
      lbIds = ids;
      lbIdx = i;
      showLbPhoto();
      document.getElementById("lightbox").classList.add("open");
    });
    photosEl.appendChild(img);
  });

  strip.classList.add("open");
}

function closeCountryStrip() {
  _stripCountry = null;
  document.getElementById("country-strip").classList.remove("open");
}

// ═══════════════════════════════════════
// SIDEBAR TOGGLE
// ═══════════════════════════════════════
document.getElementById("sidebar-toggle").addEventListener("click", () => {
  const sb = document.getElementById("sidebar");
  sb.classList.toggle("collapsed");
  document.getElementById("sidebar-toggle").innerHTML = sb.classList.contains("collapsed")
    ? "&#8250;"
    : "&#8249;";
  setTimeout(() => map.resize(), 320);
});

// ═══════════════════════════════════════
// SETTINGS MENU
// ═══════════════════════════════════════
function toggleSettingsMenu(e) {
  e?.stopPropagation();
  const dd = document.getElementById("settings-dropdown");
  dd.classList.toggle("open");
  updateAutoSaveIndicator();
  if (dd.classList.contains("open")) updateCacheSizeStatus();
}
