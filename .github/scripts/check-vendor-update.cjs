'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const LIMIT = 32 * 1024 * 1024;
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const UNPKG = 'https://unpkg.com';
const REGISTRY = 'https://registry.npmjs.org';

function versionParts(version) {
  if (typeof version !== 'string' || !STABLE.test(version)) return null;
  const parts = version.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function compare(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function npmUrl(path) {
  const result = new URL(path);
  if (result.origin !== REGISTRY || result.username || result.password || result.search || result.hash) {
    throw new Error('Unexpected npm registry URL');
  }
  return result;
}

function vendorUrl(name, version, template) {
  if (typeof template !== 'string' || template.split('{{version}}').length !== 2) {
    throw new Error('Expected one pinned version placeholder');
  }
  const url = new URL(template.replace('{{version}}', version));
  const prefix = `/${name}@${version}/`;
  const member = url.pathname.slice(prefix.length);
  if (url.origin !== UNPKG || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(prefix) || !member.split('/').every(p => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(p))) {
    throw new Error('Expected a file in the exact version on the configured CDN');
  }
  return { url, member: `package/${member}` };
}

async function fetchBytes(fetchImpl, url) {
  const r = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!r.ok || !r.body || Number(r.headers.get('content-length')) > LIMIT) {
    throw new Error(`Download unavailable or too large (${r.status})`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of r.body) {
    size += chunk.byteLength;
    if (size > LIMIT) throw new Error('Download exceeds size limit');
    chunks.push(chunk);
  }
  if (!size) throw new Error('Empty download');
  return Buffer.concat(chunks);
}

function digest(algorithm, bytes, encoding) {
  return createHash(algorithm).update(bytes).digest(encoding);
}

async function verifiedUpdate(dep, fetchImpl = fetch) {
  if (dep.registry !== 'npm') return null;
  const current = versionParts(dep.version);
  if (!current || typeof dep.name !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/.test(dep.name)) {
    throw new Error('Unsupported package name or current version');
  }
  const metadata = JSON.parse(await fetchBytes(fetchImpl, npmUrl(`${REGISTRY}/${dep.name}`)));
  const latest = Object.keys(metadata.versions || {})
    .map(version => ({ version, parts: versionParts(version) }))
    .filter(({ parts }) => parts && current[0] === parts[0] && compare(parts, current) > 0)
    .sort((a, b) => compare(b.parts, a.parts))[0];
  if (!latest) return null;
  const version = latest.version;
  const upstream = metadata.versions[version];
  const sri = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(upstream?.dist?.integrity ?? '');
  if (upstream?.name !== dep.name || upstream?.version !== version || !sri) {
    throw new Error('Registry does not bind this tarball to the selected package and version');
  }
  const tarballUrl = npmUrl(upstream.dist.tarball);
  if (tarballUrl.pathname !== `/${dep.name}/-/${dep.name}-${version}.tgz`) {
    throw new Error('Unexpected tarball path');
  }
  const tarball = await fetchBytes(fetchImpl, tarballUrl);
  if (digest('sha512', tarball, 'base64') !== sri[1]) {
    throw new Error('Package tarball failed the registry integrity check');
  }
  const files = Object.entries(dep.files ?? {});
  if (!files.length) throw new Error('No configured vendor files');
  const hashes = [];
  for (const [name, template] of files) {
    const { url, member } = vendorUrl(dep.name, version, template);
    const published = execFileSync('tar', ['-xOzf', '-', '--', member], {
      input: tarball, maxBuffer: LIMIT, timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (!published.length) throw new Error('Vendor file is empty in the registry package');
    const bytes = await fetchBytes(fetchImpl, url);
    if (!published.equals(bytes)) throw new Error('CDN file does not match the verified registry package');
    hashes.push([name, digest('sha256', published, 'hex')]);
  }
  return { ...dep, version, sha256: Object.fromEntries(hashes) };
}

async function buildUpdates(deps, fetchImpl = fetch, warn = console.warn) {
  const updates = [];
  const vendor = [];
  for (const dep of deps.vendor) {
    try {
      const fresh = await verifiedUpdate(dep, fetchImpl);
      if (fresh) updates.push({ name: dep.name, from: dep.version, to: fresh.version });
      vendor.push(fresh ?? dep);
    } catch (error) {
      warn(`Skipping ${dep.name}: ${error.message}`);
      vendor.push(dep);
    }
  }
  return { manifest: { ...deps, vendor }, updates };
}

module.exports = { buildUpdates };
