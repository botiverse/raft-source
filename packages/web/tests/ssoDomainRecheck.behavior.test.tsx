import "./helpers/domSetup";

// #triage:#587 site 2: an unverified SSO domain is checked by the page (when
// it appears and when the person comes back), "Check again" sits on its status
// line, a verified domain has no button, and only a pressed check reports a
// failure.
import assert from "node:assert/strict";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, test, vi } from "vitest";
import api from "../src/api/client";
import { SsoDomainsCard } from "../src/features/settings/sso/SsoDomainsCard";
import type { SsoDomainView } from "../src/features/settings/sso/ssoApi";
import { renderWithIntl } from "./helpers/intl";

const record = { type: "TXT" as const, name: "_raft-challenge.acme.com", value: "raft-domain-verification=x" };
const unverified: SsoDomainView = { id: "d1", domain: "acme.com", verified: false, verifiedAt: null, lastCheckedAt: null, lastCheckResult: null, record };

function Harness({ initial }: { initial: SsoDomainView[] }) {
  const [domains, setDomains] = useState(initial);
  return <SsoDomainsCard serverId="s1" domains={domains} canManage onDomainsChange={(update) => setDomains(update)} />;
}

beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-11-23T10:00:00Z") }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function tick(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

test("an unverified domain is checked when it appears; a failed automatic check stays quiet", async () => {
  const post = vi.spyOn(api, "post").mockRejectedValue(new Error("offline"));
  renderWithIntl(<Harness initial={[unverified]} />);
  await tick();
  assert.equal(post.mock.calls.length, 1);
  assert.ok(String(post.mock.calls[0]![0]).endsWith("/sso/domains/d1/verify"));
  assert.ok(screen.queryByRole("alert") === null);
  assert.ok(screen.getByRole("button", { name: "Check again" }));
});

test("absent record: the reason and Check again; coming back re-checks", async () => {
  const absent = { ...unverified, lastCheckedAt: "2026-11-22T00:00:00Z", lastCheckResult: "absent" as const };
  const post = vi.spyOn(api, "post").mockResolvedValue({ data: { domain: absent, result: "absent" } } as never);
  renderWithIntl(<Harness initial={[absent]} />);
  await tick();
  assert.equal(post.mock.calls.length, 1);
  assert.ok(screen.getByText("The DNS record wasn't found."));
  assert.ok(screen.getByRole("button", { name: "Check again" }));
  await tick(5_000);
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(post.mock.calls.length, 2);
});

test("a press answered by the server's cooldown shows no error", async () => {
  const absent = { ...unverified, lastCheckedAt: "2026-11-22T00:00:00Z", lastCheckResult: "absent" as const };
  const cooldown = Object.assign(new Error("429"), { response: { status: 429, data: { error: "This domain was just checked; try again in a few seconds", code: "sso_domain_check_cooldown" } } });
  const post = vi.spyOn(api, "post")
    .mockResolvedValueOnce({ data: { domain: absent, result: "absent" } } as never)
    .mockRejectedValueOnce(cooldown);
  renderWithIntl(<Harness initial={[absent]} />);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await tick();
  assert.equal(post.mock.calls.length, 2);
  assert.ok(screen.queryByText(/just checked/) === null);
  assert.ok(screen.queryByText("Failed to check the domain") === null);
});

test("a viewer who can't manage domains gets no checks and no button", async () => {
  const post = vi.spyOn(api, "post");
  renderWithIntl(<SsoDomainsCard serverId="s1" domains={[unverified]} canManage={false} onDomainsChange={() => {}} />);
  await tick();
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(post.mock.calls.length, 0);
  assert.ok(screen.queryByRole("button", { name: "Check again" }) === null);
});

test("a verified domain has no button and is not checked on return", async () => {
  const verified = { ...unverified, verified: true, verifiedAt: "2026-11-01T00:00:00Z", lastCheckedAt: "2026-11-01T00:00:00Z", lastCheckResult: "present" as const };
  const post = vi.spyOn(api, "post");
  renderWithIntl(<Harness initial={[verified]} />);
  await tick();
  fireEvent(document, new window.Event("visibilitychange"));
  await tick();
  assert.equal(post.mock.calls.length, 0);
  assert.ok(screen.queryByRole("button", { name: "Check again" }) === null);
  assert.ok(screen.queryByText(/Last checked/) === null);
});

test("a pressed check that fails is reported", async () => {
  const failed = { ...unverified, lastCheckedAt: "2026-11-22T00:00:00Z", lastCheckResult: "lookup_failed" as const };
  const post = vi.spyOn(api, "post").mockRejectedValue(new Error("offline"));
  renderWithIntl(<Harness initial={[failed]} />);
  await tick();
  assert.equal(post.mock.calls.length, 1);
  assert.ok(screen.getByText("The DNS lookup failed."));
  assert.ok(screen.queryByText("Failed to check the domain") === null);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await tick();
  assert.equal(post.mock.calls.length, 2);
  assert.ok(screen.getByText("Failed to check the domain"));
});
