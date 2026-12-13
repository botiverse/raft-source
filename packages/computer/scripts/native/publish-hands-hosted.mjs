#!/usr/bin/env node
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_CANDIDATE_CHANNEL, downloadHandsCandidate } from './download-hands-candidate.mjs';
import { pathToFileURL } from 'node:url';
import { createHandsClient, resolveAppAndChannel, versionCodeFromVersion } from './publish-hands-release.mjs';
import { loadHostedArtifacts, assertHostedAssetSet, verifyHostedRelease } from './hands-artifacts.mjs';

function object(value) { return typeof value === 'string' ? JSON.parse(value) : value; }
function assertBuild(build, { version, versionCode, sourceCommit }) {
  const provenance = object(build.provenance_json);
  if (build.version_name !== version || Number(build.version_code) !== versionCode || build.source !== 'ci' ||
      build.artifact_mode !== 'hands_r2' || build.product_type !== 'cli-binary' || build.release_type !== 'stable' ||
      provenance?.source_commit !== sourceCommit || provenance?.ci_provider !== 'github-actions') {
    throw new Error('existing Hands build is not the exact hosted source candidate');
  }
}
const selector = a => JSON.stringify([a.artifact_kind, a.platform, a.arch, a.variant ?? null, a.filetype]);
const assetIdentity = a => JSON.stringify([...JSON.parse(selector(a)), a.sha256, Number(a.size_bytes)]);

/** The Hands version name a publication uses for a binary that reports
 * `version`: the version itself, or a release candidate's own name
 * `<version>-rc.<n>`. The rc's bytes report `<version>` and are later
 * registered unchanged as `<version>` (installer >= the release that accepts
 * this pairing reads them as the rc). */
export function handsVersionFor(version, handsVersion = version) {
  if (handsVersion === version) return version;
  const prefix = `${version}-rc.`;
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) || !handsVersion?.startsWith(prefix) || !/^[1-9][0-9]*$/.test(handsVersion.slice(prefix.length))) {
    throw new Error(`Hands version ${handsVersion} is neither ${version} nor ${prefix}<n>`);
  }
  return handsVersion;
}

/** Upload final bytes before publishing; interrupted uploads can resume only
 * against the identical source, version and per-representation identity. */
