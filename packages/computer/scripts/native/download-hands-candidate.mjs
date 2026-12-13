import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { isHandsStorageLocation } from './hands-artifacts.mjs';
import { resolveAppAndChannel, versionCodeFromVersion } from './publish-hands-release.mjs';

/** Release candidates publish to the `candidate` Hands channel, each under
 * its own name `<version>-rc.<n>`. Versions whose rc predates that channel
 * were published to `alpha` under `<version>`; promotion falls back to it
 * only when the candidate channel holds no release for the version. */
export const DEFAULT_CANDIDATE_CHANNEL = 'candidate';
export const LEGACY_CANDIDATE_CHANNEL = 'alpha';

async function findCandidateReleases(api, appSlug, channelSlug, version) {
  const { appId, channelId } = await resolveAppAndChannel(api, appSlug, channelSlug);
  const query = new URLSearchParams({ channel: channelId, product_type: 'cli-binary', release_type: 'stable', version_code: String(versionCodeFromVersion(version)) });
  const releases = (await api('GET', `/api/apps/${appId}/releases?${query}`)).releases;
  return { appId, matches: (releases ?? []).filter(r => r.version_name === version && ['active', 'superseded'].includes(r.status)) };
}

/** Hands lists at most this many releases per request (newest first). */
const RELEASE_LIST_LIMIT = 200;
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The rc tag a stable tag's annotated message names (`computer-v<version>-rc.<n>`),
 * or null when it names none. Naming two different rcs is an error. */
export function rcTagFromStableTagMessage(message, version) {
  const pattern = new RegExp(`(?<![\\w.-])computer-v${escapeRegExp(version)}-rc\\.([1-9][0-9]*)(?![\\w-]|\\.[0-9A-Za-z])`, 'g');
  const named = [...new Set([...(message ?? '').matchAll(pattern)].map(m => m[0]))];
  if (named.length > 1) throw new Error(`stable tag message names several release candidates (${named.join(', ')}); name exactly the one it promotes`);
  return named[0] ?? null;
}

/** Candidates published under their own Hands name `<version>-rc.<n>` (from
 * 1.62.0). Each rc is its own Hands build, so a failed rc no longer takes the
 * version with it; several rcs can then share one commit (an rc re-tagged
 * after its publish job failed), and their bytes differ (macOS signing), so
 * stable promotes only the rc it names (`rcTag`, read from the stable tag's
 * message). Without a name, exactly one rc may have been built from the
 * stable commit. Returns null when there is no such candidate (the caller
 * then looks for a candidate in the pre-1.62.0 shape). */
async function findNamedCandidate(api, appSlug, channelSlug, version, sourceCommit, rcTag) {
  const { appId, channelId } = await resolveAppAndChannel(api, appSlug, channelSlug);
  const query = new URLSearchParams({ channel: channelId, product_type: 'cli-binary', release_type: 'stable' });
  const releases = (await api('GET', `/api/apps/${appId}/releases?${query}`)).releases ?? [];
  const name = new RegExp(`^${escapeRegExp(version)}-rc\\.([1-9][0-9]*)$`);
  const wanted = rcTag ? handsNameOfRcTag(rcTag, version) : null;
  // One Hands build per name; the newest release of each name.
  const byName = new Map();
  for (const release of releases) {
    if (!name.test(release.version_name ?? '') || !['active', 'superseded'].includes(release.status)) continue;
    if (wanted && release.version_name !== wanted) continue;
    if (!byName.has(release.version_name)) byName.set(release.version_name, release);
  }
  const found = [];
  for (const release of byName.values()) {
    const build = await api('GET', `/api/apps/${appId}/builds/${release.build_id}`);
    const provenance = typeof build.provenance_json === 'string' ? JSON.parse(build.provenance_json) : build.provenance_json;
    if (build.version_name !== release.version_name) continue;
    if (wanted && provenance?.source_commit !== sourceCommit) {
      throw new Error(`${rcTag}, named by the stable tag, was built from ${provenance?.source_commit ?? 'an unknown commit'}, not the stable commit ${sourceCommit}`);
    }
    if (provenance?.source_commit === sourceCommit) found.push(release);
  }
  if (!found.length && releases.length >= RELEASE_LIST_LIMIT) throw new Error(`candidate channel ${channelSlug} lists ${releases.length} releases; an rc of ${version} may be beyond the listing`);
  if (found.length > 1) {
    const names = found.map(r => r.version_name).sort((a, b) => Number(name.exec(a)[1]) - Number(name.exec(b)[1]));
    throw new Error(`several release candidates of ${version} were built from ${sourceCommit} (${names.join(', ')}); name the one stable promotes in the stable tag message (computer-v${names.at(-1)})`);
  }
  return { appId, release: found[0] ?? null };
}

/** `computer-v<version>-rc.<n>` -> its Hands name `<version>-rc.<n>`. */
function handsNameOfRcTag(rcTag, version) {
  const name = typeof rcTag === 'string' && rcTag.startsWith('computer-v') ? rcTag.slice('computer-v'.length) : '';
  if (!new RegExp(`^${escapeRegExp(version)}-rc\\.[1-9][0-9]*$`).test(name)) throw new Error(`${rcTag} is not a release candidate tag of ${version} (computer-v${version}-rc.<n>)`);
  return name;
}

/** Promotion reads the already hosted candidate, never rebuilds it or consults
 * a legacy CDN namespace. Each downloaded file is checked before use. */
