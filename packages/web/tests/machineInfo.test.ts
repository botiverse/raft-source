import assert from "node:assert/strict";
import { MACHINE_INFO_RETRY_MS, __resetMachineInfoForTest, browserOsName, installMachineInfo, machineTraceAttrs } from "../src/observability/machineInfo";

// machine.* on web.view.switch and slock.web.jank (#_lounge-innout-8095:#2): closed tokens and numbers only.

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function stubBrowser(nav: Record<string, unknown>, win: Record<string, unknown> = {}): void {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: nav });
  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
}

afterEach(() => {
  vi.useRealTimers();
  __resetMachineInfoForTest();
  if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
  if (realWindow) Object.defineProperty(globalThis, "window", realWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

test("a browser gives cores, its memory bucket, the scale and a coarse OS", () => {
  stubBrowser(
    { hardwareConcurrency: 12, deviceMemory: 8, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140", userAgentData: { platform: "Windows" } },
    { devicePixelRatio: 1.25 },
  );
  assert.deepEqual(machineTraceAttrs(), { "machine.scale": 1.25, "machine.source": "browser", "machine.os": "windows", "machine.cores": 12, "machine.memory_gb": 8 });
});

test("the OS name is one of a few tokens", () => {
  assert.equal(browserOsName(undefined, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"), "macos");
  assert.equal(browserOsName("Linux", "Mozilla/5.0 (Linux; Android 14)"), "android");
  assert.equal(browserOsName(undefined, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"), "ios");
  assert.equal(browserOsName(undefined, "Mozilla/5.0 (X11; Linux x86_64)"), "linux");
  assert.equal(browserOsName(undefined, "Something/1.0"), "other");
});

test("Raft Desktop's answer replaces the browser's facts once it arrives; malformed fields are dropped", async () => {
  let resolve!: (value: unknown) => void;
  const answer = new Promise((r) => { resolve = r; });
  stubBrowser({ hardwareConcurrency: 4, userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }, {
    devicePixelRatio: 2,
    raftDesktop: { getMachineInfo: () => answer },
  });
  installMachineInfo();
  assert.equal(machineTraceAttrs()["machine.cores"], 4, "before the answer: the browser's");
  resolve({
    os_name: "windows",
    os_version: "10.0.26100",
    memory_gb: 16,
    cores: 8,
    hardware_acceleration: true,
    gpu_compositing: "disabled_software",
    gpu_vendor: "microsoft",
    gpu_device: "008c",
    channel: "release",
    hostname: "my-laptop",
  });
  await answer;
  await Promise.resolve();
  assert.deepEqual(machineTraceAttrs(), {
    "machine.scale": 2,
    "machine.source": "desktop",
    "machine.os": "windows",
    "machine.os_version": "10.0.26100",
    "machine.memory_gb": 16,
    "machine.cores": 8,
    "machine.hardware_acceleration": true,
    "machine.gpu_compositing": "disabled_software",
    "machine.gpu_vendor": "microsoft",
    "machine.gpu_device": "008c",
    "machine.desktop_channel": "release",
  });

  __resetMachineInfoForTest({
    os_name: "linux",
    os_version: "Linux my-host 6.8",
    memory_gb: null,
    cores: null,
    hardware_acceleration: null,
    gpu_compositing: "Enabled; GPU: NVIDIA",
    gpu_vendor: null,
    gpu_device: "nvidia-4090",
    channel: "canary",
  });
  assert.deepEqual(machineTraceAttrs(), { "machine.scale": 2, "machine.source": "desktop", "machine.os": "linux", "machine.desktop_channel": "canary" });
});

test("no navigator and no window: nothing, and no throw", () => {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
  Object.defineProperty(globalThis, "window", { configurable: true, value: undefined });
  assert.deepEqual(machineTraceAttrs(), {});
});

test("an answer without the GPU yet is asked again later, and the later answer carries it", async () => {
  vi.useFakeTimers();
  const base = { os_name: "windows", os_version: "10.0.26100", memory_gb: 8, cores: 4, hardware_acceleration: true, gpu_compositing: "enabled", channel: "release" };
  const answers = [
    { ...base, gpu_vendor: null, gpu_device: null },
    { ...base, gpu_vendor: "intel", gpu_device: "9a49" },
  ];
  let asks = 0;
  stubBrowser({ userAgent: "Mozilla/5.0 (Windows NT 10.0)" }, {
    raftDesktop: { getMachineInfo: async () => answers[Math.min(asks++, answers.length - 1)] },
  });
  installMachineInfo();
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(asks, 1);
  assert.equal(machineTraceAttrs()["machine.gpu_vendor"], undefined);
  await vi.advanceTimersByTimeAsync(MACHINE_INFO_RETRY_MS);
  assert.equal(asks, 2);
  assert.equal(machineTraceAttrs()["machine.gpu_vendor"], "intel");
  await vi.advanceTimersByTimeAsync(MACHINE_INFO_RETRY_MS * 4);
  assert.equal(asks, 2, "known now: no more asks");
});