export async function publishHosted(options) {
  if (!/^[a-f0-9]{40}$/.test(options.sourceCommit)) throw new Error('full source commit required');
  if (options.mode && !['register', 'register-or-exact-reuse', 'promote-existing'].includes(options.mode)) throw new Error('unsupported publication mode');
  if (options.mode === 'promote-existing' && options.handsVersion !== undefined) throw new Error('promotion publishes the plain version; --hands-version is for candidates');
  if (!options.runId || !options.runUrl) throw new Error('CI run identity required');
  const runUrl = new URL(options.runUrl);
  if (runUrl.protocol !== 'https:' || runUrl.username || runUrl.password || runUrl.hash || runUrl.search) throw new Error('invalid CI run URL');
  const verified = await loadHostedArtifacts(options);
  const promoting = options.mode === 'promote-existing';
  // A candidate published under its own name `<version>-rc.<n>` is promoted
  // by registering its exact bytes as a new `<version>` build; one published
  // under `<version>` itself (before 1.62.0) by releasing that same build.
  const candidateVersion = promoting ? handsVersionFor(verified.version, options.candidateVersion ?? verified.version) : null;
  const sameBuild = promoting && candidateVersion === verified.version;
  if (promoting) {
    const receipt = JSON.parse(await readFile(join(options.artifactDir, 'candidate-receipt.json'), 'utf8'));
    if (receipt.schemaVersion !== 1 || receipt.sourceSha !== options.sourceCommit || receipt.version !== verified.version ||
        typeof receipt.rcTag !== 'string' || !receipt.rcTag.startsWith(`computer-v${verified.version}-rc.`) ||
        !/^[1-9][0-9]*$/.test(receipt.rcTag.slice(`computer-v${verified.version}-rc.`.length)) ||
        (!sameBuild && receipt.rcTag !== `computer-v${candidateVersion}`) ||
        // The rc the stable tag names is the one promoted, whatever its shape.
        (options.rcTag && receipt.rcTag !== options.rcTag)) throw new Error('promotion requires exact RC candidate provenance');
    const manifest = verified.files.find(f => f.file === 'manifest.json');
    if (receipt.manifestSha256 !== manifest.sha256) throw new Error('candidate manifest identity mismatch');
    const inventoryFile = verified.files.find(f => f.file === 'candidate-inventory.json');
    if (!inventoryFile || receipt.inventorySha256 !== inventoryFile.sha256) throw new Error('candidate inventory identity mismatch');
    const inventory = JSON.parse(await readFile(inventoryFile.path, 'utf8'));
    const physical = new Map(verified.files.filter(f => !['candidate-inventory.json', 'candidate-receipt.json'].includes(f.file)).map(f => [f.file, f]));
    if (!Array.isArray(inventory) || inventory.length !== physical.size) throw new Error('candidate inventory count mismatch');
    for (const entry of inventory) {
      const file = physical.get(entry.file);
      if (!file || file.sha256 !== entry.sha256 || file.size_bytes !== entry.sizeBytes) throw new Error('candidate inventory file mismatch');
      physical.delete(entry.file);
    }
    if (!sameBuild) {
      // The new stable build must carry exactly the candidate's frozen assets.
      const candidate = (options.candidateAssets ?? []).map(assetIdentity).sort();
      if (JSON.stringify(candidate) !== JSON.stringify(verified.assets.map(assetIdentity).sort())) throw new Error('stable assets differ from the hosted candidate');
    }
  }
  if (options.expectedVersion !== verified.version) throw new Error('expected version differs from manifest');
  const handsVersion = promoting ? verified.version : handsVersionFor(verified.version, options.handsVersion ?? verified.version);
  const versionCode = versionCodeFromVersion(handsVersion);
  const api = options.api ?? createHandsClient({ apiBase: options.apiBase, token: options.token });
  const { appId, channelId } = await resolveAppAndChannel(api, options.appSlug, options.channel);
  if (!promoting && handsVersion !== verified.version) {
    // Cutover (#192): a version that already has a build under its plain name
    // was published in the old one-build-per-version shape. Its stable could
    // never register this rc's bytes as `<version>`, so refuse before the rc
    // is published and tested rather than at stable.
    const plain = ((await api('GET', `/api/apps/${appId}/builds?version_name=${encodeURIComponent(verified.version)}`)).builds ?? [])
      .filter(b => b.version_name === verified.version);
    if (plain.length) {
      const commits = await Promise.all(plain.map(async b => {
        const full = await api('GET', `/api/apps/${appId}/builds/${b.id}`);
        const provenance = typeof full.provenance_json === 'string' ? JSON.parse(full.provenance_json) : full.provenance_json;
        return provenance?.source_commit ?? 'an unknown commit';
      }));
      throw new Error(`version ${verified.version} is burned under the old scheme: Hands already has build ${verified.version} (from ${commits.join(', ')}), so ${handsVersion} could never be promoted to it; release the next version`);
    }
  }
  const identity = { version: handsVersion, versionCode, sourceCommit: options.sourceCommit };
  const response = await api('GET', `/api/apps/${appId}/builds?version_name=${encodeURIComponent(handsVersion)}`);
  const matches = (response.builds ?? []).filter(b => b.version_name === handsVersion);
  if (matches.length > 1) throw new Error('ambiguous Hands version');
  let build = matches[0];
  if (build) {
    // List responses need not carry artifact_mode; use the authoritative detail.
    build = await api('GET', `/api/apps/${appId}/builds/${build.id}`);
    assertBuild(build, identity);
  } else {
    if (sameBuild) throw new Error('hosted candidate absent; promotion cannot rebuild');
    const created = await api('POST', `/api/apps/${appId}/builds`, {
      channel_id: channelId, product_type: 'cli-binary', release_type: 'stable',
      version_name: handsVersion, version_code: versionCode, source: 'ci', status: 'pending', artifact_mode: 'hands_r2',
      asset_ingest_protocol_version: 1, required_asset_slots_json: verified.assets.map(({ artifact_kind, platform, arch, variant, filetype }) => ({ artifact_kind, platform, arch, variant, filetype })),
      build_metadata_json: { node_version: verified.nodeVersion, publisher: 'computer-hands-hosted-v1',
        ...(promoting ? { promoted_from: { version_name: candidateVersion, build_id: options.candidateBuildId ?? null } } : {}) },
      provenance_json: { source_commit: options.sourceCommit, ci_provider: 'github-actions', ci_run_id: options.runId, ci_url: options.runUrl },
    });
    build = await api('GET', `/api/apps/${appId}/builds/${created.id}`);
    assertBuild(build, identity);
  }
  const slots = object(build.required_asset_slots_json);
  if (Number(build.asset_ingest_protocol_version) !== 1 || !Array.isArray(slots) ||
      JSON.stringify(slots.map(selector).sort()) !== JSON.stringify(verified.assets.map(selector).sort())) {
    throw new Error('existing build frozen slots differ from candidate');
  }
  const path = `/api/apps/${appId}/builds/${build.id}`;
  const existing = (await api('GET', `${path}/assets`)).assets;
  if (!Array.isArray(existing)) throw new Error('invalid hosted asset list');
  const wanted = new Map(verified.assets.map(a => [selector(a), a]));
  const seen = new Set();
  for (const row of existing) {
    const key = selector(row), expected = wanted.get(key);
    if (!expected || seen.has(key)) throw new Error('existing hosted inventory differs from candidate');
    if ((row.file_hash && row.file_hash !== expected.sha256) || Number(row.size_bytes) !== expected.size_bytes) throw new Error('existing hosted declaration identity mismatch');
    seen.add(key);
  }
  if (sameBuild && seen.size !== wanted.size) throw new Error('promotion requires complete existing hosted inventory');
  for (const asset of verified.assets) {
    if (sameBuild) continue;
    // The declaration endpoint is idempotent and reports ready without a PUT.
    // Revisit even known selectors: a row can still be an unfinished upload.
    await options.uploadAsset({ api, apiBase: options.apiBase, token: options.token, appId, buildId: build.id, asset });
  }
  const finalAssets = (await api('GET', `${path}/assets`)).assets;
  assertHostedAssetSet(finalAssets, verified.assets);
  if (build.status !== 'succeeded') await api('PATCH', path, { status: 'succeeded' });
  // Platform activation must atomically bind this exact hosted asset set. The
  // adapter is supplied by the supported Hands publication protocol, never an
  // external-target registration or a CDN fallback.
  const release = await options.activateRelease({ api, appId, buildId: build.id, channelId, version: handsVersion, versionCode, assets: finalAssets });
  try {
    await verifyHostedRelease({ origin: options.apiBase, appSlug: options.appSlug, releaseId: release.id, assets: verified.assets, fetchImpl: options.publicFetch });
  } catch (error) {
    // Activation already happened; say so, or a red job reads as "not published".
    error.message = `release ${release.id} (${handsVersion}) is ACTIVE on ${options.channel}; public readback failed: ${error.message}`;
    throw error;
  }
  return { version: verified.version, hands_version: handsVersion, ...(promoting ? { promoted_from: candidateVersion } : {}), source_commit: options.sourceCommit, build_id: build.id, release_id: release.id, channel: options.channel,
    hosted_files: verified.files.map(({ file, sha256, size_bytes }) => ({ file, sha256, size_bytes })), status: 'hosted-and-public-bytes-verified' };
}

