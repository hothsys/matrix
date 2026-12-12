const { test, expect } = require("@playwright/test");
const { setupApp, uploadTestPhotos, clearState } = require("../helpers/test-setup");

// Regression for #111: Safari can report a fractional devicePixelRatio
// (display scaling or browser zoom). Pin icon geometry was 30 * dpr without
// rounding, so the canvas backing store (integer pixels) and the MapLibre
// image metadata (fractional width/height) disagreed and addImage threw
// RangeError: mismatched image size, killing the pin click path.

test.describe("Safari Fractional DPR Pin Icons", () => {
  test.use({ deviceScaleFactor: 1.5873 });

  test.beforeEach(async ({ page }) => {
    await setupApp(page);
    await clearState(page);
  });

  test("pin icons use integer pixels and pin click opens the popup", async ({ page }) => {
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await uploadTestPhotos(page, ["paris.jpg"]);

    // Zoom to the pin so it renders as an individual marker
    await page.evaluate(() => {
      map.flyTo({ center: [2.3522, 48.8566], zoom: 12, duration: 0 });
    });
    await page.evaluate(
      () =>
        new Promise((r) => {
          if (map.loaded() && map.isStyleLoaded()) r();
          else map.once("idle", r);
        }),
    );

    // Let the pin icon finish loading, then repaint
    await page.waitForFunction(() => photos.some((p) => p.lat !== null), { timeout: 10000 });
    await page.waitForTimeout(1500);
    await page.evaluate(() => refreshClusters());
    await page.waitForTimeout(500);

    // Every registered pin image must carry integer pixel dimensions:
    // fractional metadata is what trips MapLibre's addImage validation
    const fractionalIcons = await page.evaluate(() => {
      const bad = [];
      for (const p of photos.filter((x) => x.lat !== null)) {
        const id = p.isEmptyPin ? "pin-empty" : `pin-${p.id}`;
        const img = map.getImage(id);
        const w = img && (img.data ? img.data.width : img.width);
        const h = img && (img.data ? img.data.height : img.height);
        if (img && (!Number.isInteger(w) || !Number.isInteger(h))) bad.push(`${id}:${w}x${h}`);
      }
      return bad;
    });
    expect(fractionalIcons).toEqual([]);

    // The pin icon must actually be registered (addImage must not have thrown)
    const missing = await page.evaluate(() => {
      return photos
        .filter((x) => x.lat !== null)
        .map((p) => (p.isEmptyPin ? "pin-empty" : `pin-${p.id}`))
        .filter((id) => !map.hasImage(id));
    });
    expect(missing).toEqual([]);

    // Clicking the pin opens the popup without a RangeError
    const pos = await page.evaluate(() => {
      const p = photos.find((x) => x.lat !== null);
      const pt = map.project([p.lng, p.lat]);
      const rect = document.querySelector("#map canvas").getBoundingClientRect();
      return { x: rect.left + pt.x, y: rect.top + pt.y };
    });
    // The images are registered (asserted above); give the map a beat to paint
    // them, then click the pin's projected point.
    await page.waitForTimeout(500);
    await page.mouse.click(pos.x, pos.y);
    await expect(page.locator(".popup-wrap")).toBeVisible({ timeout: 8000 });
    expect(pageErrors.filter((e) => e.includes("RangeError"))).toEqual([]);
  });
});
