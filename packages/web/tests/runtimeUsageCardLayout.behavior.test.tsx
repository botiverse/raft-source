// DOM nodes never go to node:assert as values (tests/assertionNullCompareGuard.test.ts).
// The runtime usage card, laid out from what it is read for (#oar-raft:3a3f8fc1, xxchan):
// - a healthy card has no action row and no "OK" chip: the account, its windows, its resets left and credits
//   (always in sight), and Refresh beside "Updated …";
// - Upgrade is a text link in the version line, and gone once it has an outcome (a failure offers Retry);
// - a limit reset is offered only once a window is nearly used up (a quiet button), and as the card's main
//   action, with why, once the account is limited;
// - Sign out sits in the Computer's own account's menu;
// - signed out, the card says what that stops and offers one full-width "Sign in to …";
// - no sentence repeats a tag (Kirby's copy pass): a reauth account has its tag and Sign in, a reset button no count.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RuntimeAccountUsageSnapshot, RuntimeAuthRuntime, RuntimeAuthStatus } from "@botiverse/raft-shared";

import { TestIntlProvider } from "./helpers/intl";
import { RuntimeUsageSurface } from "../src/components/machine/RuntimeUsageSurface";
import type { SurfaceAuth, SurfaceLimitReset } from "../src/components/machine/RuntimeUsageSurface";
import { limitResetOffer } from "../src/components/machine/limitResetOffer";
import type { RuntimeUpgradeState } from "../src/features/computer/runtimeUpgradeOutcomeCopy";
import type { RuntimeAuthClient, RuntimeAuthView } from "../src/utils/runtimeAuthClient";
import { RuntimeSignInDialog } from "../src/features/computer/RuntimeSignInDialog";

afterEach(cleanup);

type Account = RuntimeAccountUsageSnapshot["accounts"][number];

const RESET = "2099-11-24T09:00:00.000Z";
const VIEW: RuntimeAuthView = {
  status: { collectedAt: "2026-11-19T03:00:00.000Z", runtimes: { codex: { kind: "logged_in" } } },
  availability: "ok",
  runtimes: ["codex"],
  logoutRuntimes: ["codex"],
  canAct: true,
  runtimeUpgrade: true,
  upgradableRuntimes: ["codex"],
};

function account(usedRatio: number, extra: Partial<Account> = {}): Account {
  return {
    accountKey: "c".repeat(64),
    planLabel: "pro",
    maskedLabel: "x*****n@botiverse.dev",
    health: usedRatio >= 1 ? "rate_limited" : "ok",
    windows: [{ id: "w_week", label: "Codex · 1 week", status: usedRatio >= 1 ? "limit_reached" : "ok", usedRatio, resetsAt: RESET }],
    limitResetsAvailable: 1,
    credits: { available: true, balance: "1240" },
    ...extra,
  };
}

function snapshot(accounts: Account[]): RuntimeAccountUsageSnapshot {
  return {
    protocolVersion: 2,
    provider: "codex",
    collectedAt: "2026-11-19T03:00:00.000Z",
    staleAfter: "2099-11-19T03:30:00.000Z",
    collectorVersion: "test",
    accounts,
  };
}

function card(options: {
  accounts?: Account[];
  status?: RuntimeAuthStatus;
  upgrade?: RuntimeUpgradeState;
  limitReset?: SurfaceLimitReset | null;
  onSignOut?: () => void;
  onUpgrade?: () => void;
  /** No usage to read: the card is the sign-in alone. */
  noUsage?: boolean;
  locale?: "en" | "zh-cn";
  canAct?: boolean;
  /** The snapshot is past its staleAfter: the card's stale state. */
  stale?: boolean;
} = {}) {
  const auth: SurfaceAuth = {
    runtime: "codex",
    status: options.status ?? { kind: "logged_in" },
    view: options.canAct === false ? { ...VIEW, canAct: false } : VIEW,
    onSignIn: () => {},
    onSignOut: options.onSignOut ?? (() => {}),
    onConnectProvider: () => {},
    onSignOutProvider: () => {},
    upgrade: { state: options.upgrade ?? { kind: "idle" }, onUpgrade: options.onUpgrade ?? (() => {}) },
    update: null,
  };
  render(
    <TestIntlProvider locale={options.locale}>
      <RuntimeUsageSurface
        runtimeId="codex"
        runtimeVersion="0.170.0"
        provider={options.noUsage ? null : "codex"}
        result={options.noUsage ? null : { state: options.stale ? "stale" : "fresh", snapshot: snapshot(options.accounts ?? [account(0.56)]) }}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={auth}
        runtimeName="Codex CLI"
        limitReset={options.limitReset ?? null}
        note={null}
      />
    </TestIntlProvider>,
  );
}

