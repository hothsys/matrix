const path = require("node:path");
const { test, expect } = require("@playwright/test");

const root = path.resolve(__dirname, "../..");

for (const failingPart of ["full-size photo", "thumbnail"]) {
  test(`auto-save keeps the last backup after a failed ${failingPart}`, async ({ page }) => {
    await page.setContent(`
      <div id="map"></div><div id="upload-zone"></div><input id="file-input">
      <div class="settings-item" style="position:absolute;top:24px;left:24px;z-index:10">
        <div><div class="settings-item-label">Auto-Save</div>
        <div class="settings-item-sub" id="autosave-menu-status"></div></div>
      </div><div id="toast"></div>
    `);
    await page.addStyleTag({ path: path.join(root, "css/styles.css") });
    await page.evaluate((part) => {
      window.photos = ["good", "retry"].map((id) => ({
        id,
        dataUrl: "data:image/jpeg;base64,AA==",
        thumbUrl: "data:image/jpeg;base64,AA==",
      }));
      window.albums = [];
      window._geoCache = {};
      window._geoCodeCache = {};
      window._geoCountryCache = {};
      window.toastT = null;
      window.backup = { photos: [{ id: "old" }] };
      window.calls = [];
      window.fail = true;
      const bad = part === "thumbnail" ? "/api/photos/retry/thumb" : "/api/photos/retry";
      window.fetch = async (url, opts) => {
        if (opts.method === "GET") return { ok: true };
        window.calls.push(url);
        if (url === bad && window.fail) return { ok: false, status: 500 };
        if (url === "/api/data") window.backup = JSON.parse(opts.body);
        return { ok: true };
      };
    }, failingPart);
    await page.addScriptTag({ path: path.join(root, "js/utils.js") });
    await page.addScriptTag({ path: path.join(root, "js/photo-api.js") });
    await page.addScriptTag({ path: path.join(root, "js/persistence.js") });
    await page.evaluate(async () => {
      await checkAutoSaveServer();
      await autoSave();
    });
    expect(await page.evaluate(() => backup.photos.map((p) => p.id))).toEqual(["old"]);
    expect(await page.evaluate(() => calls)).not.toContain("/api/data");
    await expect(page.locator("#autosave-menu-status")).toBeVisible();
    await expect(page.locator("#autosave-menu-status")).toContainText("Backup not updated");
    await expect(page.locator("#toast")).toContainText("Backup not updated");
    expect(await page.evaluate(() => [..._savedPhotoDisk])).toEqual(["good"]);
    if (process.env.MATRIX_AUTOSAVE_SCREENSHOT && failingPart === "thumbnail") {
      await page.screenshot({ path: process.env.MATRIX_AUTOSAVE_SCREENSHOT });
    }
    await page.evaluate(async () => {
      window.fail = false;
      window.calls.length = 0;
      await autoSave();
    });
    expect(await page.evaluate(() => calls)).toEqual([
      "/api/photos/retry",
      "/api/photos/retry/thumb",
      "/api/data",
    ]);
    expect(await page.evaluate(() => backup.photos.map((p) => p.id))).toEqual(["good", "retry"]);
    await expect(page.locator("#autosave-menu-status")).not.toContainText("Backup not updated");
  });
}
