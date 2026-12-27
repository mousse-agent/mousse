#!/usr/bin/env node
// Builds, signs and verifies a manifest-only Mousse Extensions registry (like mousse-agent/mousse-extensions).
//
// The registry repository holds metadata only, never extension code or binaries:
//   publishers/<publisherId>.json                    { id, displayName, trustTier, verifiedDomain? }
//   extensions/<extensionId>/listing.json            { name, summary, categories?, iconUrl?, screenshots?, homepageUrl?, license?, description?, features?, examples? }
//   extensions/<extensionId>/releases.json           [{ version, publishedAt, engines, yanked?, notes?, targets: [...] }]
//   revocations.json                                 [{ extensionId? | publisherId?, version?, sha256?, reason, revokedAt }]
// and compiles them into dist/registry.json plus a detached Ed25519 signature dist/registry.sig.json over the exact
// bytes of registry.json. Mousse checks both with validateExtensionCatalog and verifyCatalogSignature
// (src/shared/extensions/manifest.ts, src/mms/extensions/trust.ts). Design: docs/plans/mousse-extensions.md §3.1–3.2.
// Node built-ins only.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HELP = `Usage:
  node scripts/build-extension-registry.mjs [build] --repo <dir> [--out <dir>] --private-key <pem> --key-id <id> [options]
  node scripts/build-extension-registry.mjs --check --repo <dir>
  node scripts/build-extension-registry.mjs --verify <outDir> --public-key <pem> [--key-id <id>] [--allow-expired]
  node scripts/build-extension-registry.mjs --generate-keypair <dir> [--key-id <id>]

