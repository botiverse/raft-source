/**
 * A `computer:upgrade` target the daemon passes to the installer: a release
 * version (`1.25.10`, `1.25.11-rc.2`), nothing else (no flags, spaces or
 * paths), whatever the Server sent (#proj-raft-computer:#130). The same
 * shape the Server's upgrade route accepts (routes/servers.ts), capped.
 */
export function isComputerUpgradeTargetVersion(value: string): boolean {
  return value.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(value);
}
