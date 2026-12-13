/**
 * Full SemVer 2.0.0 (prerelease and build metadata allowed, no leading zeros
 * in numeric parts). The form the server's upgrade policy accepts for a
 * Computer's reported version and a published release; staging / rc / branch
 * builds report prerelease versions such as `1.0.41-staging.<ts>.sha.<sha>`.
 */
const COMPUTER_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isComputerSemver(value: string): boolean {
  if (!COMPUTER_SEMVER.test(value)) return false;
  const pre = value.split("+", 1)[0]!.split("-").slice(1).join("-");
  return !pre.split(".").some((part) => /^0\d+$/.test(part));
}

/**
 * SemVer precedence of two Computer versions (-1 / 0 / 1); build metadata is
 * ignored and a prerelease sorts below its release. The server's upgrade
 * policy uses this for `already_current`; the web uses it for "is a newer
 * version available". Both inputs must pass `isComputerSemver`.
 */
export function compareComputerVersions(left: string, right: string): number {
  const parse = (value: string) => {
    const withoutBuild = value.split("+", 1)[0]!;
    const separator = withoutBuild.indexOf("-");
    return {
      core: (separator < 0 ? withoutBuild : withoutBuild.slice(0, separator)).split(".").map(BigInt),
      pre: separator < 0 ? null : withoutBuild.slice(separator + 1).split("."),
    };
  };
  const a = parse(left), b = parse(right);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i]! < b.core[i]! ? -1 : 1;
  }
  if (a.pre === null || b.pre === null) return a.pre === b.pre ? 0 : a.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Release core (`major.minor.patch`) of a valid Computer SemVer, stripping
 * prerelease and build suffixes (matches `evaluateComputerVersionGate` and
 * `isRemoteUpgradeSupported`, so staging/rc builds like `1.25.8-rc.1` count as
 * `1.25.8`). Returns null when unknown or unparseable.
 */
export function normalizeComputerReleaseVersion(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || !isComputerSemver(trimmed)) return null;
  return trimmed.split("+", 1)[0]!.split("-", 1)[0]!;
}
