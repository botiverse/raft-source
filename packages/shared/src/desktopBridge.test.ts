import { describe, expect, expectTypeOf, it } from "vitest";
import type { DesktopLaunchId, DesktopLaunchInfo, RaftDesktopBridge } from "./desktopBridge";

// The bridge contract the Desktop preload satisfies and the web reads
// (apps/desktop/src/app/preload.ts, packages/web/src/utils/desktopBridge.ts).
describe("desktop bridge contract", () => {
  it("types how the shell opened the window: the route an update resume reopened, or null", () => {
    expectTypeOf<RaftDesktopBridge["launch"]>().toEqualTypeOf<DesktopLaunchInfo | undefined>();
    expectTypeOf<DesktopLaunchInfo["resumedRoute"]>().toEqualTypeOf<string | null>();
    const launch: DesktopLaunchInfo = { resumedRoute: "/s/acme/channel/c1?thread=c2%3Ap1" };
    expect(launch.resumedRoute).toBe("/s/acme/channel/c1?thread=c2%3Ap1");
  });

  it("types the launch id and window seq for boot telemetry: both or neither (older shells)", () => {
    expectTypeOf<DesktopLaunchInfo["launchId"]>().toEqualTypeOf<DesktopLaunchId | undefined>();
    expectTypeOf<DesktopLaunchInfo["windowSeq"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<DesktopLaunchId>().toMatchTypeOf<string>();
    const older: DesktopLaunchInfo = { resumedRoute: null };
    expect(older.launchId).toBeUndefined();
    // @ts-expect-error a seq without its launch id never happens
    const half: DesktopLaunchInfo = { resumedRoute: null, windowSeq: 0 };
    expect(half.windowSeq).toBe(0);
    // @ts-expect-error a bare string is not a DesktopLaunchId (minted by the desktop preload only)
    const unminted: DesktopLaunchInfo = { resumedRoute: null, launchId: "x", windowSeq: 0 };
    expect(unminted.windowSeq).toBe(0);
  });
});
