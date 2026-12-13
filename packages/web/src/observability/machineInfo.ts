/**
 * Coarse machine facts on `web.view.switch`, `slock.web.jank` and `slock.web.memory`, so real-user
 * timings can be grouped by machine (tygg, #_lounge-innout-8095:#2, item 5 of
 * msg 3af43b5f). Asked once per page load: Raft Desktop answers for the whole
 * machine (`getMachineInfo`, main machineInfo.ts: OS, memory, cores, GPU and
 * whether it composites in hardware, build channel); a browser gives what the
 * navigator does (cores, its memory bucket, a coarse OS). An answer whose
 * GPU was not known yet is asked again (MACHINE_INFO_RETRY_MS). The scale factor is
 * read at each record (it changes with the monitor). Closed tokens and
 * numbers only; docs/observability/reading-telemetry.md lists them. Never
 * throws.
 */
import type { DesktopMachineInfo } from "@botiverse/raft-shared";
import { getDesktopBridge } from "../utils/desktopBridge";

export type MachineTraceAttrs = Record<string, string | number | boolean>;

const TOKEN = /^[a-z0-9_.]{1,32}$/;

let desktop: DesktopMachineInfo | null = null;
let asked = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

type NavigatorFacts = Navigator & { deviceMemory?: number; userAgentData?: { platform?: string } };

function nav(): NavigatorFacts | null {
  return typeof navigator === "undefined" ? null : navigator as NavigatorFacts;
}

/** A browser's OS from User-Agent Client Hints, else the User-Agent: one of a few names. */
export function browserOsName(platform: string | undefined, userAgent: string | undefined): string {
  const source = `${platform ?? ""} ${userAgent ?? ""}`;
  if (/android/i.test(source)) return "android";
  if (/iphone|ipad|ipod|\bios\b/i.test(source)) return "ios";
  if (/windows/i.test(source)) return "windows";
  if (/mac ?os|macintosh/i.test(source)) return "macos";
  if (/cros|chrome ?os/i.test(source)) return "chromeos";
  if (/linux/i.test(source)) return "linux";
  return "other";
}

function token(value: unknown): string | null {
  return typeof value === "string" && TOKEN.test(value) ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 10_000 ? value : null;
}

/** An answer without the GPU (its process still starting) is asked again this much later, a few times (Samuel). */
export const MACHINE_INFO_RETRY_MS = 15_000;
const MACHINE_INFO_RETRIES = 3;

function askDesktop(retriesLeft: number): void {
  try {
    const answer = getDesktopBridge()?.getMachineInfo?.();
    if (!answer) return;
    void answer.then((info) => {
      if (!info || typeof info !== "object") return;
      desktop = info;
      if (info.gpu_vendor === null && retriesLeft > 0) {
        retryTimer = setTimeout(() => askDesktop(retriesLeft - 1), MACHINE_INFO_RETRY_MS);
        (retryTimer as { unref?: () => void }).unref?.();
      }
    }, () => undefined);
  } catch {
    // No bridge or an older shell: the browser's facts only.
  }
}

/** Ask Raft Desktop at boot (main.tsx); records before its answer carry the browser's facts. */
export function installMachineInfo(): void {
  if (asked) return;
  asked = true;
  askDesktop(MACHINE_INFO_RETRIES);
}

/** Raft Desktop's build channel (release / preview / canary) once main has answered; null before, and off Raft Desktop. */
export function desktopBuildChannel(): string | null {
  return token(desktop?.channel);
}

/** The `machine.*` attributes of a record now. */
export function machineTraceAttrs(): MachineTraceAttrs {
  const attrs: MachineTraceAttrs = {};
  try {
    const n = nav();
    const dpr = typeof window !== "undefined" ? count(window.devicePixelRatio) : null;
    if (dpr !== null) attrs["machine.scale"] = Math.round(dpr * 100) / 100;
    const info = desktop;
    if (info) {
      // Whose facts these are: memory_gb, cores and os mean the desktop's here and the navigator's below.
      attrs["machine.source"] = "desktop";
      const os = token(info.os_name);
      const osVersion = token(info.os_version);
      const memory = count(info.memory_gb);
      const cores = count(info.cores);
      if (os) attrs["machine.os"] = os;
      if (osVersion) attrs["machine.os_version"] = osVersion;
      if (memory !== null) attrs["machine.memory_gb"] = Math.round(memory);
      if (cores !== null) attrs["machine.cores"] = Math.round(cores);
      if (typeof info.hardware_acceleration === "boolean") attrs["machine.hardware_acceleration"] = info.hardware_acceleration;
      const compositing = token(info.gpu_compositing);
      const vendor = token(info.gpu_vendor);
      const device = typeof info.gpu_device === "string" && /^[0-9a-f]{4}$/.test(info.gpu_device) ? info.gpu_device : null;
      const channel = token(info.channel);
      if (compositing) attrs["machine.gpu_compositing"] = compositing;
      if (vendor) attrs["machine.gpu_vendor"] = vendor;
      if (device) attrs["machine.gpu_device"] = device;
      if (channel) attrs["machine.desktop_channel"] = channel;
      return attrs;
    }
    if (!n) return attrs;
    attrs["machine.source"] = "browser";
    attrs["machine.os"] = browserOsName(n.userAgentData?.platform, n.userAgent);
    const cores = count(n.hardwareConcurrency);
    // Chromium only, a bucket (0.25 … 8; 8 means 8 or more).
    const memory = count(n.deviceMemory);
    if (cores !== null) attrs["machine.cores"] = Math.round(cores);
    if (memory !== null) attrs["machine.memory_gb"] = memory;
  } catch {
    // Diagnostic only.
  }
  return attrs;
}

/** Test seam. */
export function __resetMachineInfoForTest(info: DesktopMachineInfo | null = null): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  desktop = info;
  asked = false;
}
