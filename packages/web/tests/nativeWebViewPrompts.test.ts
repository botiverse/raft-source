import assert from "node:assert/strict";
import { __embedTestInternals } from "../src/embed";
import { isRaftNativeWebView } from "../src/embed/nativeWebView";
import { isInAppBrowserGuideCandidate } from "../src/components/deeplinks/InAppBrowserGuide";
import { isPhoneBrowser } from "../src/utils/openInAppLink";
import { canOpenInDesktopApp, offersDesktopAppInThisWindow } from "../src/utils/desktopAppLink";
import { hasPwaInstallPath, shouldShowPwaInstallPrompt } from "../src/utils/pwaInstall";

const ANDROID_WEBVIEW_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36; wv)";
const IOS_WKWEBVIEW_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IOS_WKWEBVIEW_CUSTOM_EMBEDDED_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50";
const IOS_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const WECHAT_ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.50";
const QQ_IOS_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 QQ/8.9.80.612";
const FEISHU_ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 Lark/7.20.0 Feishu/7.20.0";
const MAC_CHROME = {
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  userAgentData: { platform: "macOS", mobile: false },
  maxTouchPoints: 0,
};

function makeOnboardingRaftHost() {
  return Object.freeze({
    version: "raft-host-v1",
    onboarding: Object.freeze({
      contractVersion: "raft-onboarding-v1",
      generation: "native:1",
      sourceServerId: "server-1",
    }),
    emit() {},
  });
}

function makeGenericRaftHost() {
  return Object.freeze({
    version: "raft-host-v1",
    emit() {},
  });
}

function withMockWindow<T>(
  options: {
    pathname?: string;
    search?: string;
    raftHost?: unknown;
    raftDesktop?: unknown;
    throwOnRaftHost?: boolean;
  },
  run: () => T,
): T {
  const had = "window" in globalThis;
  const original = (globalThis as { window?: unknown }).window;
  const pathname = options.pathname ?? "/s/my-server/c/general";
  const search = options.search ?? "";
  const win: Record<string, unknown> = {
    location: {
      href: `https://app.raft.build${pathname}${search}`,
      pathname,
      search,
      hash: "",
    },
    history: {
      state: null,
      replaceState() {},
    },
    navigator: {},
    matchMedia: () => ({ matches: false }),
  };
  if (options.raftDesktop !== undefined) {
    win.raftDesktop = options.raftDesktop;
  }
  if (options.throwOnRaftHost) {
    Object.defineProperty(win, "RaftHost", {
      get() {
        throw new Error("hostile getter");
      },
      configurable: true,
    });
  } else if (options.raftHost !== undefined) {
    win.RaftHost = options.raftHost;
  }

  __embedTestInternals.reset();
  (globalThis as { window?: unknown }).window = win;
  try {
    return run();
  } finally {
    __embedTestInternals.reset();
    if (had) (globalThis as { window?: unknown }).window = original;
    else delete (globalThis as { window?: unknown }).window;
  }
}

test("isRaftNativeWebView detects host embeds, RaftHost bridge, and native onboarding route", () => {
  assert.equal(isRaftNativeWebView(), false, "no window");

  assert.equal(
    withMockWindow({ pathname: "/s/my-server/settings/billing", search: "?embed=raft-settings-v1&shell=host" }, isRaftNativeWebView),
    true,
    "host-shell embed",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/settings/billing", search: "?embed=raft-settings-v1&shell=web" }, isRaftNativeWebView),
    true,
    "web-shell embed",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/c/general", raftHost: makeGenericRaftHost() }, isRaftNativeWebView),
    true,
    "RaftHost v1 bridge",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/onboarding", search: "?generation=native:1" }, isRaftNativeWebView),
    true,
    "native onboarding URL fallback without bridge",
  );

  // Fail closed on missing/malformed onboarding generation, wrong bridge version, or hostile getter.
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/onboarding", search: "" }, isRaftNativeWebView),
    false,
    "onboarding path without generation",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/onboarding", search: "?generation=invalid%20gen" }, isRaftNativeWebView),
    false,
    "onboarding path with malformed generation",
  );
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/c/general", raftHost: { version: "raft-host-v0", emit() {} } },
      isRaftNativeWebView,
    ),
    false,
    "incompatible RaftHost version",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/c/general", throwOnRaftHost: true }, isRaftNativeWebView),
    false,
    "throwing RaftHost getter fails closed",
  );
});

