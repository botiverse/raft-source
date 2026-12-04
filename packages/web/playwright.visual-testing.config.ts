import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { defineConfig, devices } = require("@playwright/test");

const port = Number(process.env.PLAYWRIGHT_WEB_PORT || 4173);
// Same clock as the Android visual host: the shared fixture's declared timezone.
// Fail closed rather than silently capturing in the CI machine's zone.
const fixtureLocale = require("../visual-testing/shared/fixtureData.json").locale;
if (!fixtureLocale?.timezone) {
  throw new Error("visual-testing/shared/fixtureData.json must declare locale.timezone");
}

export default defineConfig({
  testDir: "../visual-testing/tests",
  timeout: 30_000,
  workers: 1,
  retries: 0,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://127.0.0.1:${port}`,
    viewport: { width: 390, height: 844 },
    // Task #342: capture at 3x so React and Android (emulator pinned to
    // 480dpi) emit identical 1170px-wide images — the pixel-perfect diff
    // pads rather than rescales, so provider sizes must match exactly.
    deviceScaleFactor: 3,
    // Browser-level zone (task #536, S1). `locale` is intentionally left at the
    // Playwright default: the app derives its translation language from
    // navigator.languages, and the captures must not switch UI language.
    timezoneId: fixtureLocale.timezone,
    // Linux Chrome hints fonts and snaps every glyph's advance to a whole CSS px: bold
    // Space Grotesk at 14px came out ~6% wider and Space Mono at 12px ~5% narrower than the
    // font's own metrics, which is what Chrome on macOS, Android and iOS draw (fractional
    // advances). Unhinted text keeps the metrics, so React and the apps compare like for like
    // (artin 2026-11-02: text width drift in every overlay).
    //
    // Emulated deviceScaleFactor alone also snaps a border to whole CSS px: raft-ui's 1.5px
    // control stroke (buttons, fields, selects) came out 1px (3 device px) where Chrome on a
    // real 2x/3x screen draws 1.5px, so every Android outline read as twice as heavy. Forcing
    // the same scale on the browser makes borders snap to device pixels, as on a device.
    launchOptions: { args: ["--font-render-hinting=none", "--force-device-scale-factor=3"] },
  },
  // Two projects, so a case's pixels can match its Android lane: `visual` at 3x (the phone
  // emulator, 480dpi) for every case, and `visual-2x` for the cases that declare their pointer
  // at density 2 (the Android wide lane, 320dpi: 1280x800 is 2560x1600). The scale is forced on
  // the browser (above), so it takes a browser of its own. The spec skips, in each project, the
  // other project's cases.
  projects: [
    { name: "visual", use: {} },
    {
      name: "visual-2x",
      // Only the provider spec has 2x cases; the other specs run once, in `visual`.
      testMatch: /react-provider\.spec\.ts$/,
      use: {
        deviceScaleFactor: 2,
        launchOptions: { args: ["--font-render-hinting=none", "--force-device-scale-factor=2"] },
      },
    },
  ],
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${port}`,
    // Production sets this, and the agent profile shows Report issue only when it is set. The
    // captures never submit a report.
    env: { VITE_FEEDBACK_EXPORT_URL: "http://127.0.0.1:9/feedback-export" },
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
