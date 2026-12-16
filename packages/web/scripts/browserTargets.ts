// The oldest browsers the web app's JavaScript runs on
// (docs/frontend/browser-support.md). Vite 8's default target,
// `baseline-widely-available`, is Safari / iOS 16.4: nothing then lowers what
// iOS 15 cannot parse, and a single such construct is a white page. The Raft
// iOS app supports iOS 15.0, and its sign-in sheet (ASWebAuthenticationSession)
// opens this web app in the system WebKit, as does every iOS browser.
//
// The rest is Vite's default. Regex syntax is never lowered:
// scripts/check-safari-floor.ts fails the build on what the target cannot fix.
export const WEB_JS_BUILD_TARGET = ["chrome111", "edge111", "firefox114", "safari15", "ios15"];

// CSS keeps Vite's default: Tailwind v4 needs Safari 16.4, and lowering it
// would only rewrite the CSS every browser gets. On iOS 15 the page runs with
// some styling degraded.
export const WEB_CSS_BUILD_TARGET = ["chrome111", "edge111", "firefox114", "safari16.4", "ios16.4"];