test("InAppBrowserGuide stays off inside Raft Android and iOS native onboarding WebViews", () => {
  // 1. Android WebView (; wv)) on /s/my-server/onboarding?generation=native:1 WITH window.RaftHost
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "?generation=native:1", raftHost: makeOnboardingRaftHost() },
      () => isInAppBrowserGuideCandidate({ userAgent: ANDROID_WEBVIEW_UA }),
    ),
    false,
  );

  // 2. Android WebView (; wv)) on /s/my-server/onboarding?generation=native:1 WITHOUT window.RaftHost
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "?generation=native:1" },
      () => isInAppBrowserGuideCandidate({ userAgent: ANDROID_WEBVIEW_UA }),
    ),
    false,
  );

  // 3. Android WebView (; wv)) on /s/my-server/onboarding (query stripped) WITH window.RaftHost
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "", raftHost: makeOnboardingRaftHost() },
      () => isInAppBrowserGuideCandidate({ userAgent: ANDROID_WEBVIEW_UA }),
    ),
    false,
  );

  // 4. iOS WKWebView (plain and custom embedded-looking UA) with RaftHost or native onboarding route
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "?generation=native:1", raftHost: makeOnboardingRaftHost() },
      () => isInAppBrowserGuideCandidate({ userAgent: IOS_WKWEBVIEW_UA }),
    ),
    false,
  );
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "?generation=native:1", raftHost: makeOnboardingRaftHost() },
      () => isInAppBrowserGuideCandidate({ userAgent: IOS_WKWEBVIEW_CUSTOM_EMBEDDED_UA }),
    ),
    false,
  );
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "?generation=native:1" },
      () => isInAppBrowserGuideCandidate({ userAgent: IOS_WKWEBVIEW_CUSTOM_EMBEDDED_UA }),
    ),
    false,
  );
});

test("InAppBrowserGuide still triggers for real third-party chat apps and Android WebViews", () => {
  for (const [label, userAgent] of [
    ["Android WebView", ANDROID_WEBVIEW_UA],
    ["WeChat", WECHAT_ANDROID_UA],
    ["QQ", QQ_IOS_UA],
    ["Feishu", FEISHU_ANDROID_UA],
  ] as const) {
    assert.equal(
      withMockWindow({ pathname: "/s/my-server/c/general", search: "" }, () =>
        isInAppBrowserGuideCandidate({ userAgent }),
      ),
      true,
      `${label} on normal URL must still show the guide`,
    );
  }

  // Pasted /onboarding link without generation and without window.RaftHost must still show the guide.
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/onboarding", search: "" }, () =>
      isInAppBrowserGuideCandidate({ userAgent: ANDROID_WEBVIEW_UA }),
    ),
    true,
    "Android WebView on pasted /onboarding without generation",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/onboarding", search: "" }, () =>
      isInAppBrowserGuideCandidate({ userAgent: WECHAT_ANDROID_UA }),
    ),
    true,
    "WeChat on pasted /onboarding without generation",
  );
});

