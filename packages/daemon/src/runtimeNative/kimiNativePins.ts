// The one native standalone `kimi` CLI this Computer installs, pinned per
// OS/arch. Never a dist-tag or "latest": changing what is installed means
// changing this file (version, URLs, zip and binary size + sha256 together).
//
// Download order: Hands first (app `raft-kimi-code-native`, a byte-identical
// mirror of the GitHub release, reachable where GitHub is slow), then the
// GitHub release itself. Both serve the same zip; the pinned sha256 and size
// decide, not the host.
//
// Each zip holds exactly one entry at its root: `kimi` (`kimi.exe` on
// Windows). Values were taken from the release assets themselves (downloaded,
// hashed, unpacked) for native/v2.7.2-botiverse.1.

export const KIMI_NATIVE_VERSION = "2.7.2-botiverse.1";

export type KimiNativeTarget = "linux-x64" | "linux-arm64" | "darwin-arm64" | "darwin-x64" | "win32-x64";

export interface KimiNativePin {
  version: string;
  target: KimiNativeTarget;
  /** Candidates tried in order; https, no query string (traced as host only). */
  urls: readonly string[];
  zipSha256: string;
  zipSize: number;
  /** The single entry's name in the zip, and the file name it is placed under. */
  binaryName: "kimi" | "kimi.exe";
  binarySha256: string;
  binarySize: number;
}

export type KimiNativePinTable = Readonly<Partial<Record<KimiNativeTarget, KimiNativePin>>>;

/**
 * Hands release 77e1009d of `raft-kimi-code-native` is version
 * 2.7.2-botiverse.1, uploaded from the GitHub release assets after checking
 * every zip against the pins below. The release-bound `/dl/` URL is stable and
 * redirects to a short-lived storage URL.
 */
const HANDS_RELEASE_ID = "77e1009d-4e09-4340-804b-79957fa3e469";

function handsUrl(target: KimiNativeTarget): string {
  return `https://hands.build/dl/raft-kimi-code-native/releases/${HANDS_RELEASE_ID}/${target}`;
}

function releaseUrl(target: KimiNativeTarget): string {
  return `https://github.com/botiverse/kimi-code-sdk/releases/download/native%2Fv${KIMI_NATIVE_VERSION}/kimi-code-${target}.zip`;
}

function pin(
  target: KimiNativeTarget,
  zipSha256: string,
  zipSize: number,
  binarySha256: string,
  binarySize: number,
): KimiNativePin {
  return {
    version: KIMI_NATIVE_VERSION,
    target,
    urls: [handsUrl(target), releaseUrl(target)],
    zipSha256,
    zipSize,
    binaryName: target === "win32-x64" ? "kimi.exe" : "kimi",
    binarySha256,
    binarySize,
  };
}

export const KIMI_NATIVE_PINS: KimiNativePinTable = Object.freeze({
  "linux-x64": pin(
    "linux-x64",
    "592a59691b9e20bdc6c82caf747008ae63b0d5a730066b40f18eed3a37cf5eb4",
    65_039_567,
    "51d1a3a6bb1f8fc319d32ce99cefe369dd5cab61cd1c9aa38b8a5b7732334e2b",
    185_273_536,
  ),
  "linux-arm64": pin(
    "linux-arm64",
    "fc32bf5038dd2a480d06004dfd0594a38633c2d541b0d3f6286d7f1246c0c3b5",
    64_966_796,
    "08dc4dddaeafba5aff533f44903f3a6d0e62dce023215fac8d9d434f0e31978b",
    183_045_248,
  ),
  "darwin-arm64": pin(
    "darwin-arm64",
    "a2f178356ef5e13d49773f89599035bfd50693a6c4a93a501e2932dca5ac66a9",
    61_593_727,
    "da576dc12cba139c879c96642a0c4f3d403b2204a00fa90c5400277bece0f77d",
    182_639_088,
  ),
  "darwin-x64": pin(
    "darwin-x64",
    "8e72b5d976fbb9561eb8a098b7020abcf51718e5cc6dbcddb56db243ec19e4e1",
    62_632_742,
    "c4da1e77005019a3849e9c6eb94f9d6661e39fa5a0eb0e07527e728e44674d69",
    184_989_168,
  ),
  "win32-x64": pin(
    "win32-x64",
    "89f81a0fd3bd6970c960cbc2111b9d235d14374d69e48f353a9b157986f723b0",
    56_401_878,
    "737a8cc03d526fd0b9f21c74863b5d9e28b2a050fb9ad95d8f1fe06ed648636b",
    154_107_392,
  ),
});

/**
 * The pinned target for this OS/arch, or null. Platform + arch only: the
 * daemon has no musl detection, so a musl Linux maps to the glibc build and
 * would surface as a start failure (reportKimiNativeStartFailure).
 */
export function kimiNativeTargetFor(platform: NodeJS.Platform, arch: string): KimiNativeTarget | null {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "linux-x64":
    case "linux-arm64":
    case "darwin-arm64":
    case "darwin-x64":
    case "win32-x64":
      return key;
    default:
      return null;
  }
}
