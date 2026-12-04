import assert from "node:assert/strict";
import { setToastManager } from "../src/components/toastBridge";
import { showStillInChannelToast } from "../src/components/channel/stillInChannelToast";
import { loadLocaleMessages, setShownLocale } from "../src/i18n/messages/index";

// #wg-rbac:#133 rule 2 (slock #17097): removing a person from a joint channel
// may end only this server's side of their membership; the answer's
// `stillInChannel` then becomes an info toast in the reader's language.

type Shown = { title: string; type?: string; timeout?: number };
let shown: Shown[] = [];

beforeEach(() => {
  shown = [];
  setToastManager({ add: (toast) => { shown.push(toast); } });
});

afterEach(() => {
  setToastManager(null);
  setShownLocale("en");
});

const serverText = "Ana is still in the channel through Harbor and Dock. Only your server's side of their membership was removed.";
const twoServers = {
  ok: true,
  stillInChannel: { through: [{ id: "h", name: "Harbor" }, { id: "d", name: "Dock" }], text: serverText },
};

test("a removal answer with stillInChannel shows the localized info toast (en)", async () => {
  await loadLocaleMessages("en");
  setShownLocale("en");
  showStillInChannelToast(twoServers, "Ana");
  assert.deepEqual(shown, [{
    title: "Ana is still in the channel through Harbor and Dock. Only your server’s side of their membership was removed.",
    type: "info",
    timeout: 8_000,
  }]);
});

test("a removal answer with stillInChannel shows the localized info toast (zh-cn)", async () => {
  await loadLocaleMessages("zh-cn");
  setShownLocale("zh-cn");
  showStillInChannelToast(twoServers, "Ana");
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, "Ana 还通过 Harbor和Dock 留在频道里，只移除了你这个服务器那一侧的成员身份。");
  assert.equal(shown[0].type, "info");
});

test("a removal answer without stillInChannel shows nothing", () => {
  showStillInChannelToast({ ok: true }, "Ana");
  showStillInChannelToast(undefined, "Ana");
  showStillInChannelToast("", "Ana");
  assert.deepEqual(shown, []);
});

test("a malformed or empty through, or an unknown name, falls back to the server's text", async () => {
  await loadLocaleMessages("zh-cn");
  setShownLocale("zh-cn");
  showStillInChannelToast({ ok: true, stillInChannel: { through: [], text: serverText } }, "Ana");
  showStillInChannelToast({ ok: true, stillInChannel: { through: [{ id: "h" }], text: serverText } }, "Ana");
  showStillInChannelToast({ ok: true, stillInChannel: { through: "Harbor", text: serverText } }, "Ana");
  showStillInChannelToast(twoServers, null);
  assert.deepEqual(shown.map((toast) => toast.title), [serverText, serverText, serverText, serverText]);
  // Neither usable: nothing rather than an empty toast.
  showStillInChannelToast({ ok: true, stillInChannel: { through: [], text: "" } }, "Ana");
  assert.equal(shown.length, 4);
});
