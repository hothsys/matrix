const path = require("node:path");
const { expect, test } = require("@playwright/test");

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.setContent(`
    <div id="dest-search-wrap">
      <input id="dest-input" />
      <div id="dest-results"></div><div id="dest-loading"></div><button id="dest-clear"></button>
    </div>
  `);
  await page.addScriptTag({ path: path.join(__dirname, "../../js/search.js") });
  await page.evaluate(() => {
    window.viewport = 0;
    window._isOffline = false;
    window.map = {
      getZoom: () => 12,
      getBounds: () => ({
        getSouth: () => window.viewport,
        getNorth: () => window.viewport + 1,
        getWest: () => window.viewport,
        getEast: () => window.viewport + 1,
      }),
    };
    window.replies = [];
    window.calls = [];
    window.fetch = async (url, options) => {
      window.calls.push({ url, bounded: !!options?.signal });
      const next = window.replies.shift();
      if (next === "stall") {
        return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          });
        });
      }
      if (typeof next === "number") return new Response("{}", { status: next });
      if (typeof next === "string") {
        return Response.json({ elements: [{ lat: 1, lon: 2, tags: { name: next } }] });
      }
      return Response.json(next);
    };
    window.nominatimThrottle = async () => {};
    window.renderSearchResults = (items) => {
      window.explicitResults = items.map((item) => item.display_name);
    };
  });
});

const state = (page) =>
  page.evaluate(() => ({
    calls: window.calls,
    cache: _poiCache.map((p) => p.display_name),
    bbox: _poiCacheBbox?.south,
    inFlight: _poiFetchInFlight,
  }));

async function move(page, viewport) {
  await page.evaluate((v) => {
    window.viewport = v;
    _onMapMoveForPrefetch();
  }, viewport);
  await page.clock.runFor(1500);
}

for (const status of [429, 502]) {
  test(`background HTTP ${status} preserves cache and pauses only prefetch`, async ({ page }) => {
    await page.evaluate((failure) => {
      window.replies.push(
        "Cached place",
        failure,
        502,
        [{ display_name: "Manual fallback" }],
        "New place",
      );
    }, status);
    await move(page, 0);
    await expect.poll(() => state(page)).toMatchObject({ cache: ["Cached place"], bbox: 0 });
    await move(page, 3);
    await expect
      .poll(() => state(page))
      .toMatchObject({
        calls: Array(2).fill({ url: "/api/overpass/prefetch", bounded: true }),
        cache: ["Cached place"],
        bbox: 0,
        inFlight: false,
      });
    await move(page, 5);
    expect((await state(page)).calls).toHaveLength(2);

    // Manual category search still uses the original endpoint and fallback during cooldown.
    await page.evaluate(() => runCategorySearch("inn", "hotel", "test-category"));
    expect(await page.evaluate(() => window.explicitResults)).toEqual(["Manual fallback"]);
    const manualCalls = (await state(page)).calls.slice(2);
    expect(manualCalls[0]).toEqual({ url: "/api/overpass", bounded: false });
    expect(manualCalls[1].url).toMatch(/^https:\/\/nominatim\.openstreetmap\.org\/search\?/);
    await page.clock.runFor(55_000);
    await move(page, 7);
    expect((await state(page)).calls).toHaveLength(4);
    await page.clock.runFor(2000);
    await move(page, 8);
    await expect.poll(() => state(page)).toMatchObject({ cache: ["New place"], bbox: 8 });
  });
}

test("a stalled background lookup aborts after ten seconds and recovers after cooldown", async ({
  page,
}) => {
  await page.evaluate(() => window.replies.push("Cached place", "stall", "Recovered place"));
  await move(page, 0);
  await expect.poll(() => state(page)).toMatchObject({ cache: ["Cached place"] });
  await move(page, 3);
  // Measure from dispatch for a deterministic cutoff, rather than from the map move.
  // The synthetic clock advances exactly to the timer boundaries.
  await page.clock.runFor(9900);
  expect(await state(page)).toMatchObject({ cache: ["Cached place"], inFlight: true });
  await page.clock.runFor(100);
  await expect
    .poll(() => state(page))
    .toMatchObject({ cache: ["Cached place"], bbox: 0, inFlight: false });
  await move(page, 4);
  expect((await state(page)).calls).toHaveLength(2);
  await page.clock.runFor(60_000);
  await move(page, 5);
  await expect.poll(() => state(page)).toMatchObject({ cache: ["Recovered place"], bbox: 5 });
});

test("a background 400 does not start the cooldown", async ({ page }) => {
  await page.evaluate(() => window.replies.push("Cached place", 400, "New place"));
  await move(page, 0);
  await expect.poll(() => state(page)).toMatchObject({ cache: ["Cached place"] });
  await move(page, 3);
  await expect.poll(() => state(page)).toMatchObject({ cache: ["Cached place"], inFlight: false });
  await move(page, 4);
  await expect.poll(() => state(page)).toMatchObject({ cache: ["New place"], bbox: 4 });
});
