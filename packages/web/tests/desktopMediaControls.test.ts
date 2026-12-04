import { mediaControlsCrashGuardProps } from "../src/utils/desktopMediaControls";

describe("mediaControlsCrashGuardProps", () => {
  it("turns off every ⋮ menu item in Raft Desktop, so the crashing menu has no button", () => {
    expect(mediaControlsCrashGuardProps("video", true)).toEqual({
      controlsList: "nodownload noplaybackrate",
      disablePictureInPicture: true,
    });
    expect(mediaControlsCrashGuardProps("audio", true)).toEqual({ controlsList: "nodownload noplaybackrate" });
  });

  it("leaves the browser's native controls unchanged", () => {
    expect(mediaControlsCrashGuardProps("video", false)).toEqual({});
    expect(mediaControlsCrashGuardProps("audio", false)).toEqual({});
  });
});