async function main() {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    if (!process.argv[i].startsWith('--') || !process.argv[i + 1]) throw new Error('expected --option value');
    args[process.argv[i].slice(2)] = process.argv[i + 1];
  }
  // Kept separate from inventory/release logic so transport changes do not
  // change the byte and identity gates above.
  const { uploadAsset, activateRelease } = await import('./hands-hosted-transport.mjs');
  const options = { manifestPath: args.manifest, artifactDir: args['artifact-dir'], appSlug: args.app,
    channel: args.channel, expectedVersion: args['expected-version'], sourceCommit: args['source-commit'],
    runId: args['run-id'], runUrl: args['run-url'], mode: args.mode,
    // Candidates only: the Hands version name, `<version>-rc.<n>` for an RC.
    handsVersion: args['hands-version'],
    // Promotion only: the rc tag the stable tag's message names (empty: none).
    rcTag: args['rc-tag'] || undefined,
    // Promotion only: the channel the release candidate was published to.
    candidateChannel: args['candidate-channel'] ?? DEFAULT_CANDIDATE_CHANNEL,
    apiBase: process.env.HANDS_API ?? 'https://hands.build', token: process.env.HANDS_BEARER_TOKEN,
    uploadAsset, activateRelease };
  options.api = createHandsClient({ apiBase: options.apiBase, token: options.token });
  let candidateDir;
  try {
    if (options.mode === 'promote-existing' && !options.manifestPath) {
      candidateDir = await mkdtemp(join(tmpdir(), 'hands-candidate-'));
      Object.assign(options, await downloadHandsCandidate({ ...options, version: options.expectedVersion, dir: candidateDir }));
      process.stderr.write(`promotion candidate ${options.candidateVersion} taken from Hands channel ${options.candidateChannel}\n`);
    }
    const result = await publishHosted(options);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    if (candidateDir) await rm(candidateDir, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
