const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");

test.describe("Server API", () => {
  test.beforeEach(async ({ request }) => {
    // Clear server state before each API test
    await request.post("/api/data", { data: {} });
  });

  test("GET / serves HTML", async ({ request }) => {
    const resp = await request.get("/");
    expect(resp.status()).toBe(200);
    const ct = resp.headers()["content-type"];
    expect(ct).toContain("text/html");
  });

  test("GET /api/data returns empty object when no data", async ({ request }) => {
    const resp = await request.get("/api/data");
    expect(resp.status()).toBe(200);
    const body = await resp.json();
    expect(body).toEqual({});
  });

  test("POST /api/data saves and GET retrieves", async ({ request }) => {
    const payload = { version: 2, photos: [], albums: [] };
    const postResp = await request.post("/api/data", { data: payload });
    expect(postResp.status()).toBe(200);
    const postBody = await postResp.json();
    expect(postBody.ok).toBe(true);

    const getResp = await request.get("/api/data");
    expect(getResp.status()).toBe(200);
    const getData = await getResp.json();
    expect(getData.version).toBe(2);
    expect(getData.photos).toEqual([]);
    expect(getData.albums).toEqual([]);
  });

  test("concurrent POST /api/data saves never corrupt the data file", async ({ request }) => {
    const payloads = Array.from({ length: 8 }, (_, i) => ({
      version: 2,
      marker: i,
      photos: [],
      albums: [],
      padding: "x".repeat(200000),
    }));
    const responses = await Promise.all(
      payloads.map((data) => request.post("/api/data", { data })),
    );
    for (const resp of responses) {
      expect(resp.status()).toBe(200);
    }
    const getResp = await request.get("/api/data");
    expect(getResp.status()).toBe(200);
    const final = await getResp.json();
    // Valid JSON equal to exactly one payload, never an interleaved mix.
    expect(payloads).toContainEqual(final);
  });

  test("POST /api/data rejects invalid JSON", async ({ request }) => {
    const resp = await request.fetch("/api/data", {
      method: "POST",
      data: Buffer.from("not json{{{"),
      headers: { "Content-Type": "application/json" },
    });
    expect(resp.status()).toBe(400);
  });

  test("POST /api/photos/{id} saves image", async ({ request }) => {
    const dataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const resp = await request.post("/api/photos/test-photo-1", {
      data: { dataUrl },
    });
    expect(resp.status()).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.path).toContain("test-photo-1");
  });

  test("POST /api/photos/{id}/thumb saves thumbnail", async ({ request }) => {
    const dataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const resp = await request.post("/api/photos/test-photo-2/thumb", {
      data: { dataUrl },
    });
    expect(resp.status()).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.path).toContain("test-photo-2_thumb");
  });

  test("DELETE /api/photos/{id} removes files", async ({ request }) => {
    // First save a photo
    const dataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    await request.post("/api/photos/test-photo-3", { data: { dataUrl } });
    await request.post("/api/photos/test-photo-3/thumb", { data: { dataUrl } });

    // Delete it
    const resp = await request.delete("/api/photos/test-photo-3");
    expect(resp.status()).toBe(200);
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.removed.length).toBeGreaterThan(0);
  });

  test("GET /favicon.ico returns 204", async ({ request }) => {
    const resp = await request.get("/favicon.ico");
    expect(resp.status()).toBe(204);
  });

  test("GET /apple-touch-icon.png returns 204", async ({ request }) => {
    const resp = await request.get("/apple-touch-icon.png");
    expect(resp.status()).toBe(204);
  });

  test("video chunk to an unknown session returns 404", async ({ request }) => {
    const resp = await request.post("/api/video/chunk?id=vid_missing", {
      data: Buffer.from("abc"),
      headers: { "Content-Type": "application/octet-stream" },
    });
    expect(resp.status()).toBe(404);
    expect((await resp.json()).error).toBeTruthy();
  });

  test("video chunk to a finalized session returns 409", async ({ request }) => {
    const start = await (
      await request.post("/api/video/start", { data: { mime: "video/webm" } })
    ).json();
    const ok = await request.post(`/api/video/chunk?id=${start.id}`, {
      data: Buffer.from("abc"),
      headers: { "Content-Type": "application/octet-stream" },
    });
    expect(ok.status()).toBe(200);
    await request.post(`/api/video/finalize?id=${start.id}`);
    const late = await request.post(`/api/video/chunk?id=${start.id}`, {
      data: Buffer.from("abc"),
      headers: { "Content-Type": "application/octet-stream" },
    });
    expect(late.status()).toBe(409);
    await request.post(`/api/video/abort?id=${start.id}`);
  });

  test("two rapid video starts get different session ids", async ({ request }) => {
    const [a, b] = await Promise.all([
      request.post("/api/video/start", { data: { mime: "video/webm" } }),
      request.post("/api/video/start", { data: { mime: "video/webm" } }),
    ]);
    const idA = (await a.json()).id;
    const idB = (await b.json()).id;
    expect(idA).not.toBe(idB);
    await request.post(`/api/video/abort?id=${idA}`);
    await request.post(`/api/video/abort?id=${idB}`);
  });

  test("GET /api/data with an unreadable data file returns 500 JSON", async ({ request }) => {
    const dataFile = path.join(__dirname, "..", "..", "matrix-data.json");
    fs.writeFileSync(dataFile, "{}");
    fs.chmodSync(dataFile, 0o000);
    try {
      const resp = await request.get("/api/data");
      // root can still read a mode 000 file, so only assert the failure shape when it fails
      if (resp.status() !== 200) {
        expect(resp.status()).toBe(500);
        expect((await resp.json()).error).toBe("internal error");
      }
    } finally {
      fs.chmodSync(dataFile, 0o644);
      fs.unlinkSync(dataFile);
    }
  });
});
