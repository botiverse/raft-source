import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { TestIntlProvider } from "./helpers/intl";
import { __setEmbedModeForTests } from "../src/embed";
import { hostOpenAppHash, hostOpenExternalHash } from "../src/embed/hostOpenExternal";
import { ConnectedAppUrlLink } from "../src/features/apps/connected-apps/ConnectedAppUrlLink";

// #proj-workspace:#355: in the Raft App's settings WebView (shell=host), an App's
// homepage link must never open a window or take the WebView to the App's site,
// where a Raft sign-in could reach a third-party page. It asks the App to open it
// outside (#host=open-external, mobile 1.28) and offers Copy link for older Apps.
// An App that declares hostOpen=app is asked with #host=open-app instead, which
// says the link is an App's (#proj-workspace:#356).

const HOME = "https://apps.example.test/home?a=1";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function renderLink(variant?: "button") {
  return render(<TestIntlProvider><ConnectedAppUrlLink url={HOME} label="apps.example.test" variant={variant} /></TestIntlProvider>);
}

test("the head's button (an installed App's Open {site}) is the same link: a new tab on the web, the request in the host shell", () => {
  const web = __setEmbedModeForTests({ embedded: false, shell: "web" });
  try {
    const view = renderLink("button");
    const link = view.getByRole("link", { name: /^apps\.example\.test/u });
    assert.equal(link.tagName, "A");
    assert.equal(link.getAttribute("target"), "_blank");
    assert.equal(link.getAttribute("href"), HOME);
    assert.ok(view.queryByTestId("connected-app-url-copy") === null, "no Copy link on the web");
  } finally {
    web();
    cleanup();
  }
  const host = __setEmbedModeForTests({ embedded: true, shell: "host" });
  const before = window.location.pathname + window.location.search;
  try {
    const view = renderLink("button");
    const link = view.getByRole("link", { name: /^apps\.example\.test/u });
    assert.equal(link.getAttribute("target"), null, "no new window");
    assert.equal(link.getAttribute("href"), `#host=open-external&to=${encodeURIComponent(HOME)}`, "the href is the request, never the App's URL");
    assert.equal(view.container.querySelector(`a[href^="http"]`) === null, true, "no anchor in the DOM points at the site");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, "the WebView stays on Raft's page");
    assert.equal(window.location.pathname + window.location.search, before);
    assert.ok(view.getByTestId("connected-app-url-copy"), "Copy link for an App that ignores the request");
  } finally {
    host();
  }
});

test("on the web, the homepage opens in a new tab as before, with no Copy link", () => {
  const restore = __setEmbedModeForTests({ embedded: false, shell: "web" });
  try {
    const view = renderLink();
    const link = view.getByRole("link");
    assert.equal(link.getAttribute("target"), "_blank");
    assert.equal(link.getAttribute("href"), HOME);
    assert.ok(view.queryByTestId("connected-app-url-copy") === null, "no Copy link on the web");
  } finally {
    restore();
  }
});

test("in the host shell, a tap asks the App to open it outside and never navigates or opens a window", () => {
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host" });
  const before = window.location.pathname + window.location.search;
  try {
    const view = renderLink();
    const link = view.getByRole("link");
    assert.equal(link.getAttribute("target"), null, "no new window");
    assert.equal(link.getAttribute("href"), `#host=open-external&to=${encodeURIComponent(HOME)}`, "the href is the request, never the App's URL");
    assert.equal(view.container.querySelector(`a[href^="http"]`) === null, true, "no anchor in the DOM points at the site");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, "the WebView stays on Raft's page");
    assert.equal(window.location.pathname + window.location.search, before);
    assert.equal(window.location.hash, `#host=open-external&to=${encodeURIComponent(HOME)}`);
    assert.ok(view.getByTestId("connected-app-url-copy"), "Copy link for an App that ignores the request");
  } finally {
    restore();
  }
});

test("in the host shell of an App that opens Apps itself (hostOpen=app), a tap asks with #host=open-app, never navigating or opening a window", () => {
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true });
  const before = window.location.pathname + window.location.search;
  try {
    const view = renderLink();
    const link = view.getByRole("link");
    assert.equal(link.getAttribute("target"), null, "no new window");
    assert.equal(link.getAttribute("href"), `#host=open-app&to=${encodeURIComponent(HOME)}`, "the href is the request, never the App's URL");
    assert.equal(view.container.querySelector(`a[href^="http"]`) === null, true, "no anchor in the DOM points at the site");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, "the WebView stays on Raft's page");
    assert.equal(window.location.pathname + window.location.search, before);
    assert.equal(window.location.hash, `#host=open-app&to=${encodeURIComponent(HOME)}`);
  } finally {
    restore();
  }
});

test("with hostOpen=app, an address that isn't https still asks with #host=open-external, as before", () => {
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host", hostOpensApps: true });
  const plainHttp = "http://apps.example.test/home";
  try {
    const view = render(<TestIntlProvider><ConnectedAppUrlLink url={plainHttp} /></TestIntlProvider>);
    const link = view.getByRole("link");
    assert.equal(link.getAttribute("href"), `#host=open-external&to=${encodeURIComponent(plainHttp)}`);
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(window.location.hash, `#host=open-external&to=${encodeURIComponent(plainHttp)}`);
  } finally {
    restore();
  }
});

test("Copy link puts the address on the clipboard", async () => {
  const restore = __setEmbedModeForTests({ embedded: true, shell: "host" });
  const written: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { written.push(text); } } });
  try {
    const view = renderLink();
    fireEvent.click(view.getByTestId("connected-app-url-copy"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(written, [HOME]);
  } finally {
    restore();
  }
});

test("only an http(s) address is ever sent to the App", () => {
  assert.equal(hostOpenExternalHash("javascript:alert(1)"), null);
  assert.equal(hostOpenExternalHash("raft://open"), null);
  assert.equal(hostOpenExternalHash("not a url"), null);
  assert.equal(hostOpenExternalHash("http://x.test/"), `#host=open-external&to=${encodeURIComponent("http://x.test/")}`);
});

test("only an https address is ever sent to the App as an App's (#host=open-app)", () => {
  assert.equal(hostOpenAppHash("https://x.test/a?b=1"), `#host=open-app&to=${encodeURIComponent("https://x.test/a?b=1")}`);
  assert.equal(hostOpenAppHash("HTTPS://X.test"), `#host=open-app&to=${encodeURIComponent("https://x.test/")}`, "normalized as for open-external");
  assert.equal(hostOpenAppHash("http://x.test/"), null);
  assert.equal(hostOpenAppHash("javascript:alert(1)"), null);
  assert.equal(hostOpenAppHash("not a url"), null);
});