test("a healthy card: no action row, no OK chip, resets left and credits always shown, Check again beside Updated", () => {
  card();
  assert.equal(screen.queryByTestId("runtime-usage-actions") === null, true, "no action row");
  assert.equal(screen.queryByTestId("runtime-account-health") === null, true, "a healthy account needs no word");
  assert.equal(screen.getByTestId("runtime-account-limit-resets").textContent, "1 reset left");
  assert.equal(screen.getByTestId("runtime-account-credits").textContent, "1,240 credits");
  // One line of secondary text, not two chips that look pressable (Kirby).
  assert.equal(screen.getByTestId("runtime-account-facts").textContent, "1 reset left · 1,240 credits");
  assert.equal(screen.queryByTestId("runtime-limit-reset-action") === null, true);
  assert.equal(screen.queryByText("Sign out") === null, true, "Sign out is not a button on the card");
  assert.ok(screen.getByTestId("runtime-usage-refresh").parentElement?.textContent?.includes("Updated"));
  assert.ok(screen.getAllByRole("meter")[0]?.textContent?.startsWith("Week"), "a known window in the reader's language");
});

test("a reset is offered only once a window is nearly used up, and leads once the account is limited", () => {
  assert.equal(limitResetOffer(account(0.56)), null, "56% with days to go: no button");
  assert.deepEqual(limitResetOffer(account(0.85)), { primary: false });
  assert.deepEqual(limitResetOffer(account(1)), { primary: true });
  // Only a model's own window used up (Codex's Spark): the account is not limited, so a quiet button.
  const spark = { id: "w_spark", label: "GPT-5.3-Codex-Spark · 1 week", status: "limit_reached" as const, usedRatio: 1, resetsAt: RESET, scope: { kind: "model" as const, name: "GPT-5.3-Codex-Spark" } };
  assert.deepEqual(limitResetOffer(account(0.3, { health: "rate_limited", windows: [account(0.3).windows[0]!, spark] })), { primary: false });

  card({ accounts: [account(0.85)], limitReset: { primary: false, onUse: () => {} } });
  // No count on the button: the facts line above already says "1 reset left".
  assert.equal(screen.getByTestId("runtime-limit-reset-action").textContent, "Use a reset");
  assert.equal(screen.getByTestId("runtime-account-limit-resets").textContent, "1 reset left");
  assert.equal(screen.queryByTestId("runtime-limit-callout") === null, true);
  cleanup();

  card({ accounts: [account(1)], limitReset: { primary: true, onUse: () => {} } });
  // No banner: the "used up" tag already says the limit is used up (xxchan: a sentence
  // restating it is noise). The reset is the card's one primary action.
  assert.equal(screen.queryByTestId("runtime-limit-callout") === null, true);
  assert.equal(screen.getByTestId("runtime-limit-reset-action").hasAttribute("data-primary-action"), true);
  assert.equal(screen.getByTestId("runtime-limit-reset-action").hasAttribute("data-primary-action"), true);
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "used up");
});

test("Sign out sits in the account's menu", async () => {
  let signedOut = 0;
  card({ onSignOut: () => { signedOut += 1; } });
  fireEvent.click(screen.getByTestId("runtime-account-menu"));
  fireEvent.click(await screen.findByTestId("runtime-auth-sign-out"));
  assert.equal(signedOut, 1);
});

test("Upgrade is a link in the version line, and gone once it has an outcome", () => {
  card();
  const link = screen.getByTestId("runtime-upgrade-action");
  assert.equal(link.tagName, "SPAN", "a text link in the sentence, not a button");
  assert.equal(link.parentElement?.textContent, "0.170.0Upgrade");
  cleanup();

  // With no update check reported (an older Computer), a press that upgraded used to leave the button: no more.
  card({ upgrade: { kind: "done", result: { kind: "upgraded", from: "0.162.0", to: "0.170.0" } } });
  assert.equal(screen.queryByTestId("runtime-upgrade-action") === null, true);
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "Upgraded Codex CLI from 0.162.0 to 0.170.0.");
  cleanup();

  card({ upgrade: { kind: "done", result: { kind: "current", version: "0.170.0" } } });
  assert.equal(screen.queryByTestId("runtime-upgrade-action") === null, true);
  cleanup();

  // A failure another press may fix brings Upgrade back beside the outcome (said once, not "Try again. Try again").
  let pressed = 0;
  card({ upgrade: { kind: "refused", reason: "failed" }, onUpgrade: () => { pressed += 1; } });
  assert.equal(screen.getByTestId("runtime-upgrade-outcome").textContent, "Couldn't upgrade Codex CLI. Try again.");
  assert.equal(screen.getByTestId("runtime-upgrade-action").textContent, "Upgrade");
  fireEvent.click(screen.getByTestId("runtime-upgrade-action"));
  assert.equal(pressed, 1);
  cleanup();

  card({ upgrade: { kind: "refused", reason: "computer_offline" } });
  assert.equal(screen.queryByTestId("runtime-upgrade-action") === null, false, "back online, it can be pressed again");
  cleanup();

  // Timed out: it may still finish there, so no second press is offered.
  card({ upgrade: { kind: "refused", reason: "computer_timeout" } });
  assert.equal(screen.queryByTestId("runtime-upgrade-action") === null, true);
  cleanup();

  // Running: the same link, busy, so focus stays on it.
  let pressedWhileRunning = 0;
  card({ upgrade: { kind: "running" }, onUpgrade: () => { pressedWhileRunning += 1; } });
  const busy = screen.getByTestId("runtime-upgrade-action");
  assert.equal(busy.getAttribute("aria-disabled"), "true");
  assert.equal(busy.textContent, "Upgrading…");
  fireEvent.click(busy);
  assert.equal(pressedWhileRunning, 0);
});

