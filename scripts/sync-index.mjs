#!/usr/bin/env node

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const INDEX_PATH = fileURLToPath(new URL("../index.json", import.meta.url));
const NPM_REGISTRY = "https://registry.npmjs.org";
const GITHUB_API = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 3;

const NPM_HEADERS = {
  Accept: "application/vnd.npm.install-v1+json",
  "User-Agent": "dsh-plugin-index-sync",
};

const GITHUB_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "dsh-plugin-index-sync",
  "X-GitHub-Api-Version": "2022-11-28",
};

if (GITHUB_TOKEN) {
  GITHUB_HEADERS.Authorization = `Bearer ${GITHUB_TOKEN}`;
}

const ALLOWED_CHANGE_PATTERNS = [
  /^plugins\[\d+\]\.versions\[0\]\.(?:version|publishTimestamp)$/,
  /^plugins\[\d+\]\.versions\[0\]\.source\.(?:type|url|commit)$/,
  /^plugins\[\d+\]\.versions\[0\]\.engines\.dsh$/,
];

class PluginSkipError extends Error {}

class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function log(message) {
  console.log(`[sync-index] ${message}`);
}

function warn(message) {
  console.warn(`[sync-index] ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeResponseBody(body) {
  return body.replace(/\s+/g, " ").trim().slice(0, 300);
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryDelay(response, attempt) {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 10_000);
    }

    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {
      return Math.min(Math.max(0, date - Date.now()), 10_000);
    }
  }

  return attempt * 1000;
}

async function request(url, { headers, label }) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;

    try {
      response = await fetch(url, { headers, signal: controller.signal });
    } catch (error) {
      const reason =
        error?.name === "AbortError"
          ? `timed out after ${REQUEST_TIMEOUT_MS}ms`
          : error?.cause?.code || error?.message || String(error);
      lastError = new Error(`${label} request failed: ${reason}`);

      if (attempt < MAX_ATTEMPTS) {
        await sleep(attempt * 1000);
        continue;
      }

      throw lastError;
    } finally {
      clearTimeout(timeout);
    }

    if (response.ok) {
      return response;
    }

    const body = sanitizeResponseBody(await response.text().catch(() => ""));
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit|abuse/i.test(body)));
    const retryable =
      response.status === 408 ||
      response.status === 425 ||
      response.status >= 500 ||
      rateLimited;

    if (retryable && attempt < MAX_ATTEMPTS) {
      await sleep(retryDelay(response, attempt));
      continue;
    }

    throw new HttpError(
      `${label} failed with HTTP ${response.status}${body ? `: ${body}` : ""}`,
      response.status,
    );
  }

  throw lastError ?? new Error(`${label} failed`);
}

async function getJson(url, { headers, label }) {
  const response = await request(url, { headers, label });

  try {
    return await response.json();
  } catch {
    throw new HttpError(`${label} returned invalid JSON`, response.status);
  }
}

async function githubGetJson(url, { label, notFoundMessage }) {
  try {
    return await getJson(url, { headers: GITHUB_HEADERS, label });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && notFoundMessage) {
      throw new PluginSkipError(notFoundMessage);
    }

    throw error;
  }
}

function parseSemver(version) {
  if (typeof version !== "string") {
    return null;
  }

  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      version,
    );

  if (!match) {
    return null;
  }

  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareDecimalStrings(left, right) {
  const normalizedLeft = left.replace(/^0+/, "") || "0";
  const normalizedRight = right.replace(/^0+/, "") || "0";

  if (normalizedLeft.length !== normalizedRight.length) {
    return normalizedLeft.length < normalizedRight.length ? -1 : 1;
  }

  if (normalizedLeft === normalizedRight) {
    return 0;
  }

  return normalizedLeft < normalizedRight ? -1 : 1;
}

function compareSemver(leftVersion, rightVersion) {
  const left = parseSemver(leftVersion);
  const right = parseSemver(rightVersion);

  if (!left || !right) {
    throw new Error(`Cannot compare invalid semver values: ${leftVersion} and ${rightVersion}`);
  }

  for (const part of ["major", "minor", "patch"]) {
    const result = compareDecimalStrings(left[part], right[part]);
    if (result !== 0) {
      return result;
    }
  }

  if (left.prerelease.length === 0 && right.prerelease.length === 0) {
    return 0;
  }

  if (left.prerelease.length === 0) {
    return 1;
  }

  if (right.prerelease.length === 0) {
    return -1;
  }

  const sharedLength = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const leftIdentifier = left.prerelease[index];
    const rightIdentifier = right.prerelease[index];

    if (leftIdentifier === rightIdentifier) {
      continue;
    }

    const leftIsNumeric = /^\d+$/.test(leftIdentifier);
    const rightIsNumeric = /^\d+$/.test(rightIdentifier);

    if (leftIsNumeric && rightIsNumeric) {
      return compareDecimalStrings(leftIdentifier, rightIdentifier);
    }

    if (leftIsNumeric !== rightIsNumeric) {
      return leftIsNumeric ? -1 : 1;
    }

    return leftIdentifier < rightIdentifier ? -1 : 1;
  }

  if (left.prerelease.length === right.prerelease.length) {
    return 0;
  }

  return left.prerelease.length < right.prerelease.length ? -1 : 1;
}

function parseGitHubRepositoryUrl(value, pluginName) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new PluginSkipError(`repository.url "${value}" is not a valid URL`);
  }

  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new PluginSkipError(`repository.url "${value}" is not a public github.com HTTPS URL`);
  }

  const segments = url.pathname.split("/").filter(Boolean);
  const owner = segments[0];
  const repo = segments[1]?.replace(/\.git$/i, "");

  if (
    segments.length !== 2 ||
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !/^[A-Za-z0-9-]+$/.test(owner) ||
    !/^[A-Za-z0-9._-]+$/.test(repo)
  ) {
    throw new PluginSkipError(`repository.url "${value}" is not a supported GitHub repository URL`);
  }

  return {
    owner,
    repo,
    url: `https://github.com/${owner}/${repo}`,
    apiUrl: `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
  };
}

async function fetchNpmLatest(packageName) {
  const encodedName = encodeURIComponent(packageName);
  const url = `${NPM_REGISTRY}/${encodedName}`;

  let metadata;
  try {
    metadata = await getJson(url, {
      headers: NPM_HEADERS,
      label: `npm registry (${packageName})`,
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new PluginSkipError(`npm package ${packageName} was not found`);
    }

    throw error;
  }

  const latest = metadata?.["dist-tags"]?.latest;
  if (typeof latest !== "string" || latest.length === 0) {
    throw new PluginSkipError(`npm package ${packageName} has no dist-tags.latest`);
  }

  return latest;
}

async function fetchTagCommit(repository, tagName) {
  const ref = await githubGetJson(
    `${repository.apiUrl}/git/ref/tags/${encodeURIComponent(tagName)}`,
    {
      label: `GitHub tag ref ${repository.owner}/${repository.repo}@${tagName}`,
      notFoundMessage: `tag ${tagName} does not exist`,
    },
  );

  let target = ref?.object;

  for (let depth = 0; target?.type === "tag"; depth += 1) {
    if (depth >= 8 || typeof target.sha !== "string") {
      throw new PluginSkipError(`tag ${tagName} has an invalid annotated tag chain`);
    }

    const tagObject = await githubGetJson(
      `${repository.apiUrl}/git/tags/${encodeURIComponent(target.sha)}`,
      {
        label: `GitHub tag object ${repository.owner}/${repository.repo}@${target.sha}`,
        notFoundMessage: `annotated tag object ${target.sha} for ${tagName} does not exist`,
      },
    );
    target = tagObject?.object;
  }

  if (
    !target ||
    target.type !== "commit" ||
    typeof target.sha !== "string" ||
    !/^[0-9a-f]{40}$/i.test(target.sha)
  ) {
    throw new PluginSkipError(`tag ${tagName} does not point to a commit`);
  }

  return target.sha.toLowerCase();
}

async function fetchCommitTimestamp(repository, tagName, commitSha) {
  const commit = await githubGetJson(
    `${repository.apiUrl}/commits/${encodeURIComponent(commitSha)}`,
    {
      label: `GitHub commit ${repository.owner}/${repository.repo}@${commitSha}`,
      notFoundMessage: `commit ${commitSha} for tag ${tagName} does not exist`,
    },
  );

  if (typeof commit?.sha !== "string" || commit.sha.toLowerCase() !== commitSha) {
    throw new PluginSkipError(`GitHub returned an unexpected commit for tag ${tagName}`);
  }

  const date = commit?.commit?.committer?.date;
  const milliseconds = typeof date === "string" ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(milliseconds)) {
    throw new PluginSkipError(`commit ${commitSha} for tag ${tagName} has no valid commit timestamp`);
  }

  return Math.floor(milliseconds / 1000);
}

async function fetchPackageJson(repository, tagName) {
  const contents = await githubGetJson(
    `${repository.apiUrl}/contents/package.json?ref=${encodeURIComponent(tagName)}`,
    {
      label: `GitHub package.json ${repository.owner}/${repository.repo}@${tagName}`,
      notFoundMessage: `package.json at tag ${tagName} does not exist`,
    },
  );

  let encodedPackage = contents;
  if (encodedPackage?.encoding !== "base64" && typeof encodedPackage?.sha === "string") {
    encodedPackage = await githubGetJson(
      `${repository.apiUrl}/git/blobs/${encodeURIComponent(encodedPackage.sha)}`,
      {
        label: `GitHub package.json blob ${repository.owner}/${repository.repo}@${encodedPackage.sha}`,
        notFoundMessage: `package.json blob at tag ${tagName} does not exist`,
      },
    );
  }

  if (encodedPackage?.encoding !== "base64" || typeof encodedPackage?.content !== "string") {
    throw new PluginSkipError(`package.json at tag ${tagName} could not be decoded`);
  }

  let packageJson;
  try {
    const source = Buffer.from(encodedPackage.content.replace(/\s+/g, ""), "base64")
      .toString("utf8")
      .replace(/^\uFEFF/, "");
    packageJson = JSON.parse(source);
  } catch {
    throw new PluginSkipError(`package.json at tag ${tagName} is not valid JSON`);
  }

  if (!isPlainObject(packageJson)) {
    throw new PluginSkipError(`package.json at tag ${tagName} is not a JSON object`);
  }

  return packageJson;
}

function readDshEngine(packageJson, pluginName) {
  if (packageJson.engines === undefined) {
    return null;
  }

  if (!isPlainObject(packageJson.engines)) {
    throw new PluginSkipError(`${pluginName} package.json engines must be an object`);
  }

  const dshEngine = packageJson.engines.dsh;
  if (dshEngine === undefined) {
    return null;
  }

  if (typeof dshEngine !== "string" || dshEngine.trim().length === 0) {
    throw new PluginSkipError(`${pluginName} package.json engines.dsh must be a non-empty string`);
  }

  return dshEngine;
}

async function syncPlugin(plugin, pluginIndex) {
  if (!isPlainObject(plugin)) {
    throw new PluginSkipError(`plugins[${pluginIndex}] is not an object`);
  }

  const { name } = plugin;
  if (typeof name !== "string" || name.length === 0) {
    throw new PluginSkipError(`plugins[${pluginIndex}] has no valid name`);
  }

  if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) {
    throw new PluginSkipError(`${name} has no versions[0] entry`);
  }

  const entry = plugin.versions[0];
  if (!isPlainObject(entry)) {
    throw new PluginSkipError(`${name} versions[0] is not an object`);
  }

  const currentVersion = entry.version;
  if (!parseSemver(currentVersion)) {
    throw new PluginSkipError(`${name} has invalid indexed version "${currentVersion}"`);
  }

  if (typeof plugin.repository?.url !== "string") {
    throw new PluginSkipError(`${name} has no repository.url`);
  }
  const repository = parseGitHubRepositoryUrl(plugin.repository.url, name);

  const npmLatest = await fetchNpmLatest(name);
  if (!parseSemver(npmLatest)) {
    throw new PluginSkipError(`${name} npm dist-tags.latest "${npmLatest}" is not valid semver`);
  }

  const versionComparison = compareSemver(npmLatest, currentVersion);
  if (versionComparison < 0) {
    throw new PluginSkipError(
      `npm dist-tags.latest ${npmLatest} is older than indexed ${currentVersion}; refusing to downgrade`,
    );
  }

  const tagName = `v${npmLatest}`;
  const targetVersion = npmLatest;
  const commitSha = await fetchTagCommit(repository, tagName);
  const publishTimestamp = await fetchCommitTimestamp(repository, tagName, commitSha);
  const packageJson = await fetchPackageJson(repository, tagName);

  if (packageJson.version !== npmLatest || packageJson.version !== targetVersion) {
    throw new PluginSkipError(
      `tag ${tagName} package.json version ${JSON.stringify(packageJson.version)} does not match npm dist-tags.latest ${npmLatest} (target ${targetVersion})`,
    );
  }

  const dshEngine = readDshEngine(packageJson, name);

  if (entry.source !== undefined && !isPlainObject(entry.source)) {
    throw new PluginSkipError(`${name} versions[0].source is not an object`);
  }
  if (entry.engines !== undefined && !isPlainObject(entry.engines)) {
    throw new PluginSkipError(`${name} versions[0].engines is not an object`);
  }

  const beforeEntry = JSON.stringify(entry);

  entry.version = targetVersion;
  entry.publishTimestamp = publishTimestamp;
  entry.source ??= {};
  entry.source.type = "git";
  entry.source.url = repository.url;
  entry.source.commit = commitSha;

  if (dshEngine === null) {
    if (entry.engines) {
      delete entry.engines.dsh;
      if (Object.keys(entry.engines).length === 0) {
        delete entry.engines;
      }
    }
  } else {
    entry.engines ??= {};
    entry.engines.dsh = dshEngine;
  }

  if (beforeEntry === JSON.stringify(entry)) {
    log(`${name}: up to date at ${targetVersion} (${commitSha.slice(0, 12)})`);
    return "unchanged";
  }

  if (currentVersion === targetVersion) {
    log(`${name}: repaired metadata for ${targetVersion} (${commitSha.slice(0, 12)})`);
    return "repaired";
  }

  log(`${name}: updated ${currentVersion} -> ${targetVersion} (${commitSha.slice(0, 12)})`);
  return "updated";
}

function collectChanges(before, after, path = "", changes = []) {
  if (Object.is(before, after)) {
    return changes;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) {
      changes.push({
        path: `${path}.length`,
        before: before.length,
        after: after.length,
      });
      return changes;
    }

    for (let index = 0; index < before.length; index += 1) {
      collectChanges(before[index], after[index], `${path}[${index}]`, changes);
    }
    return changes;
  }

  const beforeIsObject = isPlainObject(before);
  const afterIsObject = isPlainObject(after);
  const comparableAsObject =
    (beforeIsObject || before === undefined) && (afterIsObject || after === undefined);

  if (comparableAsObject) {
    const keys = new Set([
      ...Object.keys(before ?? {}),
      ...Object.keys(after ?? {}),
    ]);

    for (const key of keys) {
      const childPath = path ? `${path}.${key}` : key;
      collectChanges(before?.[key], after?.[key], childPath, changes);
    }
    return changes;
  }

  changes.push({ path, before, after });
  return changes;
}

function assertOnlyExpectedChanges(before, after) {
  const unexpected = collectChanges(before, after).filter(
    ({ path }) => !ALLOWED_CHANGE_PATTERNS.some((pattern) => pattern.test(path)),
  );

  if (unexpected.length > 0) {
    const paths = unexpected.map(({ path }) => path).join(", ");
    throw new Error(`Refusing to write index.json due to unexpected field changes: ${paths}`);
  }
}

async function writeIndexAtomically(contents) {
  const temporaryPath = `${INDEX_PATH}.${process.pid}.tmp`;

  try {
    await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o644 });
    await rename(temporaryPath, INDEX_PATH);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function parseArguments(argv) {
  const options = {
    check: false,
    dryRun: false,
    help: false,
  };

  for (const argument of argv) {
    if (argument === "--check") {
      options.check = true;
    } else if (argument === "--dry-run") {
      options.dryRun = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  return options;
}

function printUsage() {
  console.log(`Usage: node scripts/sync-index.mjs [--check | --dry-run]

Options:
  --check     Check whether index.json is current without writing it; exit 1 if changes are needed
  --dry-run   Compute updates without writing index.json
  --help      Show this help message`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  let rawIndex;
  try {
    rawIndex = await readFile(INDEX_PATH, "utf8");
  } catch (error) {
    throw new Error(`Could not read index.json: ${error.message}`);
  }

  let index;
  try {
    index = JSON.parse(rawIndex);
  } catch (error) {
    throw new Error(`index.json is not valid JSON: ${error.message}`);
  }

  if (!isPlainObject(index) || !Array.isArray(index.plugins)) {
    throw new Error("index.json must contain a plugins array");
  }

  const beforeIndex = structuredClone(index);
  const counts = {
    unchanged: 0,
    updated: 0,
    repaired: 0,
    skipped: 0,
  };

  for (const [pluginIndex, plugin] of index.plugins.entries()) {
    const pluginName =
      isPlainObject(plugin) && typeof plugin.name === "string" && plugin.name
        ? plugin.name
        : `plugins[${pluginIndex}]`;

    try {
      const result = await syncPlugin(plugin, pluginIndex);
      counts[result] += 1;
    } catch (error) {
      if (!(error instanceof PluginSkipError)) {
        throw error;
      }

      counts.skipped += 1;
      warn(`SKIP ${pluginName}: ${error.message}`);
    }
  }

  assertOnlyExpectedChanges(beforeIndex, index);

  const nextText = `${JSON.stringify(index, null, 2)}\n`;
  const fileChanged = nextText !== rawIndex;
  const summary = `${counts.updated} updated, ${counts.repaired} repaired, ${counts.unchanged} unchanged, ${counts.skipped} skipped`;

  if (!fileChanged) {
    log(`No changes to index.json (${summary})`);
    return;
  }

  if (options.check) {
    log(`index.json is out of date (${summary}); no files were written`);
    process.exitCode = 1;
    return;
  }

  if (options.dryRun) {
    log(`Dry run: index.json would be updated (${summary}); no files were written`);
    return;
  }

  await writeIndexAtomically(nextText);
  log(`Wrote index.json (${summary})`);
}

main().catch((error) => {
  console.error(`[sync-index] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