Build options:
  --repo <dir>              registry repository (default: current folder)
  --out <dir>               output folder (default: <repo>/dist)
  --registry-id <id>        catalog registryId (default: the previous output's, else mousse-official)
  --catalog-version <n>     must be above the previous output's; default previous + 1 (or 1)
  --ttl-days <n>            days until expiresAt (default 14, at most 365)
  --now <iso>               build time (default: now); makes output reproducible
  --private-key <pem>       Ed25519 PKCS#8 PEM file; or set MOUSSE_REGISTRY_SIGNING_KEY to the PEM text
  --key-id <id>             key id written to registry.sig.json and pinned by Mousse
  --check                   validate the sources only; write nothing, no key needed

Exit codes: 0 ok, 1 invalid input or failed verification, 2 usage error.`;

// ---------- rules (mirror src/shared/extensions/manifest.ts) ----------

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?';
const EXTENSION_ID = new RegExp(`^(?=.{3,128}$)${LABEL}(?:\\.${LABEL})+$`);
const PUBLISHER_ID = new RegExp(`^(?=.{1,64}$)${LABEL}$`);
const CONTRIBUTION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HOSTNAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SIGNATURE_BASE64 = /^[A-Za-z0-9+/]{86}==$/;
const TARGETS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'universal'];
const TRUST_TIERS = ['official', 'verified', 'community'];
const FIXED_PERMISSIONS = new Set([
  'skills', 'mcp:remote', 'mcp:local-process', 'system:native-binary', 'sidePanel', 'sidePanel:media',
  'sidePanel:keepAlive', 'agent:summon-panel', 'secrets', 'workspace:read', 'workspace:write'
]);
const ARTIFACT_MAX_BYTES = 1024 * 1024 * 1024;
const FEATURE_ICONS = [
  'mail', 'mail-search', 'search', 'write', 'send', 'tag', 'calendar', 'clock', 'file', 'folder', 'image', 'chat',
  'people', 'bell', 'check', 'chart', 'globe', 'lock', 'download', 'code'
];
const DEFAULT_REGISTRY_ID = 'mousse-official';
const DAY_MS = 24 * 60 * 60 * 1000;

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max;

function parseSemver(value) {
  const match = typeof value === 'string' ? SEMVER.exec(value) : null;
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ? match[4].split('.') : [] };
}

function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (const key of ['major', 'minor', 'patch']) if (left[key] !== right[key]) return left[key] - right[key];
  if (!left.prerelease.length || !right.prerelease.length) return right.prerelease.length - left.prerelease.length;
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn && Number(x) !== Number(y)) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    if (x !== y) return byString(x, y);
  }
  return 0;
}

/** Same grammar as parseRange in manifest.ts: space-separated >=, >, <=, <, =, ^, ~ comparators, or `*`. */
function isValidEngineRange(range) {
  if (typeof range !== 'string') return false;
  const trimmed = range.trim();
  if (trimmed === '*') return true;
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  return trimmed
    .replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1')
    .split(/\s+/)
    .every((token) => {
      const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
      return match !== null && parseSemver(match[2]) !== undefined;
    });
}

function httpsUrlProblem(url) {
  if (typeof url !== 'string' || url.length > 2048) return 'must be a URL of at most 2048 characters';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not a valid URL';
  }
  if (parsed.protocol !== 'https:') return 'must use https:';
  if (parsed.username || parsed.password) return 'must not carry credentials';
  if (!parsed.hostname) return 'has no host';
  return undefined;
}

function isIsoDate(value) {
  return typeof value === 'string' && ISO_DATE_TIME.test(value) && Number.isFinite(Date.parse(value));
}

function isPermission(value) {
  if (typeof value !== 'string') return false;
  if (FIXED_PERMISSIONS.has(value)) return true;
  return value.startsWith('network:') && HOSTNAME.test(value.slice('network:'.length));
}

function unknownKeys(value, allowed) {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function checkSortedUnique(errors, where, list, check) {
  if (!Array.isArray(list)) return errors.push(`${where}: must be a list`);
  list.forEach((item, i) => {
    const problem = check(item);
    if (problem) errors.push(`${where}[${i}]: ${problem}`);
  });
  for (let i = 1; i < list.length; i++) {
    if (byString(list[i - 1], list[i]) >= 0) return errors.push(`${where}: must be sorted and unique ('${list[i]}')`);
  }
}

/** The canonical EffectiveAuthority a release's manifest derives (see deriveEffectiveAuthority). */
function checkEffectiveAuthority(errors, where, authority) {
  const keys = ['permissions', 'localCommands', 'remoteOrigins', 'secretSlots', 'panelCapabilities', 'summonablePanels'];
  if (!isObject(authority)) return errors.push(`${where}: must be an object`);
  for (const key of unknownKeys(authority, keys)) errors.push(`${where}.${key}: is not an EffectiveAuthority field`);
  for (const key of keys) if (!Array.isArray(authority[key])) errors.push(`${where}.${key}: is required and must be a list`);
  if (keys.some((key) => !Array.isArray(authority[key]))) return;

  checkSortedUnique(errors, `${where}.permissions`, authority.permissions, (p) => (isPermission(p) ? undefined : `'${p}' is not a known permission`));
  const permissions = new Set(authority.permissions);

  const commandKeys = ['serverId', 'target', 'command', 'args', 'envKeys'];
  authority.localCommands.forEach((command, i) => {
    const at = `${where}.localCommands[${i}]`;
    if (!isObject(command)) return errors.push(`${at}: must be an object`);
    for (const key of unknownKeys(command, commandKeys)) errors.push(`${at}.${key}: is not a local command field`);
    if (typeof command.serverId !== 'string' || !CONTRIBUTION_ID.test(command.serverId)) errors.push(`${at}.serverId: is not a valid id`);
    if (!TARGETS.includes(command.target)) errors.push(`${at}.target: must be one of ${TARGETS.join(', ')}`);
    if (!isText(command.command, 1024) || !command.command.startsWith('${extensionRoot}/')) {
      errors.push(`${at}.command: must start with \${extensionRoot}/`);
    }
    if (!Array.isArray(command.args) || !command.args.every((arg) => typeof arg === 'string' && arg.length <= 4096)) errors.push(`${at}.args: must be a list of strings`);
    checkSortedUnique(errors, `${at}.envKeys`, command.envKeys, (key) => (isText(key, 2048) ? undefined : 'must be a name'));
  });
  for (let i = 1; i < authority.localCommands.length; i++) {
    const a = authority.localCommands[i - 1];
    const b = authority.localCommands[i];
    if ((byString(a?.serverId, b?.serverId) || byString(a?.target, b?.target)) >= 0) {
      errors.push(`${where}.localCommands: must be sorted by serverId, then target, without duplicates`);
      break;
    }
  }
  if (authority.localCommands.length > 0 && !permissions.has('mcp:local-process')) {
    errors.push(`${where}.permissions: local commands need 'mcp:local-process'`);
  }

  checkSortedUnique(errors, `${where}.remoteOrigins`, authority.remoteOrigins, (origin) => {
    const problem = httpsUrlProblem(origin);
    if (problem) return problem;
    return new URL(origin).origin === origin ? undefined : 'must be a bare https://host[:port] origin';
  });
  checkSortedUnique(errors, `${where}.secretSlots`, authority.secretSlots, (slot) => (isText(slot, 64) ? undefined : 'must be a setting key'));
  if (authority.secretSlots.length > 0 && !permissions.has('secrets')) errors.push(`${where}.permissions: secret slots need 'secrets'`);

  const panelKeys = ['panelId', 'scope', 'media', 'webgl', 'workers', 'wasm', 'keepAlive', 'connectHosts'];
  authority.panelCapabilities.forEach((panel, i) => {
    const at = `${where}.panelCapabilities[${i}]`;
    if (!isObject(panel)) return errors.push(`${at}: must be an object`);
    for (const key of unknownKeys(panel, panelKeys)) errors.push(`${at}.${key}: is not a panel capability field`);
    if (typeof panel.panelId !== 'string' || !CONTRIBUTION_ID.test(panel.panelId)) errors.push(`${at}.panelId: is not a valid id`);
    if (panel.scope !== 'thread' && panel.scope !== 'profile') errors.push(`${at}.scope: must be 'thread' or 'profile'`);
    for (const flag of ['media', 'webgl', 'workers', 'wasm', 'keepAlive']) {
      if (typeof panel[flag] !== 'boolean') errors.push(`${at}.${flag}: must be true or false`);
    }
    checkSortedUnique(errors, `${at}.connectHosts`, panel.connectHosts, (host) => (typeof host === 'string' && HOSTNAME.test(host) ? undefined : 'must be a lower-case hostname'));
    if (panel.media === true && !permissions.has('sidePanel:media')) errors.push(`${at}.media: needs 'sidePanel:media'`);
  });
  for (let i = 1; i < authority.panelCapabilities.length; i++) {
    if (byString(authority.panelCapabilities[i - 1]?.panelId, authority.panelCapabilities[i]?.panelId) >= 0) {
      errors.push(`${where}.panelCapabilities: must be sorted by panelId without duplicates`);
      break;
    }
  }
  if (authority.panelCapabilities.length > 0 && !permissions.has('sidePanel')) errors.push(`${where}.permissions: side panels need 'sidePanel'`);
  checkSortedUnique(errors, `${where}.summonablePanels`, authority.summonablePanels, (id) => (typeof id === 'string' && CONTRIBUTION_ID.test(id) ? undefined : 'is not a valid id'));
  if (authority.summonablePanels.length > 0 && !permissions.has('agent:summon-panel')) {
    errors.push(`${where}.permissions: summonable panels need 'agent:summon-panel'`);
  }
}

// ---------- reading the repository ----------

function readJson(path, errors, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    errors.push(`${label}: ${error.code === 'ENOENT' ? 'is missing' : `is not valid JSON (${error.message})`}`);
    return undefined;
  }
}

function listOf(value, key) {
  if (Array.isArray(value)) return value;
  if (isObject(value) && Array.isArray(value[key])) return value[key];
  return undefined;
}

function readPublishers(repoDir, errors) {
  const dir = join(repoDir, 'publishers');
  if (!existsSync(dir)) {
    errors.push('publishers/: is missing');
    return [];
  }
  const publishers = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json')).sort(byString)) {
    const label = `publishers/${file}`;
    const raw = readJson(join(dir, file), errors, label);
    if (raw === undefined) continue;
    if (!isObject(raw)) {
      errors.push(`${label}: must be an object`);
      continue;
    }
    const fileId = file.slice(0, -'.json'.length);
    if (!PUBLISHER_ID.test(fileId)) errors.push(`${label}: '${fileId}' is not a valid publisher id (lower-case letters, digits and '-')`);
    if (raw.id !== undefined && raw.id !== fileId) errors.push(`${label}.id: '${raw.id}' must match the file name '${fileId}'`);
    if (!isText(raw.displayName, 80)) errors.push(`${label}.displayName: is required (at most 80 characters)`);
    if (!TRUST_TIERS.includes(raw.trustTier)) errors.push(`${label}.trustTier: must be one of ${TRUST_TIERS.join(', ')}`);
    if (raw.verifiedDomain !== undefined && (typeof raw.verifiedDomain !== 'string' || !HOSTNAME.test(raw.verifiedDomain))) {
      errors.push(`${label}.verifiedDomain: must be a lower-case hostname`);
    }
    const publisher = { id: fileId, displayName: raw.displayName, trustTier: raw.trustTier };
    if (raw.verifiedDomain !== undefined) publisher.verifiedDomain = raw.verifiedDomain;
    publishers.push(publisher);
  }
  return publishers;
}

function readRelease(errors, label, raw, seenDigests, extensionId) {
  if (!isObject(raw)) {
    errors.push(`${label}: must be an object`);
    return undefined;
  }
  for (const key of unknownKeys(raw, ['version', 'publishedAt', 'engines', 'yanked', 'targets', 'notes'])) errors.push(`${label}.${key}: is not a release field`);
  if (!parseSemver(raw.version) || raw.version.length > 256) errors.push(`${label}.version: '${raw.version}' is not a strict semver version`);
  if (!isIsoDate(raw.publishedAt)) errors.push(`${label}.publishedAt: must be an ISO date-time`);
  if (!isObject(raw.engines) || !isValidEngineRange(raw.engines.mousse)) errors.push(`${label}.engines.mousse: must be a supported version range like '>=0.3.0'`);
  if (raw.yanked !== undefined && typeof raw.yanked !== 'boolean') errors.push(`${label}.yanked: must be true or false`);
  if (raw.notes !== undefined && !isText(raw.notes, 600)) errors.push(`${label}.notes: must be plain text of at most 600 characters`);
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
    errors.push(`${label}.targets: must list at least one artifact`);
    return undefined;
  }
  const targets = [];
  const seenTargets = new Set();
  raw.targets.forEach((artifact, i) => {
    const at = `${label}.targets[${i}]`;
    if (!isObject(artifact)) return errors.push(`${at}: must be an object`);
    for (const key of unknownKeys(artifact, ['target', 'url', 'size', 'sha256', 'effectiveAuthority'])) errors.push(`${at}.${key}: is not an artifact field`);
    if (!TARGETS.includes(artifact.target)) errors.push(`${at}.target: must be one of ${TARGETS.join(', ')}`);
    else if (seenTargets.has(artifact.target)) errors.push(`${at}.target: '${artifact.target}' is listed twice`);
    seenTargets.add(artifact.target);
    const urlProblem = httpsUrlProblem(artifact.url);
    if (urlProblem) errors.push(`${at}.url: ${urlProblem}`);
    if (!Number.isSafeInteger(artifact.size) || artifact.size < 1 || artifact.size > ARTIFACT_MAX_BYTES) {
      errors.push(`${at}.size: must be the exact byte size (1 to ${ARTIFACT_MAX_BYTES})`);
    }
    if (typeof artifact.sha256 !== 'string' || !SHA256.test(artifact.sha256)) {
      errors.push(`${at}.sha256: must be 64 lower-case hex characters`);
    } else {
      const owner = seenDigests.get(artifact.sha256);
      const here = `${extensionId}@${raw.version} ${artifact.target}`;
      if (owner && owner !== here) errors.push(`${at}.sha256: is also listed for ${owner}; every package needs its own digest`);
      seenDigests.set(artifact.sha256, here);
    }
    checkEffectiveAuthority(errors, `${at}.effectiveAuthority`, artifact.effectiveAuthority);
    targets.push({
      target: artifact.target,
      url: artifact.url,
      size: artifact.size,
      sha256: artifact.sha256,
      effectiveAuthority: artifact.effectiveAuthority
    });
  });
  const release = { version: raw.version, publishedAt: raw.publishedAt, engines: { mousse: raw.engines?.mousse }, targets: targets.sort((a, b) => byString(a.target, b.target)) };
  if (raw.yanked === true) release.yanked = true;
  if (raw.notes !== undefined) release.notes = raw.notes;
  return release;
}

function readExtensions(repoDir, publisherIds, errors) {
  const dir = join(repoDir, 'extensions');
  if (!existsSync(dir)) return [];
  const extensions = [];
  const seenDigests = new Map();
  for (const name of readdirSync(dir).sort(byString)) {
    if (!statSync(join(dir, name)).isDirectory()) continue;
    const base = `extensions/${name}`;
    if (!EXTENSION_ID.test(name)) {
      errors.push(`${base}: '${name}' is not a valid extension id (<publisher>.<name>, lower case)`);
      continue;
    }
    const listing = readJson(join(dir, name, 'listing.json'), errors, `${base}/listing.json`);
    const releasesRaw = readJson(join(dir, name, 'releases.json'), errors, `${base}/releases.json`);
    if (listing === undefined) continue;
    const label = `${base}/listing.json`;
    if (!isObject(listing)) {
      errors.push(`${label}: must be an object`);
      continue;
    }
    const allowed = ['id', 'publisher', 'name', 'summary', 'categories', 'iconUrl', 'screenshots', 'homepageUrl', 'license', 'description', 'features', 'examples'];
    for (const key of unknownKeys(listing, allowed)) errors.push(`${label}.${key}: is not a listing field`);
    if (listing.id !== undefined && listing.id !== name) errors.push(`${label}.id: '${listing.id}' must match the folder name '${name}'`);
    const publisher = listing.publisher ?? name.split('.')[0];
    if (!name.startsWith(`${publisher}.`)) errors.push(`${label}.publisher: the extension id '${name}' must start with '${publisher}.'`);
    if (!publisherIds.has(publisher)) errors.push(`${label}.publisher: '${publisher}' has no publishers/${publisher}.json`);
    if (!isText(listing.name, 80)) errors.push(`${label}.name: is required (at most 80 characters)`);
    if (!isText(listing.summary, 500)) errors.push(`${label}.summary: is required (at most 500 characters)`);
    if (listing.categories !== undefined && !(Array.isArray(listing.categories) && listing.categories.length <= 16 && listing.categories.every((c) => isText(c, 40)))) {
      errors.push(`${label}.categories: must be at most 16 names of at most 40 characters`);
    }
    for (const field of ['iconUrl', 'homepageUrl']) {
      const problem = listing[field] === undefined ? undefined : httpsUrlProblem(listing[field]);
      if (problem) errors.push(`${label}.${field}: ${problem}`);
    }
    let screenshots;
    if (listing.screenshots !== undefined) {
      if (!Array.isArray(listing.screenshots) || listing.screenshots.length > 6) {
        errors.push(`${label}.screenshots: must be an array of at most 6 screenshots`);
      } else {
        screenshots = [];
        listing.screenshots.forEach((rawShot, idx) => {
          const shotAt = `${label}.screenshots[${idx}]`;
          if (!isObject(rawShot)) {
            errors.push(`${shotAt}: must be an object`);
            return;
          }
          for (const key of unknownKeys(rawShot, ['url', 'alt'])) errors.push(`${shotAt}.${key}: is not a screenshot field`);
          const urlProblem = typeof rawShot.url === 'string' ? httpsUrlProblem(rawShot.url) : 'is required';
          if (urlProblem) errors.push(`${shotAt}.url: ${urlProblem}`);
          if (rawShot.alt !== undefined && !isText(rawShot.alt, 200)) errors.push(`${shotAt}.alt: must be at most 200 characters`);
          if (!urlProblem) screenshots.push({ url: rawShot.url, ...(rawShot.alt !== undefined ? { alt: rawShot.alt } : {}) });
        });
      }
    }
    if (listing.license !== undefined && !isText(listing.license, 128)) errors.push(`${label}.license: must be at most 128 characters`);
    if (listing.description !== undefined && !isText(listing.description, 4000)) errors.push(`${label}.description: must be plain text of at most 4000 characters`);
    if (listing.examples !== undefined && !(Array.isArray(listing.examples) && listing.examples.length <= 6 && listing.examples.every((example) => isText(example, 200)))) {
      errors.push(`${label}.examples: must be at most 6 lines of at most 200 characters`);
    }
    if (listing.features !== undefined && !(Array.isArray(listing.features) && listing.features.length <= 8)) {
      errors.push(`${label}.features: must be an array of at most 8 features`);
    } else {
      (listing.features ?? []).forEach((feature, idx) => {
        const at = `${label}.features[${idx}]`;
        if (!isObject(feature)) return errors.push(`${at}: must be an object`);
        for (const key of unknownKeys(feature, ['title', 'detail', 'icon'])) errors.push(`${at}.${key}: is not a feature field`);
        if (!isText(feature.title, 60)) errors.push(`${at}.title: is required (at most 60 characters)`);
        if (feature.detail !== undefined && !isText(feature.detail, 200)) errors.push(`${at}.detail: must be at most 200 characters`);
        if (feature.icon !== undefined && !FEATURE_ICONS.includes(feature.icon)) errors.push(`${at}.icon: must be one of ${FEATURE_ICONS.join(', ')}`);
      });
    }

    if (releasesRaw === undefined) continue;
    const releaseList = listOf(releasesRaw, 'releases');
    if (!releaseList || releaseList.length === 0) {
      errors.push(`${base}/releases.json: must be a non-empty list of releases (or { "releases": [...] })`);
      continue;
    }
    const versions = [];
    const seenVersions = new Set();
    releaseList.forEach((raw, i) => {
      const release = readRelease(errors, `${base}/releases.json[${i}]`, raw, seenDigests, name);
      if (!release) return;
      if (seenVersions.has(release.version)) errors.push(`${base}/releases.json[${i}].version: '${release.version}' is listed twice`);
      seenVersions.add(release.version);
      versions.push(release);
    });
    const valid = versions.every((release) => parseSemver(release.version));
    if (valid) versions.sort((a, b) => compareSemver(b.version, a.version));

    const entry = { id: name, publisher, name: listing.name, summary: listing.summary };
    if (listing.categories !== undefined) entry.categories = listing.categories;
    if (listing.iconUrl !== undefined) entry.iconUrl = listing.iconUrl;
    if (screenshots !== undefined && screenshots.length > 0) entry.screenshots = screenshots;
    if (listing.homepageUrl !== undefined) entry.homepageUrl = listing.homepageUrl;
    for (const field of ['license', 'description', 'features', 'examples']) if (listing[field] !== undefined) entry[field] = listing[field];
    entry.versions = versions;
    extensions.push(entry);
  }
  return extensions;
}

function readRevocations(repoDir, errors) {
  const path = join(repoDir, 'revocations.json');
  if (!existsSync(path)) return [];
  const raw = readJson(path, errors, 'revocations.json');
  if (raw === undefined) return [];
  const list = listOf(raw, 'revocations');
  if (!list) {
    errors.push('revocations.json: must be a list (or { "revocations": [...] })');
    return [];
  }
  const keys = ['extensionId', 'version', 'sha256', 'publisherId', 'reason', 'revokedAt'];
  return list.map((row, i) => {
    const at = `revocations.json[${i}]`;
    if (!isObject(row)) {
      errors.push(`${at}: must be an object`);
      return undefined;
    }
    for (const key of unknownKeys(row, keys)) errors.push(`${at}.${key}: is not a revocation field`);
    if (row.extensionId === undefined && row.publisherId === undefined) errors.push(`${at}: must name an extensionId or a publisherId`);
    if (row.extensionId !== undefined && (typeof row.extensionId !== 'string' || !EXTENSION_ID.test(row.extensionId))) errors.push(`${at}.extensionId: is not a valid extension id`);
    if (row.publisherId !== undefined && (typeof row.publisherId !== 'string' || !PUBLISHER_ID.test(row.publisherId))) errors.push(`${at}.publisherId: is not a valid publisher id`);
    if (row.version !== undefined && !parseSemver(row.version)) errors.push(`${at}.version: is not a strict semver version`);
    if (row.sha256 !== undefined && (typeof row.sha256 !== 'string' || !SHA256.test(row.sha256))) errors.push(`${at}.sha256: must be 64 lower-case hex characters`);
    if (!isText(row.reason, 500)) errors.push(`${at}.reason: is required (at most 500 characters)`);
    if (!isIsoDate(row.revokedAt)) errors.push(`${at}.revokedAt: must be an ISO date-time`);
    const out = {};
    for (const key of keys) if (row[key] !== undefined) out[key] = row[key];
    return out;
  }).filter(Boolean);
}

/** Published artifacts are immutable: the same extension@version@target must keep its url, size and digest. */
function checkAppendOnly(previous, extensions, errors) {
  const next = new Map();
  for (const entry of extensions) for (const release of entry.versions) for (const artifact of release.targets) next.set(`${entry.id}@${release.version} ${artifact.target}`, artifact);
  for (const entry of previous?.extensions ?? []) {
    for (const release of entry.versions ?? []) {
      for (const artifact of release.targets ?? []) {
        const key = `${entry.id}@${release.version} ${artifact.target}`;
        const now = next.get(key);
        if (!now) errors.push(`${key}: was published before and is gone; mark the release "yanked": true or revoke it instead`);
        else if (now.sha256 !== artifact.sha256 || now.size !== artifact.size) errors.push(`${key}: was published with a different sha256 or size; publish a new version instead`);
      }
    }
  }
}

function readPrevious(outDir) {
  const path = join(outDir, 'registry.json');
  if (!existsSync(path)) return undefined;
  const previous = JSON.parse(readFileSync(path, 'utf8'));
  if (!isObject(previous) || !Number.isSafeInteger(previous.catalogVersion)) throw new UsageError(`${path} exists but has no catalogVersion`);
  return previous;
}

// ---------- building, signing, verifying ----------

class UsageError extends Error {}

/**
 * Validates the repository and compiles the catalog. Returns `{ errors }` when anything is wrong, else
 * `{ catalog, bytes }` where `bytes` are the exact UTF-8 bytes to write and sign.
 */
export function buildRegistry({ repoDir, outDir, registryId, catalogVersion, ttlDays = 14, now = new Date() }) {
  const errors = [];
  const previous = outDir ? readPrevious(outDir) : undefined;
  const publishers = readPublishers(repoDir, errors);
  const extensions = readExtensions(repoDir, new Set(publishers.map((p) => p.id)), errors);
  const revocations = readRevocations(repoDir, errors);
  if (previous) checkAppendOnly(previous, extensions, errors);

  const id = registryId ?? previous?.registryId ?? DEFAULT_REGISTRY_ID;
  if (!PUBLISHER_ID.test(id)) errors.push(`--registry-id: '${id}' is not a valid registry id`);
  let version = catalogVersion;
  if (version === undefined) version = previous ? previous.catalogVersion + 1 : 1;
  else if (previous && version <= previous.catalogVersion) {
    errors.push(`--catalog-version: ${version} must be above the previous catalog version ${previous.catalogVersion}`);
  }
  if (!Number.isSafeInteger(version) || version < 1) errors.push('--catalog-version: must be a positive integer');
  if (!(ttlDays > 0 && ttlDays <= 365)) errors.push('--ttl-days: must be above 0 and at most 365');
  if (errors.length > 0) return { errors };

  const catalog = {
    schemaVersion: 1,
    registryId: id,
    catalogVersion: version,
    generatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + Math.round(ttlDays * DAY_MS)).toISOString(),
    publishers: publishers.sort((a, b) => byString(a.id, b.id)),
    extensions: extensions.sort((a, b) => byString(a.id, b.id)),
    revocations
  };
  const bytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  return { errors: [], catalog, bytes };
}

function loadPrivateKey(pem) {
  let key;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new UsageError('The signing key is not a valid PEM private key.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new UsageError('The signing key must be an Ed25519 key.');
  return key;
}

function loadPublicKey(pem) {
  let key;
  try {
    key = createPublicKey({ key: pem, format: 'pem' });
  } catch {
    throw new UsageError('The public key is not a valid SPKI PEM key.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new UsageError('The public key must be an Ed25519 key.');
  return key;
}

/** The `registry.sig.json` envelope: a raw detached Ed25519 signature over `bytes`. */
export function signCatalog(bytes, privateKeyPem, keyId) {
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw new UsageError(`--key-id: '${keyId}' must be 1-128 of A-Z a-z 0-9 . _ -`);
  const signature = cryptoSign(null, bytes, loadPrivateKey(privateKeyPem));
  return { schemaVersion: 1, algorithm: 'ed25519', keyId, signatureBase64: signature.toString('base64') };
}

/** Checks a built output folder: envelope shape, key id, signature over the exact bytes, and freshness. */
export function verifyRegistryDir({ outDir, publicKeyPem, keyId, now = new Date(), allowExpired = false }) {
  const errors = [];
  let bytes;
  let envelope;
  try {
    bytes = readFileSync(join(outDir, 'registry.json'));
  } catch {
    return { ok: false, errors: ['registry.json: is missing'] };
  }
  try {
    envelope = JSON.parse(readFileSync(join(outDir, 'registry.sig.json'), 'utf8'));
  } catch {
    return { ok: false, errors: ['registry.sig.json: is missing or not valid JSON'] };
  }
  if (
    !isObject(envelope) || unknownKeys(envelope, ['schemaVersion', 'algorithm', 'keyId', 'signatureBase64']).length > 0 ||
    envelope.schemaVersion !== 1 || envelope.algorithm !== 'ed25519' ||
    typeof envelope.keyId !== 'string' || !KEY_ID.test(envelope.keyId) ||
    typeof envelope.signatureBase64 !== 'string' || !SIGNATURE_BASE64.test(envelope.signatureBase64)
  ) {
    return { ok: false, errors: ['registry.sig.json: is not a { schemaVersion: 1, algorithm: "ed25519", keyId, signatureBase64 } envelope'] };
  }
  if (keyId !== undefined && envelope.keyId !== keyId) errors.push(`registry.sig.json: signed with key '${envelope.keyId}', expected '${keyId}'`);
  if (!cryptoVerify(null, bytes, loadPublicKey(publicKeyPem), Buffer.from(envelope.signatureBase64, 'base64'))) {
    errors.push('registry.sig.json: the signature does not match registry.json');
  }
  let catalog;
  try {
    catalog = JSON.parse(bytes.toString('utf8'));
  } catch {
    errors.push('registry.json: is not valid JSON');
  }
  if (catalog !== undefined) {
    if (!isObject(catalog) || catalog.schemaVersion !== 1 || !Number.isSafeInteger(catalog.catalogVersion) || catalog.catalogVersion < 1) {
      errors.push('registry.json: is not a schemaVersion 1 catalog with a catalogVersion');
    } else if (!isIsoDate(catalog.generatedAt) || !isIsoDate(catalog.expiresAt) || Date.parse(catalog.expiresAt) <= Date.parse(catalog.generatedAt)) {
      errors.push('registry.json: generatedAt and expiresAt must be ISO date-times with expiresAt after generatedAt');
    } else if (!allowExpired && now.getTime() >= Date.parse(catalog.expiresAt)) {
      errors.push(`registry.json: expired at ${catalog.expiresAt}; rebuild and re-sign it`);
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, errors: [], keyId: envelope.keyId, catalogVersion: catalog.catalogVersion };
}

/** Writes `<keyId>.private.pem` (mode 0600, never overwritten) and `<keyId>.public.pem`. */
export function generateKeypair(dir, keyId) {
  if (!KEY_ID.test(keyId)) throw new UsageError(`--key-id: '${keyId}' must be 1-128 of A-Z a-z 0-9 . _ -`);
  mkdirSync(dir, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePath = join(dir, `${keyId}.private.pem`);
  const publicPath = join(dir, `${keyId}.public.pem`);
  if (existsSync(privatePath) || existsSync(publicPath)) throw new UsageError(`${privatePath} or ${publicPath} already exists; pick another --key-id`);
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600, flag: 'wx' });
  writeFileSync(publicPath, publicPem, { flag: 'wx' });
  return { privatePath, publicPath, publicPem };
}

function writeAtomic(path, data) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

// ---------- CLI ----------

function parseArgs(argv) {
  const flags = { _: [] };
  const valued = new Set(['repo', 'out', 'registry-id', 'catalog-version', 'ttl-days', 'now', 'private-key', 'key-id', 'verify', 'public-key', 'generate-keypair']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      flags._.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (valued.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      flags[name] = value;
    } else if (['check', 'allow-expired', 'help'].includes(name)) {
      flags[name] = true;
    } else {
      throw new UsageError(`Unknown option --${name}`);
    }
  }
  return flags;
}

function parseNow(value) {
  if (value === undefined) return new Date();
  if (!isIsoDate(value)) throw new UsageError('--now must be an ISO date-time');
  return new Date(value);
}

function parseNumber(value, name, integer) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || (integer && !Number.isSafeInteger(number))) throw new UsageError(`--${name} must be a${integer ? 'n integer' : ' number'}`);
  return number;
}

/** Runs the CLI. Returns the exit code instead of exiting, so tests can call it in-process. */
export async function main(argv = process.argv.slice(2), io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`), env: process.env }) {
  try {
    const flags = parseArgs(argv);
    if (flags.help) {
      io.out(HELP);
      return 0;
    }
    if (flags['generate-keypair']) {
      const keyId = flags['key-id'] ?? 'registry-key-1';
      const { privatePath, publicPath, publicPem } = generateKeypair(resolve(flags['generate-keypair']), keyId);
      io.out(`Wrote ${privatePath} (keep it secret, e.g. as a CI secret) and ${publicPath}.`);
      io.out(`Pin this public key in Mousse under key id '${keyId}':\n${publicPem.trim()}`);
      return 0;
    }
    if (flags.verify) {
      if (!flags['public-key']) throw new UsageError('--verify needs --public-key <pem>');
      const result = verifyRegistryDir({
        outDir: resolve(flags.verify),
        publicKeyPem: readFileSync(resolve(flags['public-key']), 'utf8'),
        keyId: flags['key-id'],
        now: parseNow(flags.now),
        allowExpired: flags['allow-expired'] === true
      });
      if (!result.ok) {
        for (const error of result.errors) io.err(`error: ${error}`);
        return 1;
      }
      io.out(`Verified registry.json (catalog version ${result.catalogVersion}) signed by '${result.keyId}'.`);
      return 0;
    }

    if (flags._.length > 1 || (flags._.length === 1 && flags._[0] !== 'build')) throw new UsageError(`Unknown command ${flags._.join(' ')}`);
    const repoDir = resolve(flags.repo ?? '.');
    if (!existsSync(repoDir)) throw new UsageError(`--repo ${repoDir} does not exist`);
    const outDir = resolve(flags.out ?? join(repoDir, 'dist'));
    const keyPem = flags.check ? undefined : flags['private-key'] ? readFileSync(resolve(flags['private-key']), 'utf8') : io.env?.MOUSSE_REGISTRY_SIGNING_KEY;
    if (!flags.check && !keyPem) throw new UsageError('Signing needs --private-key <pem> or MOUSSE_REGISTRY_SIGNING_KEY (or use --check)');
    if (!flags.check && !flags['key-id']) throw new UsageError('Signing needs --key-id <id>');

    const result = buildRegistry({
      repoDir,
      outDir,
      registryId: flags['registry-id'],
      catalogVersion: parseNumber(flags['catalog-version'], 'catalog-version', true),
      ttlDays: parseNumber(flags['ttl-days'], 'ttl-days', false) ?? 14,
      now: parseNow(flags.now)
    });
    if (result.errors.length > 0) {
      for (const error of result.errors) io.err(`error: ${error}`);
      io.err(`${result.errors.length} problem(s); nothing was written.`);
      return 1;
    }
    const { catalog, bytes } = result;
    const summary = `${catalog.extensions.length} extension(s), ${catalog.publishers.length} publisher(s), ${catalog.revocations.length} revocation(s)`;
    if (flags.check) {
      io.out(`OK: ${summary}.`);
      return 0;
    }
    const envelope = signCatalog(bytes, keyPem, flags['key-id']);
    // Self-check before publishing: the derived public key must verify what we are about to write.
    const publicKey = createPublicKey(loadPrivateKey(keyPem));
    if (!cryptoVerify(null, bytes, publicKey, Buffer.from(envelope.signatureBase64, 'base64'))) throw new Error('The fresh signature did not verify.');
    mkdirSync(outDir, { recursive: true });
    writeAtomic(join(outDir, 'registry.json'), bytes);
    writeAtomic(join(outDir, 'registry.sig.json'), `${JSON.stringify(envelope, null, 2)}\n`);
    io.out(`Built catalog version ${catalog.catalogVersion} (${summary}), expires ${catalog.expiresAt}, signed by '${envelope.keyId}' → ${outDir}`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`error: ${error.message}\n\n${HELP}`);
      return 2;
    }
    io.err(`error: ${error?.message ?? error}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