test("a used-up account still running on credits is not told its agents wait", () => {
  card({ accounts: [account(1, { health: "ok" })], limitReset: { primary: true, onUse: () => {}, onCredits: true } });
  const banner = screen.getByTestId("runtime-limit-callout");
  assert.equal(banner.getAttribute("data-slot"), "banner", "the DS Banner, not a hand-made box");
  assert.ok(banner.contains(screen.getByTestId("runtime-limit-reset-action")), "the reset is the banner's action");
  const callout = banner.textContent ?? "";
  assert.match(callout, /A reset stops it spending credits\./);
  assert.doesNotMatch(callout, /wait/);
});

test("with no own account drawn (nothing read yet), Sign out and the reset stay reachable under the usage", () => {
  card({ accounts: [account(0.56, { agentIds: ["a1"] })], limitReset: { primary: false, onUse: () => {} } });
  assert.equal(screen.queryByTestId("runtime-account-menu") === null, true);
  const actions = screen.getByTestId("runtime-usage-actions");
  assert.ok(actions.textContent?.includes("Sign out"));
  assert.ok(actions.textContent?.includes("Use a reset"));
  assert.doesNotMatch(actions.textContent ?? "", /left/);
});

test("signed out: the Not signed in tag and one full-width Sign in, no sentence repeating them (xxchan, #oar-raft msg=4fb971ed)", () => {
  card({ status: { kind: "logged_out" } });
  assert.equal(screen.queryByTestId("runtime-auth-signed-out-impact") === null, true);
  assert.equal(screen.queryByTestId("runtime-auth-last-account") === null, true);
  assert.equal(screen.getByTestId("runtime-auth-sign-in").textContent, "Sign in to Codex CLI");
  assert.equal(screen.queryByRole("meter") === null, true, "no empty usage block");
  // "Not signed in" ends the title line, so the version line stays the second line (Kirby).
  assert.ok(screen.getByTestId("runtime-usage-title").parentElement?.contains(screen.getByTestId("runtime-auth-logged-out")));
});

test("signed out with lastAccount shows the last signed-in email or displayName in en and zh-cn (#oar-raft:#42)", () => {
  card({ status: { kind: "logged_out", lastAccount: { maskedLabel: "x*****n@botiverse.dev" } } });
  assert.equal(screen.getByTestId("runtime-auth-last-account").textContent, "Last signed in as x*****n@botiverse.dev");
  assert.equal(screen.getByTestId("runtime-auth-logged-out").textContent, "Signed out");
  assert.equal(screen.getByTestId("runtime-auth-sign-in").textContent, "Sign in to Codex CLI");
  cleanup();

  card({ locale: "zh-cn", status: { kind: "logged_out", lastAccount: { maskedLabel: "x*****n@botiverse.dev" } } });
  assert.equal(screen.getByTestId("runtime-auth-last-account").textContent, "上次登录：x*****n@botiverse.dev");
  cleanup();

  card({ status: { kind: "logged_out", lastAccount: { displayName: "Ada" } } });
  assert.equal(screen.getByTestId("runtime-auth-last-account").textContent, "Last signed in as Ada");
});

test("no credits left reads orange in the facts line", () => {
  card({ accounts: [account(0.56, { credits: { available: false } })] });
  const credits = screen.getByTestId("runtime-account-credits");
  assert.equal(credits.classList.contains("text-warning-strong"), true);
  assert.equal(screen.getByTestId("runtime-account-limit-resets").classList.contains("text-warning-strong"), false);
});