export async function downloadHandsCandidate({ api, apiBase, appSlug, version, sourceCommit, dir, fetchImpl = fetch,
  candidateChannel = DEFAULT_CANDIDATE_CHANNEL, fallbackChannel = LEGACY_CANDIDATE_CHANNEL, rcTag = null }) {
  let channel = candidateChannel;
  let { appId, release } = await findNamedCandidate(api, appSlug, channel, version, sourceCommit, rcTag || null);
  if (!release) {
    // Before 1.62.0 a candidate was published under the plain version name
    // and promotion released that same build to main.
    let matches;
    ({ appId, matches } = await findCandidateReleases(api, appSlug, channel, version));
    // Only "no release for this version" falls back; an ambiguous candidate
    // channel or a missing channel is an error, never a reason to read alpha.
    if (matches.length === 0 && fallbackChannel && fallbackChannel !== candidateChannel) {
      channel = fallbackChannel;
      ({ appId, matches } = await findCandidateReleases(api, appSlug, channel, version));
    }
    // A named rc absent as `<version>-rc.<n>` can only be a pre-1.62.0
    // candidate published under `<version>`; its receipt must then carry that
    // rc tag (publishHosted checks it).
    if (matches.length === 0 && rcTag) throw new Error(`${rcTag}, named by the stable tag, has no published candidate on ${candidateChannel}`);
    if (matches.length !== 1) throw new Error(`promotion requires one published candidate for ${version} on ${candidateChannel}${channel !== candidateChannel ? ` or ${channel}` : ''}; found ${matches.length}`);
    release = matches[0];
  }
  const build = await api('GET', `/api/apps/${appId}/builds/${release.build_id}`);
  const provenance = typeof build.provenance_json === 'string' ? JSON.parse(build.provenance_json) : build.provenance_json;
  if (build.artifact_mode !== 'hands_r2' || build.version_name !== release.version_name || provenance?.source_commit !== sourceCommit) throw new Error('candidate hosted source identity mismatch');
  const assets = (await api('GET', `/api/apps/${appId}/builds/${build.id}/assets`)).assets;
  if (!Array.isArray(assets) || !assets.length) throw new Error('candidate has no hosted assets');
  await mkdir(dir, { recursive: true });
  const downloaded = new Map();
  for (const asset of assets) {
    const metadata = typeof asset.metadata_json === 'string' ? JSON.parse(asset.metadata_json) : asset.metadata_json;
    const file = metadata?.file_name;
    if (typeof file !== 'string' || !file || ['.', '..'].includes(file) || basename(file) !== file || file.includes('\\')) throw new Error('candidate asset lacks safe original filename');
    if (!asset.r2_key || !/^[a-f0-9]{64}$/.test(asset.file_hash) || !Number.isSafeInteger(Number(asset.size_bytes)) || Number(asset.size_bytes) <= 0) throw new Error('invalid hosted candidate asset identity');
    const identity = `${asset.file_hash}/${asset.size_bytes}`;
    if (downloaded.has(file)) {
      if (downloaded.get(file) !== identity) throw new Error('candidate aliases disagree');
      continue;
    }
    const target = `${asset.platform}-${asset.arch}`;
    if (!/^(darwin|linux|win32)-(arm64|x64)$/.test(target)) throw new Error('invalid candidate target');
    const url = new URL(`/dl/${appSlug}/releases/${release.id}/${target}${asset.variant === 'gzip' ? '.gz' : ''}`, apiBase);
    if (asset.variant && asset.variant !== 'gzip') url.searchParams.set('kind', asset.variant);
    // Hands answers with one redirect into its own R2 bucket or CDN
    // (isHandsStorageLocation); that hop is followed, any other target
    // refused. Bytes are checked below.
    const headers = { 'accept-encoding': 'identity' };
    let response = await fetchImpl(url, { redirect: 'manual', headers });
    if (response.status >= 300 && response.status < 400) {
      const location = new URL(response.headers.get('location') ?? '', url);
      await response.body?.cancel();
      if (!isHandsStorageLocation(location)) throw new Error(`candidate download for ${file} redirected outside Hands storage: ${location.host}`);
      response = await fetchImpl(location, { redirect: 'error', headers });
    }
    if (!response.ok || !response.body) throw new Error(`candidate download failed: ${response.status}`);
    let size = 0;
    const hash = createHash('sha256');
    const checker = new Transform({ transform(chunk, _, done) {
      size += chunk.length;
      if (size > Number(asset.size_bytes)) return done(new Error('candidate exceeds frozen size'));
      hash.update(chunk); done(null, chunk);
    } });
    await pipeline(response.body, checker, createWriteStream(join(dir, file), { flags: 'wx' }));
    if (size !== Number(asset.size_bytes) || hash.digest('hex') !== asset.file_hash) throw new Error('candidate bytes differ from frozen identity');
    downloaded.set(file, identity);
  }
  return { manifestPath: join(dir, 'manifest.json'), artifactDir: dir, candidateChannel: channel,
    // The candidate's Hands name and frozen asset identities: promotion of a
    // `<version>-rc.<n>` candidate registers these exact bytes as `<version>`.
    candidateVersion: build.version_name, candidateBuildId: build.id,
    candidateAssets: assets.map(({ artifact_kind, platform, arch, variant, filetype, file_hash, size_bytes }) => ({ artifact_kind, platform, arch, variant: variant ?? null, filetype, sha256: file_hash, size_bytes: Number(size_bytes) })) };
}
