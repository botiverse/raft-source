import { mediaControlsCrashGuardProps } from "../src/utils/desktopMediaControls";

describe("mediaControlsCrashGuardProps", () => {
  it("turns off every ⋮ menu item of the native audio controls in Raft Desktop, so the crashing menu has no button", () => {
    expect(mediaControlsCrashGuardProps(true)).toEqual({ controlsList: "nodownload noplaybackrate" });
  });

  it("leaves the browser's native controls unchanged", () => {
    expect(mediaControlsCrashGuardProps(false)).toEqual({});
  });
});