test("OpenInAppOffer (isPhoneBrowser) stays off inside Raft iOS WKWebView and Android WebViews", () => {
  // Plain iOS WKWebView lacks `; wv)`, so without the Raft native WebView guard it looked like a phone browser.
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/channel/general", raftHost: makeGenericRaftHost() },
      () => isPhoneBrowser({ userAgent: IOS_WKWEBVIEW_UA }),
    ),
    false,
    "iOS WKWebView with RaftHost bridge",
  );
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/onboarding", search: "?generation=native:1" },
      () => isPhoneBrowser({ userAgent: IOS_WKWEBVIEW_UA }),
    ),
    false,
    "iOS WKWebView on native onboarding route",
  );
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/channel/general", search: "?embed=raft-settings-v1&shell=host" },
      () => isPhoneBrowser({ userAgent: IOS_WKWEBVIEW_UA }),
    ),
    false,
    "iOS WKWebView in host-shell embed",
  );
  assert.equal(
    withMockWindow(
      { pathname: "/s/my-server/channel/general", raftHost: makeGenericRaftHost() },
      () => isPhoneBrowser({ userAgent: ANDROID_CHROME_UA }),
    ),
    false,
    "Android WebView with custom UA and RaftHost bridge",
  );

  // Ordinary phone browsers still get the Open in Raft App offer.
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/channel/general" }, () => isPhoneBrowser({ userAgent: IOS_SAFARI_UA })),
    true,
    "iOS Safari",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/channel/general" }, () => isPhoneBrowser({ userAgent: ANDROID_CHROME_UA })),
    true,
    "Android Chrome",
  );
});

test("DesktopAppLinkBanner stays off inside Raft native WebViews with RaftHost or native onboarding", () => {
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/c/general", raftHost: makeGenericRaftHost() }, () =>
      canOpenInDesktopApp(MAC_CHROME),
    ),
    false,
    "native WebView with RaftHost bridge (e.g. Compose Desktop)",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/onboarding", search: "?generation=native:1" }, () =>
      offersDesktopAppInThisWindow(MAC_CHROME),
    ),
    false,
    "native onboarding WebView",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/c/general" }, () => offersDesktopAppInThisWindow(MAC_CHROME)),
    true,
    "ordinary Mac Chrome browser tab",
  );
});

test("PWA install prompts stay off inside Raft native WebViews and Electron Desktop", () => {
  const iosSafariBase = {
    platform: "ios_safari" as const,
    standalone: false,
    cooldownState: "not_dismissed" as const,
    hasNativePrompt: false,
  };
  const androidChromiumBase = {
    platform: "android_chromium" as const,
    standalone: false,
    cooldownState: "not_dismissed" as const,
    hasNativePrompt: true,
  };

  for (const [label, opts] of [
    ["RaftHost bridge", { pathname: "/s/my-server/c/general", raftHost: makeOnboardingRaftHost() }],
    ["native onboarding URL", { pathname: "/s/my-server/onboarding", search: "?generation=native:1" }],
    ["host-shell embed", { pathname: "/s/my-server/settings/notifications", search: "?embed=raft-settings-v1&shell=host" }],
    ["Electron desktop", { pathname: "/s/my-server/c/general", raftDesktop: { isDesktop: true } }],
  ] as const) {
    assert.equal(
      withMockWindow(opts, () => shouldShowPwaInstallPrompt(iosSafariBase)),
      false,
      `shouldShowPwaInstallPrompt(ios_safari) must be false in ${label}`,
    );
    assert.equal(
      withMockWindow(opts, () => shouldShowPwaInstallPrompt(androidChromiumBase)),
      false,
      `shouldShowPwaInstallPrompt(android_chromium) must be false in ${label}`,
    );
    assert.equal(
      withMockWindow(opts, () => hasPwaInstallPath({ platform: "ios_safari", hasNativePrompt: false })),
      false,
      `hasPwaInstallPath(ios_safari) must be false in ${label}`,
    );
  }

  // Ordinary browsers keep their PWA install paths.
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/c/general" }, () => shouldShowPwaInstallPrompt(iosSafariBase)),
    true,
    "ordinary iOS Safari",
  );
  assert.equal(
    withMockWindow({ pathname: "/s/my-server/c/general" }, () => shouldShowPwaInstallPrompt(androidChromiumBase)),
    true,
    "ordinary Android Chrome with beforeinstallprompt",
  );
});
