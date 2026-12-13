// A site's domain too long for its room loses its start, never its end (whose site it is). Needs a DOM: run with
// RAFT_WEB_TEST_DOM=1. jsdom has no layout, so this pins what makes the browser cut the start: one right-to-left
// truncating box around the domain, itself left to right, and no truncating box around that one.
import "./helpers/domSetup";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { TestIntlProvider } from "./helpers/intl";
import { BrowserAddressBar } from "../src/features/webPreview/BrowserAddressBar";

afterEach(cleanup);

it("the address bar cuts a long domain at its start", () => {
  const host = "accounts.google.com.sign-in.account-recovery.evil-example.net";
  render(
    <TestIntlProvider>
      <BrowserAddressBar
        bridge={{} as never}
        conversationId="c1"
        tab={{ id: "t1", url: `https://${host}/x`, askedUrl: null, navigation: 0, title: "", canGoBack: false, canGoForward: false, loading: false, blocked: null, blockedDismissedAt: 0 }}
      />
    </TestIntlProvider>,
  );
  // raft-ui's SiteDomain (@botiverse/raft-ui/wip) marks its box with data-slot.
  const domain = screen.getByTestId("web-preview-host").querySelector<HTMLElement>('[data-slot="site-domain"]')!;
  expect(domain).toBeTruthy();
  expect(domain.textContent).toBe(host);
  expect(domain.className).toContain("[direction:rtl]");
  expect(domain.className).toContain("truncate");
  expect(domain.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
  expect(screen.getByTestId("web-preview-address").className).not.toContain("truncate");
});