test("a card with no usage shows the signed-in account under the title or the Signed in chip on the title line, never both", () => {
  card({ noUsage: true, status: { kind: "logged_in", account: { maskedLabel: "x*****n@botiverse.dev", planLabel: "pro" } } });
  assert.equal(screen.getByTestId("runtime-auth-account").textContent, "x*****n@botiverse.dev · Pro");
  assert.equal(screen.queryByTestId("runtime-auth-logged-in") === null, true);
  cleanup();

  card({ noUsage: true, status: { kind: "logged_in" } });
  assert.equal(screen.queryByTestId("runtime-auth-account") === null, true);
  assert.ok(screen.getByTestId("runtime-usage-title").parentElement?.contains(screen.getByTestId("runtime-auth-logged-in")));
});

test("subscription plan reads as a plan in en and zh-cn, normalising known lowercase tiers and keeping branded names (#oar-raft:#44)", () => {
  card({ accounts: [account(0.56, { planLabel: "team" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Team plan");
  cleanup();

  card({ locale: "zh-cn", accounts: [account(0.56, { planLabel: "team" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Team 套餐");
  cleanup();

  card({ accounts: [account(0.56, { planLabel: "max" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Max plan");
  cleanup();

  card({ accounts: [account(0.56, { planLabel: "SuperGrok" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "SuperGrok plan");
  cleanup();

  card({ accounts: [account(0.56, { planLabel: "Plan a" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Plan a");
  cleanup();

  card({ locale: "zh-cn", accounts: [account(0.56, { planLabel: "Team 套餐" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Team 套餐");
  cleanup();

  card({ accounts: [account(0.56, { planLabel: "constructor" })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "constructor plan");
  cleanup();

  card({ accounts: [account(0.56, { planLabel: "   " })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Runtime account");
  cleanup();

  card({ accounts: [account(0.56, { planLabel: undefined })] });
  assert.equal(screen.getByTestId("runtime-account-plan").textContent, "Runtime account");
});

test("one model group used up while the account runs others: a warning chip, not a healthy card (#oar-raft bf7c6b31)", () => {
  const gemini = { id: "w_gem5h", label: "Gemini Models · 5 hours", status: "limit_reached" as const, usedRatio: 1, resetsAt: RESET, scope: { kind: "models" as const, name: "Gemini Models" } };
  const claudeGpt = { id: "w_cg5h", label: "Claude and GPT models · 5 hours", status: "ok" as const, usedRatio: 0.2, resetsAt: RESET, scope: { kind: "models" as const, name: "Claude and GPT models" } };
  card({ accounts: [account(0.2, { health: "ok", windows: [gemini, claudeGpt], credits: undefined, limitResetsAvailable: undefined })] });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "some models used up");
  cleanup();

  // Every group has room: no chip.
  card({ accounts: [account(0.2, { health: "ok", windows: [{ ...gemini, status: "ok", usedRatio: 0.5 }, claudeGpt], credits: undefined, limitResetsAvailable: undefined })] });
  assert.equal(screen.queryByTestId("runtime-account-health") === null, true);
  cleanup();

  // The whole account rate limited keeps its own word.
  card({ accounts: [account(1, { windows: [gemini, { ...claudeGpt, status: "limit_reached", usedRatio: 1 }], credits: undefined, limitResetsAvailable: undefined })] });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "used up");
});

test("every model group used up while OAR says not rate limited: maybe on credits while credits are not reported", () => {
  const gemini = { id: "w_gem5h", label: "Gemini Models · 5 hours", status: "limit_reached" as const, usedRatio: 1, resetsAt: RESET, scope: { kind: "models" as const, name: "Gemini Models" } };
  const claudeGpt = { id: "w_cgwk", label: "Claude and GPT models · week", status: "limit_reached" as const, usedRatio: 1, resetsAt: RESET, scope: { kind: "models" as const, name: "Claude and GPT models" } };
  const claudeGpt5h = { ...claudeGpt, id: "w_cg5h", label: "Claude and GPT models · 5 hours", status: "ok" as const, usedRatio: 0.3 };
  card({ accounts: [account(1, { health: "ok", windows: [gemini, claudeGpt5h, claudeGpt], credits: undefined, limitResetsAvailable: undefined })] });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "may be on credits", "a group with one window used up counts as used up");
  cleanup();

  // Credits reported: each row says it runs on credits (as Codex's), no chip.
  card({ accounts: [account(1, { health: "ok", windows: [gemini, claudeGpt], credits: { available: true, balance: "300" }, limitResetsAvailable: undefined })] });
  assert.equal(screen.queryByTestId("runtime-account-health") === null, true);
  cleanup();

  // Credits reported as none: used up, whatever OAR's flag says.
  card({ accounts: [account(1, { health: "ok", windows: [gemini, claudeGpt], credits: { available: false }, limitResetsAvailable: undefined })] });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "used up");
});

// DeepSeek Harness: a status-only runtime (no sign-in in OAR, `runtimeAuthStatusOnly`). Its card says how
// its key is set, to every viewer, and never offers Sign in; a missing dsh gets its install line.
function dshCard(status: RuntimeAuthStatus, canAct = true) {
  const view: RuntimeAuthView = {
    status: { collectedAt: "2026-11-19T03:00:00.000Z", runtimes: { dsh: status } },
    availability: "ok",
    runtimes: ["claude", "codex", "kimi", "qoder"],
    logoutRuntimes: [],
    canAct,
  };
  render(
    <TestIntlProvider>
      <RuntimeUsageSurface
        runtimeId="dsh"
        runtimeVersion="0.2.2-rc.1"
        provider={null}
        result={null}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={{ runtime: "dsh", status, view, onSignIn: () => {}, onSignOut: () => {}, onConnectProvider: () => {}, onSignOutProvider: () => {}, upgrade: null, update: null }}
        runtimeName="DeepSeek Harness"
        limitReset={null}
        note={null}
      />
    </TestIntlProvider>,
  );
}

test("DeepSeek Harness: an installed dsh (status unknown) shows how its key is set and no Sign in, also to a viewer who cannot act", () => {
  for (const canAct of [true, false]) {
    dshCard({ kind: "unknown" }, canAct);
    assert.match(screen.getByTestId("runtime-auth-credentials-note").textContent ?? "", /DEEPSEEK_API_KEY.*mode 600|mode 600.*DEEPSEEK_API_KEY/, String(canAct));
    assert.equal(screen.queryByRole("button", { name: /Sign in/ }) === null, true, `no Sign in (canAct ${canAct})`);
    assert.equal(screen.queryByTestId("runtime-auth-unavailable") === null, true, "never \"upgrade this Computer to sign in\"");
    cleanup();
  }
});

test("DeepSeek Harness: not installed shows its npm install line, not the credentials note", () => {
  dshCard({ kind: "unavailable", reason: "not_installed" });
  assert.ok(screen.getByTestId("runtime-auth-install-line").textContent?.includes("npm install -g @deepseek-ai/dsh"));
  assert.equal(screen.queryByTestId("runtime-auth-credentials-note") === null, true);
  assert.equal(screen.queryByRole("button", { name: /Sign in/ }) === null, true);
});

// Bottega: status-only too; each agent's provider and key are its own (set by Raft), so the note says so.
function bottegaCard(status: RuntimeAuthStatus, canAct = true) {
  const view: RuntimeAuthView = {
    status: { collectedAt: "2026-11-30T03:00:00.000Z", runtimes: { bottega: status } },
    availability: "ok",
    runtimes: ["claude", "codex", "kimi", "qoder"],
    logoutRuntimes: [],
    canAct,
  };
  render(
    <TestIntlProvider>
      <RuntimeUsageSurface
        runtimeId="bottega"
        runtimeVersion="0.3.5"
        provider={null}
        result={null}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={{ runtime: "bottega", status, view, onSignIn: () => {}, onSignOut: () => {}, onConnectProvider: () => {}, onSignOutProvider: () => {}, upgrade: null, update: null }}
        runtimeName="Bottega"
        limitReset={null}
        note={null}
      />
    </TestIntlProvider>,
  );
}

test("Bottega: installed (status unknown) says its providers are set per agent, with no Sign in, also to a viewer who cannot act", () => {
  for (const canAct of [true, false]) {
    bottegaCard({ kind: "unknown" }, canAct);
    assert.match(screen.getByTestId("runtime-auth-credentials-note").textContent ?? "", /Bottega has no sign-in here/, String(canAct));
    assert.equal(screen.queryByRole("button", { name: /Sign in/ }) === null, true, `no Sign in (canAct ${canAct})`);
    assert.equal(screen.queryByTestId("runtime-auth-unavailable") === null, true, "never \"upgrade this Computer to sign in\"");
    cleanup();
  }
});

test("Bottega: not installed shows its npm install line; too old says so; neither shows the credentials note", () => {
  bottegaCard({ kind: "unavailable", reason: "not_installed" });
  assert.ok(screen.getByTestId("runtime-auth-install-line").textContent?.includes("npm install -g @botiverse/bottega"));
  assert.equal(screen.queryByTestId("runtime-auth-credentials-note") === null, true);
  assert.equal(screen.queryByRole("button", { name: /Sign in/ }) === null, true);
  cleanup();
  bottegaCard({ kind: "unavailable", reason: "version_unsupported" });
  assert.ok(screen.getByTestId("runtime-auth-cli-unavailable"));
  assert.equal(screen.queryByTestId("runtime-auth-credentials-note") === null, true);
});

// Devin CLI: status-only (no web login/logout actions), backed by real `devin auth status`.
function devinCard(status: RuntimeAuthStatus, canAct = true) {
  const view: RuntimeAuthView = {
    status: { collectedAt: "2026-12-10T08:00:00.000Z", runtimes: { devin: status } },
    availability: "ok",
    runtimes: ["claude", "codex", "kimi", "qoder"],
    logoutRuntimes: [],
    canAct,
  };
  render(
    <TestIntlProvider>
      <RuntimeUsageSurface
        runtimeId="devin"
        runtimeVersion="3000.14.30821"
        provider={null}
        result={null}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={{ runtime: "devin", status, view, onSignIn: () => {}, onSignOut: () => {}, onConnectProvider: () => {}, onSignOutProvider: () => {}, upgrade: null, update: null }}
        runtimeName="Devin CLI"
        limitReset={null}
        note={null}
      />
    </TestIntlProvider>,
  );
}

test("Devin CLI: installed card shows local sign-in status and credentials note with no web Sign in/out button", () => {
  for (const status of [
    { kind: "logged_in", account: { maskedLabel: "a****@example.com", planLabel: "Pro", methodLabel: "Devin" } } as const,
    { kind: "logged_out" } as const,
    { kind: "unknown" } as const,
  ]) {
    devinCard(status, true);
    assert.match(screen.getByTestId("runtime-auth-credentials-note").textContent ?? "", /devin auth login.*WINDSURF_API_KEY/, status.kind);
    assert.equal(screen.queryByRole("button", { name: /Sign in|Sign out/ }) === null, true, `no web auth button (${status.kind})`);
    assert.equal(screen.queryByTestId("runtime-auth-unavailable") === null, true, `no upgrade-to-sign-in (${status.kind})`);
    cleanup();
  }
});

test("Devin CLI: not installed shows its curl install line, not the credentials note", () => {
  devinCard({ kind: "unavailable", reason: "not_installed" });
  assert.ok(screen.getByTestId("runtime-auth-install-line").textContent?.includes("curl -fsSL https://cli.devin.ai/install.sh | bash"));
  assert.equal(screen.queryByTestId("runtime-auth-credentials-note") === null, true);
  assert.equal(screen.queryByRole("button", { name: /Sign in/ }) === null, true);
});

// MiniMax Code (#oar-raft:#116): a web sign-in (device code), no sign-out, and no status query in OAR:
// an installed card reads `unknown`, so it offers Sign in and never names an account.
function minimaxCard(status: RuntimeAuthStatus, computerRuntimes: RuntimeAuthView["runtimes"] = ["claude", "codex", "kimi", "qoder", "minimax-code"]) {
  const view: RuntimeAuthView = {
    status: { collectedAt: "2026-12-12T08:00:00.000Z", runtimes: { "minimax-code": status } },
    availability: "ok",
    runtimes: computerRuntimes,
    logoutRuntimes: ["claude", "codex", "kimi"],
    canAct: true,
  };
  render(
    <TestIntlProvider>
      <RuntimeUsageSurface
        runtimeId="minimax-code"
        runtimeVersion="0.8.5"
        provider={null}
        result={null}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={{ runtime: "minimax-code", status, view, onSignIn: () => {}, onSignOut: () => {}, onConnectProvider: () => {}, onSignOutProvider: () => {}, upgrade: null, update: null }}
        runtimeName="MiniMax Code"
        limitReset={null}
        note={null}
      />
    </TestIntlProvider>,
  );
}

test("MiniMax Code: an installed card (status unknown) offers Sign in, names no account and has no Sign out", () => {
  minimaxCard({ kind: "unknown" });
  assert.equal(screen.getByTestId("runtime-auth-sign-in").textContent, "Sign in to MiniMax Code");
  assert.equal(screen.queryByRole("button", { name: /Sign out/ }) === null, true);
  assert.equal(screen.queryByTestId("runtime-auth-credentials-note") === null, true, "not a status-only card");
});

test("MiniMax Code: not installed shows its npm install line, and no Sign in", () => {
  minimaxCard({ kind: "unavailable", reason: "not_installed" });
  assert.ok(screen.getByTestId("runtime-auth-install-line").textContent?.includes("npm install -g @minimax-ai/code"));
  assert.equal(screen.queryByTestId("runtime-auth-sign-in") === null, true);
});

test("MiniMax Code: a Computer from before its web sign-in offers no Sign in (it would drop the start)", () => {
  minimaxCard({ kind: "unknown" }, ["claude", "codex", "kimi", "qoder"]);
  assert.equal(screen.queryByTestId("runtime-auth-sign-in") === null, true);
});

test("reauth: the tag and Sign in under the account, no sentence repeating the tag and no last-known meters (Kirby)", () => {
  const reauth = account(0.56, { health: "reauth_required" });
  card({ accounts: [reauth] });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "sign in again");
  const block = screen.getByTestId("runtime-account-plan").closest(".px-4");
  // The facts line is the account's only line of text.
  assert.deepEqual([...(block?.querySelectorAll("p") ?? [])].map((p) => p.getAttribute("data-testid")), ["runtime-account-facts"]);
  assert.equal(screen.queryByRole("meter") === null, true);
  const signIn = screen.getByTestId("runtime-auth-sign-in");
  assert.equal(signIn.textContent, "Sign in to Codex CLI");
  assert.ok(block?.contains(signIn), "under the Computer's own account");
  cleanup();

  // A viewer who may not act reads the tag alone.
  card({ accounts: [reauth], canAct: false });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "sign in again");
  assert.equal(screen.queryByTestId("runtime-auth-sign-in") === null, true);
  cleanup();

  // An account that could not be read: its "error" tag says it, no sentence under it.
  card({ accounts: [account(0.56, { health: "error" })] });
  assert.equal(screen.getByTestId("runtime-account-health").textContent, "error");
  assert.equal(screen.queryByText("Couldn't read usage.") === null, true);
});

test("stale: the accounts dim together under a full-strength notice, no sunken fill, the footer undimmed (#proj-mobile:5a898db3)", () => {
  card({ stale: true });
  const accounts = screen.getByTestId("runtime-usage-accounts");
  // The offline rack card's and the App's (mobile #6050) dim: the whole block, never greyed texts one by one.
  assert.equal(accounts.classList.contains("opacity-dimmed"), true, "the accounts are dimmed");
  const notice = screen.getByText("Out of date");
  assert.equal(accounts.contains(notice), false, "the notice is not under the dim");
  assert.equal(accounts.contains(screen.getByTestId("runtime-usage-refresh")), false, "Check again is not under the dim");
  const surface = accounts.parentElement;
  assert.ok(surface);
  assert.equal(surface.className.includes("bg-fill-muted"), false, "no sunken surface");
  assert.equal(screen.getByTestId("runtime-account-plan").className.includes("text-foreground-muted"), false, "data text keeps the body colour");
  cleanup();

  card();
  assert.equal(screen.getByTestId("runtime-usage-accounts").classList.contains("opacity-dimmed"), false, "a fresh card is not dimmed");
});

// #oar-raft:#116: the card's Sign in dialog. MiniMax Code asks MiniMax Global
// or China before it starts, with Global preselected; Kimi Code asks with
// nothing chosen (xxchan: no default, no guess). The start carries the region
// chosen. (Here rather than in a new DOM file: web-dom-test-file-ceiling.)

function openSignIn(runtimeId: string, runtime: RuntimeAuthRuntime) {
  const startLogin = vi.fn(() => new Promise<never>(() => {}));
  const client = {
    startLogin,
    cancelLogin: vi.fn(async () => {}),
    invalidate: vi.fn(),
    onLogin: vi.fn(() => () => {}),
    submitCode: vi.fn(async () => {}),
  } as unknown as RuntimeAuthClient;
  render(
    <TestIntlProvider>
      <RuntimeSignInDialog serverId="server-1" machineId="machine-1" runtimeId={runtimeId} runtime={runtime} client={client} onClose={() => {}} />
    </TestIntlProvider>,
  );
  return { startLogin };
}

const continueButton = () => screen.getByRole("button", { name: "Continue" });

test("MiniMax Code: Global and China, Global preselected; Continue starts the login in the region chosen", async () => {
  const { startLogin } = openSignIn("minimax-code", "minimax-code");
  const region = screen.getByTestId("runtime-sign-in-region");
  assert.ok(region.textContent?.includes("MiniMax Global"));
  assert.ok(region.textContent?.includes("MiniMax China"));
  assert.equal(startLogin.mock.calls.length, 0, "nothing starts before the person continues");
  assert.equal(continueButton().hasAttribute("disabled"), false, "Global is already chosen");
  fireEvent.click(continueButton());
  await waitFor(() => assert.equal(startLogin.mock.calls.length, 1));
  assert.deepEqual(startLogin.mock.calls[0], ["server-1", "machine-1", "minimax-code", "global", undefined, undefined]);
});

test("MiniMax Code: choosing China starts the login there", async () => {
  const { startLogin } = openSignIn("minimax-code", "minimax-code");
  fireEvent.click(screen.getByText("MiniMax China"));
  fireEvent.click(continueButton());
  await waitFor(() => assert.equal(startLogin.mock.calls.length, 1));
  assert.equal((startLogin.mock.calls[0] as unknown[])[3], "mainland-cn");
});

test("Kimi Code keeps no preselected region: Continue waits for a choice (the reverse check)", () => {
  const { startLogin } = openSignIn("kimi-sdk", "kimi");
  const region = screen.getByTestId("runtime-sign-in-region");
  assert.ok(region.textContent?.includes("Kimi Code (kimi.ai/code)"));
  assert.equal(region.textContent?.includes("MiniMax"), false);
  assert.equal(continueButton().hasAttribute("disabled"), true);
  assert.equal(startLogin.mock.calls.length, 0);
});

test("#proj-runtime:#163: RuntimeSignInDialog renders Pi Google AI Ultra info notice verbatim as plain text with only https links clickable", async () => {
  const listeners: Array<{ event: (message: { serverId: string; machineId: string; runtime: string; loginId: string; event: unknown }) => void }> = [];
  const startLogin = vi.fn(async () => ({ loginId: "rtl_ultra_notice_0001" }));
  const client = {
    startLogin,
    cancelLogin: vi.fn(async () => {}),
    invalidate: vi.fn(),
    onLogin: vi.fn((handlers: { event: (message: { serverId: string; machineId: string; runtime: string; loginId: string; event: unknown }) => void }) => {
      listeners.push(handlers);
      return () => {};
    }),
    submitCode: vi.fn(async () => {}),
  } as unknown as RuntimeAuthClient;
  render(
    <TestIntlProvider>
      <RuntimeSignInDialog
        serverId="server-1"
        machineId="machine-1"
        runtimeId="pi"
        runtime="pi"
        client={client}
        onClose={() => {}}
        provider={{ id: "google-ai-ultra", label: "Google AI Ultra plan", paste: "address" }}
      />
    </TestIntlProvider>,
  );
  await waitFor(() => assert.equal(startLogin.mock.calls.length, 1));
  const notice = "Requests on the Google AI Ultra plan follow Google's <b>Unpaid</b> [terms](http://insecure.example).\n  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services";
  act(() => {
    listeners[0]!.event({ serverId: "server-1", machineId: "machine-1", runtime: "pi", loginId: "rtl_ultra_notice_0001", event: { kind: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?state=s" } });
    listeners[0]!.event({ serverId: "server-1", machineId: "machine-1", runtime: "pi", loginId: "rtl_ultra_notice_0001", event: { kind: "info", message: notice } });
  });
  const infoEl = await screen.findByTestId("runtime-sign-in-info");
  assert.equal(infoEl.textContent, notice, "notice text preserved verbatim");
  assert.ok(infoEl.querySelector("b") === null, "HTML is never interpreted");
  const links = [...infoEl.querySelectorAll("a")].map((a) => ({ href: a.getAttribute("href"), text: a.textContent, target: a.getAttribute("target") }));
  assert.deepEqual(links, [{ href: "https://ai.google.dev/gemini-api/terms#unpaid-services", text: "https://ai.google.dev/gemini-api/terms#unpaid-services", target: "_blank" }]);
});

test("#proj-runtime:#163: Pi PerProviderRow shows Saved locally (unverified) for google-ai-ultra instead of Subscription/Valid", () => {
  const status: RuntimeAuthStatus = {
    kind: "logged_in",
    providers: [
      { id: "google-ai-ultra", label: "Google AI Ultra plan", method: "oauth", subscription: true },
      { id: "anthropic", label: "Anthropic", method: "oauth", subscription: true },
    ],
  };
  const view: RuntimeAuthView = {
    availability: "ok",
    canAct: true,
    runtimes: ["pi"],
    logoutRuntimes: ["pi"],
    status: { collectedAt: "2026-12-12T08:00:00.000Z", runtimes: { pi: status } },
  };
  render(
    <TestIntlProvider>
      <RuntimeUsageSurface
        runtimeId="pi"
        runtimeVersion="1.9.0"
        provider={null}
        result={null}
        loading={false}
        loadError={false}
        check={{ state: "idle", due: true, answerFlash: 0, onCheck: () => {}, onRetryRead: () => {} }}
        auth={{ runtime: "pi", status, view, onSignIn: () => {}, onSignOut: () => {}, onConnectProvider: () => {}, onSignOutProvider: () => {}, upgrade: null, update: null }}
        runtimeName="Pi"
        limitReset={null}
        note={null}
      />
    </TestIntlProvider>,
  );
  const ultraRow = screen.getByTestId("runtime-auth-provider-google-ai-ultra");
  assert.ok(ultraRow.textContent?.includes("Saved locally (unverified)"));
  assert.equal(ultraRow.textContent?.includes("Subscription"), false);
  const anthropicRow = screen.getByTestId("runtime-auth-provider-anthropic");
  assert.ok(anthropicRow.textContent?.includes("Subscription"));
});
