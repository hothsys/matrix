// Service worker cache routing (#145). Runs sw.js in a VM, no browser needed.
const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../sw.js"), "utf8");

function load() {
  const sandbox = {
    URL,
    atob,
    console: { log() {}, warn() {} },
    self: { location: new URL("https://matrix.test/sw.js"), addEventListener() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
}

test.describe("service worker routing", () => {
  const sw = load();

  test("matches the real hosts", () => {
    expect(sw.isNominatim("https://nominatim.openstreetmap.org/search?q=x")).toBe(true);
    expect(sw.isFontFile("https://fonts.gstatic.com/s/a.woff2")).toBe(true);
    expect(sw.isFontFile("https://matrix.test/vendor/fonts/a.woff2")).toBe(true);
    expect(sw.isTileRequest("https://tiles.openfreemap.org/planet/1/2/3")).toBe(true);
    expect(sw.isTileRequest("https://tiles.maps.eox.at/wmts/1/2/3.jpg")).toBe(true);
    expect(sw.isTileRequest("https://tiles.openfreemap.org/fonts/a/0-255.pbf?v=1")).toBe(true);
  });

  test("ignores a host name that only appears in the path or query", () => {
    for (const host of [
      "nominatim.openstreetmap.org",
      "fonts.gstatic.com",
      "tiles.maps.eox.at",
      "tiles.openfreemap.org/planet/",
    ]) {
      for (const url of [`https://other.test/${host}`, `https://other.test/?u=${host}`]) {
        expect(sw.isNominatim(url), url).toBe(false);
        expect(sw.isFontFile(url), url).toBe(false);
        expect(sw.isTileRequest(url), url).toBe(false);
      }
    }
    expect(sw.isNominatim("https://nominatim.openstreetmap.org.other.test/")).toBe(false);
    expect(sw.isFontFile("https://other.test/vendor/fonts/a.woff2")).toBe(false);
  });

  test("keeps style JSON out of the tile cache", () => {
    expect(sw.isTileRequest("https://tiles.openfreemap.org/styles/liberty")).toBe(false);
  });
});
