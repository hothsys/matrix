const { test, expect } = require("@playwright/test");
const net = require("node:net");

// Send a POST with exact headers over a raw socket, so malformed
// Content-Length values reach the server instead of being fixed up by
// the HTTP client. Returns the status code and the response body text.
function rawPost(path, headers, body = "") {
  const lines = [`POST ${path} HTTP/1.1`, "Host: localhost:8765", "Connection: close"];
  for (const [name, value] of Object.entries(headers)) {
    lines.push(`${name}: ${value}`);
  }
  const head = `${lines.join("\r\n")}\r\n\r\n`;
  return new Promise((resolve, reject) => {
    const sock = net.connect(8765, "127.0.0.1", () => sock.end(head + body));
    let data = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
    });
    sock.on("end", () => {
      const text = data.toString();
      const status = parseInt(text.split(" ")[1], 10);
      const payload = text.split("\r\n\r\n").slice(1).join("\r\n\r\n");
      resolve({ status, payload });
    });
    sock.on("error", reject);
  });
}

test.describe("Content-Length validation and body caps", () => {
  test.beforeEach(async ({ request }) => {
    // Clear server state before each test
    await request.post("/api/data", { data: {} });
  });

  test("POST /api/data with no Content-Length returns 400", async () => {
    const { status, payload } = await rawPost("/api/data", {});
    expect(status).toBe(400);
    expect(JSON.parse(payload).error).toBe("missing Content-Length");
  });

  test("POST /api/data with non-numeric Content-Length returns 400", async () => {
    const { status, payload } = await rawPost("/api/data", { "Content-Length": "abc" }, "{}");
    expect(status).toBe(400);
    expect(JSON.parse(payload).error).toBe("invalid Content-Length");
  });

  test("POST /api/data with negative Content-Length returns 400", async () => {
    const { status, payload } = await rawPost("/api/data", { "Content-Length": "-5" });
    expect(status).toBe(400);
    expect(JSON.parse(payload).error).toBe("invalid Content-Length");
  });

  test("POST /api/data with a body over the 64MB cap returns 413", async ({ request }) => {
    const resp = await request.post("/api/data", { data: Buffer.alloc(65 * 1024 * 1024, 0x61) });
    expect(resp.status()).toBe(413);
    expect((await resp.json()).error).toBe("request body too large");
    // The oversized body was rejected, so the saved data is unchanged
    const getResp = await request.get("/api/data");
    expect(await getResp.json()).toEqual({});
  });

  test("POST /api/video/start with a body over the 1MB cap returns 413", async ({ request }) => {
    const resp = await request.post("/api/video/start", {
      data: Buffer.alloc(1024 * 1024 + 1, 0x78),
    });
    expect(resp.status()).toBe(413);
    expect((await resp.json()).error).toBe("request body too large");
  });

  test("POST /api/video/start with malformed JSON returns 400", async ({ request }) => {
    const resp = await request.fetch("/api/video/start", {
      method: "POST",
      data: Buffer.from("not json"),
      headers: { "Content-Type": "application/json" },
    });
    expect(resp.status()).toBe(400);
    expect((await resp.json()).error).toBe("invalid JSON");
  });

  test("POST /api/photos with invalid base64 returns 400", async ({ request }) => {
    const resp = await request.post("/api/photos/test-photo-61", {
      data: { dataUrl: "data:image/jpeg;base64,!!!not-base64!!!" },
    });
    expect(resp.status()).toBe(400);
    expect((await resp.json()).error).toBe("invalid base64");
  });

  test("Missing Content-Length returns 400 on every body-reading POST", async () => {
    const paths = [
      "/api/video/start",
      "/api/photos/test-photo-61",
      "/api/overpass",
      "/api/tiles/cache?url=https://tiles.openfreemap.org/0/0/0.pbf",
      "/api/video/chunk?id=none",
    ];
    for (const path of paths) {
      const { status, payload } = await rawPost(path, {});
      expect(status, path).toBe(400);
      expect(JSON.parse(payload).error).toBe("missing Content-Length");
    }
  });

  test("POST /api/video/start with valid JSON still works", async ({ request }) => {
    const startResp = await request.post("/api/video/start", { data: { mime: "video/webm" } });
    expect(startResp.status()).toBe(200);
    const { id } = await startResp.json();
    expect(id).toBeTruthy();
    // Clean up the session file the start call created
    const abortResp = await request.post(`/api/video/abort?id=${id}`);
    expect(abortResp.status()).toBe(200);
  });
});
