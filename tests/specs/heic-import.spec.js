const { test, expect } = require("@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const { setupApp, clearState } = require("../helpers/test-setup");

// nyc.heic is nyc.jpg re-saved as HEIC with the same EXIF (pillow-heif)
const HEIC = path.join(__dirname, "..", "fixtures", "nyc.heic");

test.describe("HEIC import", () => {
  test.beforeEach(async ({ page }) => {
    await setupApp(page);
    await clearState(page);
  });

  test("reads GPS and date from a HEIC file", async ({ page }) => {
    const exif = await page.evaluate(
      async (bytes) => {
        const src = await (await fetch("/js/photo-worker.js")).text();
        const parse = new Function("self", `${src}; return parseExifFromBuffer;`)({});
        return parse(new Uint8Array(bytes).buffer);
      },
      [...fs.readFileSync(HEIC)],
    );

    expect(exif.lat).toBeCloseTo(40.7128, 3);
    expect(exif.lng).toBeCloseTo(-74.006, 3);
    expect(exif.date).toBe("2024-01-10");
    expect(exif.time).toBe("16:45");
  });

  test("names a file the browser cannot open", async ({ page }) => {
    await page.locator("#file-input").setInputFiles(HEIC);

    // Playwright's Chromium has no HEIC decoder
    await expect(page.locator("#toast")).toContainText("1 not imported: nyc.heic");
    await expect(page.locator("#toast")).toHaveClass(/error/);
    await expect(page.locator("#stat-photos")).toHaveText("0");
  });
});
