"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { buildUpdates } = require("../.github/scripts/check-vendor-update.cjs");

const base = {
  name: "fixture",
  version: "1.2.0",
  registry: "npm",
  files: {
    "a.js": "https://unpkg.com/fixture@{{version}}/dist/a.js",
    "b.css": "https://unpkg.com/fixture@{{version}}/dist/b.css",
  },
  sha256: { "a.js": "old-a", "b.css": "old-b" },
};
const bytes = {
  "a.js": Buffer.from("const fixture = 1;\n"),
  "b.css": Buffer.from("body { color: black; }\n"),
};
const hash = (alg, payload, enc) => createHash(alg).update(payload).digest(enc);

function makeArchive() {
  const root = mkdtempSync(join(tmpdir(), "matrix-vendor-"));
  try {
    mkdirSync(join(root, "package", "dist"), { recursive: true });
    for (const [file, data] of Object.entries(bytes))
      writeFileSync(join(root, "package", "dist", file), data);
    return execFileSync("tar", ["-czf", "-", "-C", root, "package"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const compressed = makeArchive();

function fakeFetch({
  corruptTarball,
  missingFile,
  differentCDN,
  onlyOlder,
  wrongPackage,
  noIntegrity,
} = {}) {
  const calls = [];
  const archiveURL = "https://registry.npmjs.org/fixture/-/fixture-1.3.0.tgz";
  const metadata = {
    versions: {
      "1.1.0": {},
      "1.2.0": {},
      "2.0.0": {},
      "1.4.0-beta.1": {},
      ...(onlyOlder
        ? {}
        : {
            "1.3.0": {
              name: wrongPackage ? "other" : "fixture",
              version: "1.3.0",
              dist: {
                tarball: archiveURL,
                integrity: noIntegrity
                  ? undefined
                  : `sha512-${hash("sha512", compressed, "base64")}`,
              },
            },
          }),
    },
  };
  const fetch = async (url, options) => {
    assert.equal(options.redirect, "error");
    calls.push(url.href);
    if (url.href === "https://registry.npmjs.org/fixture") return Response.json(metadata);
    if (url.href === archiveURL)
      return new Response(corruptTarball ? "different archive" : compressed);
    if (url.href === "https://unpkg.com/fixture@1.3.0/dist/a.js")
      return new Response(bytes["a.js"]);
    if (url.href === "https://unpkg.com/fixture@1.3.0/dist/b.css") {
      if (missingFile) return new Response("not found", { status: 404 });
      return new Response(differentCDN ? "different text" : bytes["b.css"]);
    }
    assert.fail(`Unexpected URL: ${url.href}`);
  };
  return { fetch, calls };
}

async function check(dependency = base, options = {}) {
  const { fetch, calls } = fakeFetch(options);
  const input = { vendor: [structuredClone(dependency)] };
  const previous = structuredClone(input);
  const warnings = [];
  const result = await buildUpdates(input, fetch, (m) => warnings.push(m));
  assert.deepEqual(input, previous, "must not mutate input before all assets are verified");
  return { ...result, previous, warnings, calls };
}

test("same-major upgrade writes the version and every matching SHA-256 together", async () => {
  const { updates, manifest, warnings } = await check();
  assert.deepEqual(updates, [{ name: "fixture", from: "1.2.0", to: "1.3.0" }]);
  assert.equal(manifest.vendor[0].version, "1.3.0");
  assert.deepEqual(
    manifest.vendor[0].sha256,
    Object.fromEntries(
      Object.entries(bytes).map(([key, data]) => [key, hash("sha256", data, "hex")]),
    ),
  );
  assert.deepEqual(warnings, []);
});

for (const flag of [
  "corruptTarball",
  "missingFile",
  "differentCDN",
  "wrongPackage",
  "noIntegrity",
]) {
  test(`leaves the whole dependency unchanged for ${flag}`, async () => {
    const { updates, manifest, warnings, previous } = await check(base, { [flag]: true });
    assert.deepEqual(updates, []);
    assert.deepEqual(manifest, previous);
    assert.equal(warnings.length, 1);
  });
}

test("never downgrades or selects a prerelease or a different major", async () => {
  const { updates, warnings, calls } = await check(base, { onlyOlder: true });
  assert.deepEqual(updates, []);
  assert.deepEqual(warnings, []);
  assert.equal(calls.length, 1);
});

test("refuses an unexpected vendor origin without contacting it", async () => {
  const changed = structuredClone(base);
  changed.files["b.css"] = "https://fixture.invalid/fixture@{{version}}/dist/b.css";
  const { updates, manifest, previous, warnings, calls } = await check(changed);
  assert.deepEqual(updates, []);
  assert.deepEqual(manifest, previous);
  assert.equal(warnings.length, 1);
  assert.ok(!calls.some((url) => url.startsWith("https://fixture.invalid/")));
});
