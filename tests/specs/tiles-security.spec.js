const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");

// In test mode the server isolates DATA_FILE to a temp dir, but the tile
// cache still lives under APP_DIR, so a traversal that escapes the cache
// would land on the repo's matrix-data.json. That file is the observable
// target: a rejected request must not create or change it.
const dataFile = path.resolve(__dirname, "../../matrix-data.json");

function readDataFile() {
  try {
    return fs.readFileSync(dataFile, "utf8");
  } catch {
    return null;
  }
}

test.describe("Tile cache path traversal", () => {
  test.beforeEach(async ({ request }) => {
    // Clear server state before each test
    await request.post("/api/data", { data: {} });
  });

  test("GET /api/tiles/proxy rejects a literal .. URL with 403", async ({ request }) => {
    const resp = await request.get("/api/tiles/proxy", {
      params: { url: "https://tiles.openfreemap.org/../../matrix-data.json" },
    });
    expect(resp.status()).toBe(403);
  });

  test("GET /api/tiles/proxy rejects an encoded .. URL with 403", async ({ request }) => {
    // Playwright encodes the % in params, so the wire value carries %252e%252e:
    // parse_qs decodes once to %2e%2e and the handler unquotes to ..
    const resp = await request.get("/api/tiles/proxy", {
      params: { url: "https://tiles.openfreemap.org/%2e%2e/%2e%2e/matrix-data.json" },
    });
    expect(resp.status()).toBe(403);
  });

  test("POST /api/tiles/cache rejects a literal .. URL and leaves matrix-data.json unchanged", async ({
    request,
  }) => {
    const before = readDataFile();
    const resp = await request.post("/api/tiles/cache", {
      params: { url: "https://tiles.openfreemap.org/../../matrix-data.json" },
      data: Buffer.from("evil"),
    });
    expect(resp.status()).toBe(403);
    expect(readDataFile()).toBe(before);
  });

  test("POST /api/tiles/cache rejects an encoded .. URL and leaves matrix-data.json unchanged", async ({
    request,
  }) => {
    const before = readDataFile();
    const resp = await request.post("/api/tiles/cache", {
      params: { url: "https://tiles.openfreemap.org/%2e%2e/%2e%2e/matrix-data.json" },
      data: Buffer.from("evil"),
    });
    expect(resp.status()).toBe(403);
    expect(readDataFile()).toBe(before);
  });
});
