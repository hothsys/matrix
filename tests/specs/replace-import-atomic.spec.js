const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");
const root = path.resolve(__dirname, "../..");

async function attachImport(page) {
  await page.evaluate(async () => {
    window.readStore = (name) =>
      new Promise((resolve, reject) => {
        const request = window.db.transaction(name).objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    window.db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("replace-import-fixture", 1);
      request.onupgradeneeded = () => {
        for (const name of ["photos", "albums"])
          request.result.createObjectStore(name, { keyPath: "id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    window.dbPutBatch = (name, records) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(name, "readwrite");
        for (const record of records) tx.objectStore(name).put(record);
        tx.oncomplete = resolve;
        tx.onabort = reject;
      });
    window.photos = await readStore("photos");
    window.albums = await readStore("albums");
    window._geoCodeCache = {};
    window._geoCountryCache = {};
    window.toastT = null;
    window.prompt = () => "replace";
    window.refreshAll = () => {};
    window.fitAll = () => {};
    window.known = () => ({ photos: photos.map((x) => x.id), albums: albums.map((x) => x.id) });
  });
  const css = fs.readFileSync(path.join(root, "css/styles.css"), "utf8");
  await page.addStyleTag({ content: css.replace(/^@import[^\n]*\n/, "") });
  await page.addScriptTag({ path: path.join(root, "js/utils.js") });
  await page.addScriptTag({ path: path.join(root, "js/persistence.js") });
}

test("a failed replace import rolls back both IndexedDB stores", async ({ page }) => {
  await page.route("https://matrix-import.test/", (route) =>
    route.fulfill({
      body: '<!doctype html><div id="toast"></div>',
      contentType: "text/html",
    }),
  );
  await page.goto("https://matrix-import.test/");
  await attachImport(page);
  const earlier = { photos: ["old-photo"], albums: ["old-album"] };
  await page.evaluate(async () => {
    await doImport({ photos: [{ id: "old-photo", lat: null }], albums: [{ id: "old-album" }] });
    // Duplicate albums cause an IndexedDB request failure after clears and
    // earlier writes have already been queued in the same transaction.
    await doImport({
      photos: [{ id: "new-photo", lat: null }],
      albums: [{ id: "dup" }, { id: "dup" }],
    });
  });
  expect(await page.locator("#toast").textContent()).toContain("Backup was not imported");
  expect(await page.evaluate(() => known())).toEqual(earlier);
  if (process.env.MATRIX_REPLACE_SCREENSHOT) {
    await page.screenshot({ path: process.env.MATRIX_REPLACE_SCREENSHOT });
  }
  await page.reload();
  await attachImport(page);
  expect(await page.evaluate(() => known())).toEqual(earlier);
  await page.evaluate(async () => {
    await doImport({ photos: [{ id: "new-photo", lat: null }], albums: [{ id: "new-album" }] });
  });
  await expect(page.locator("#toast")).toContainText("Imported 1 photos, 1 albums");
  await page.reload();
  await attachImport(page);
  expect(await page.evaluate(() => known())).toEqual({
    photos: ["new-photo"],
    albums: ["new-album"],
  });
});

test("a failed merge import leaves the library unchanged", async ({ page }) => {
  await page.route("https://matrix-import.test/", (route) =>
    route.fulfill({
      body: '<!doctype html><div id="toast"></div>',
      contentType: "text/html",
    }),
  );
  await page.goto("https://matrix-import.test/");
  await attachImport(page);
  await page.evaluate(async () => {
    await doImport({ photos: [{ id: "old-photo", lat: null }], albums: [{ id: "old-album" }] });
    window.prompt = () => "merge";
    // A function cannot be stored, so the album write fails after the photo
    // write is already queued in the same transaction
    await doImport({
      photos: [{ id: "new-photo", _dk: "new", lat: null }],
      albums: [{ id: "bad-album", broken: () => {} }],
    });
  });
  const earlier = { photos: ["old-photo"], albums: ["old-album"] };
  await expect(page.locator("#toast")).toContainText("Backup was not imported");
  expect(await page.evaluate(() => known())).toEqual(earlier);
  await page.reload();
  await attachImport(page);
  expect(await page.evaluate(() => known())).toEqual(earlier);
  await page.evaluate(async () => {
    window.prompt = () => "merge";
    await doImport({
      photos: [{ id: "new-photo", _dk: "new", lat: null }],
      albums: [{ id: "new-album" }],
    });
  });
  await expect(page.locator("#toast")).toContainText("Imported 1 photos, 1 albums");
  await page.reload();
  await attachImport(page);
  expect(await page.evaluate(() => known())).toEqual({
    photos: ["new-photo", "old-photo"],
    albums: ["new-album", "old-album"],
  });
});
