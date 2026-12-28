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

for (const uploadWorks of [true, false]) {
  const name = uploadWorks
    ? "uploads photos missing from disk before the backup lists them"
    : "keeps the last backup and warns when that upload fails";
  test(`after a reload, auto-save ${name}`, async ({ page }) => {
    await page.setContent(`<div id="autosave-menu-status"></div><div id="toast"></div>`);
    await page.evaluate((works) => {
      // IndexedDB after a reload: "saved" reached the disk, "missed" did not
      window.photos = ["saved", "missed"].map((id) => ({
        id,
        lat: null,
        dataUrl: "data:image/jpeg;base64,AA==",
        thumbUrl: "data:image/jpeg;base64,AA==",
      }));
      window.albums = [];
      window._geoCodeCache = {};
      window._geoCountryCache = {};
      window.toastT = null;
      window.disk = new Set(["matrix-photos/saved.jpg", "matrix-photos/saved_thumb.jpg"]);
      window.backup = { photos: [{ id: "saved" }] };
      window.uploads = [];
      window.fetch = async (url, opts = {}) => {
        if (opts.method === "HEAD") return { ok: disk.has(url.slice(1)) };
        if (url === "/api/data") {
          if (opts.method === "POST") window.backup = JSON.parse(opts.body);
          return { ok: true, json: async () => window.backup };
        }
        uploads.push(url);
        if (!works) return { ok: false, status: 500 };
        const [, , , id, thumb] = url.split("/");
        disk.add(`matrix-photos/${id}${thumb ? "_thumb" : ""}.jpg`);
        return { ok: true };
      };
    }, uploadWorks);
    for (const file of ["utils.js", "photo-api.js", "persistence.js"]) {
      await page.addScriptTag({ path: path.join(root, "js", file) });
    }
    await page.evaluate(async () => {
      await checkAutoSaveServer();
      await checkAutoRestore();
      await autoSave();
    });
    const state = await page.evaluate(() => ({
      listed: backup.photos.map((p) => p.id),
      files: backup.photos.flatMap((p) => [p.dataUrl, p.thumbUrl]).filter(Boolean),
      disk: [...disk],
      uploads,
    }));
    expect(state.uploads.every((url) => url.startsWith("/api/photos/missed"))).toBe(true);
    if (uploadWorks) {
      expect(state.listed).toEqual(["saved", "missed"]);
      expect(state.files).toHaveLength(4);
      for (const file of state.files) expect(state.disk).toContain(file);
    } else {
      expect(state.listed).toEqual(["saved"]);
      await expect(page.locator("#autosave-menu-status")).toContainText("Backup not updated");
    }
  });
}

test("auto-save never lists a photo whose only saved file is gone", async ({ page }) => {
  await page.setContent(`<div id="autosave-menu-status"></div><div id="toast"></div>`);
  await page.evaluate(() => {
    window.photos = [
      { id: "gone", dataUrl: "matrix-photos/gone.jpg", thumbUrl: "data:image/jpeg;base64,AA==" },
    ];
    window.albums = [];
    window._geoCodeCache = {};
    window._geoCountryCache = {};
    window.toastT = null;
    window.calls = [];
    window.fetch = async (url, opts = {}) => {
      calls.push(url);
      return { ok: opts.method !== "HEAD" };
    };
  });
  for (const file of ["utils.js", "photo-api.js", "persistence.js"]) {
    await page.addScriptTag({ path: path.join(root, "js", file) });
  }
  await page.evaluate(async () => {
    await checkAutoSaveServer();
    await autoSave();
  });
  expect(await page.evaluate(() => calls)).toEqual(["/api/data", "/matrix-photos/gone.jpg"]);
  await expect(page.locator("#autosave-menu-status")).toContainText("Backup not updated");
});
