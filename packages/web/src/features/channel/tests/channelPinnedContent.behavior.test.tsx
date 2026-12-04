/**
 * Channel details › Pinned content (the channel announcement, #proj-chat:#35, cindyz): a section heading
 * "Pinned content" / 「置顶内容」 over one box. Pinned: one row that opens the Artifact (its kind's icon, the title,
 * "Updated by X · time"), with ⋯ (Replace pin, Unpin) only for who may change it. Nothing pinned: the same heading
 * over a muted "Nothing pinned" and Pin an Artifact, for who may pin; nothing at all for anyone else. A joint a
 * sharing server has it off on (`announcementUnavailable`): a line saying why, and no Pin an Artifact.
 * Absence is asserted as `assert.ok(x === null)`, never with a DOM node inside node:assert.
 */
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { asArtifactId } from "@botiverse/raft-shared";
import type { ArtifactKind, ChannelAnnouncementForPerson } from "@botiverse/raft-shared";

import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { ChannelAnnouncementField } from "../../../components/channel/ChannelAnnouncementField";
import { ChannelAnnouncementStripPlaceholder } from "../../../components/channel/ChannelAnnouncementStrip";
import { channelAnnouncementNoticeLine } from "../../../components/channel/channelAnnouncementNotice";
import { patchChannel } from "../../../store/channelDomain";
import type { ChannelDomainState } from "../../../store/channelDomain";
import { en as enMessages } from "../../../i18n/messages/en";
import { zhCn as zhCnMessages } from "../../../i18n/messages/zh-cn";
import { zhTw as zhTwMessages } from "../../../i18n/messages/zh-tw";
import { ja as jaMessages } from "../../../i18n/messages/ja";
import { ko as koMessages } from "../../../i18n/messages/ko";
import { es as esMessages } from "../../../i18n/messages/es";
import { ptBr as ptBrMessages } from "../../../i18n/messages/pt-br";
import { ru as ruMessages } from "../../../i18n/messages/ru";
import { createIntl } from "react-intl";

const en = enMessages as Record<string, string>;
const zh = zhCnMessages as Record<string, string>;
const allLocales: ReadonlyArray<[string, Record<string, string>]> = [
  ["en", en],
  ["zh-cn", zh],
  ["zh-tw", zhTwMessages as Record<string, string>],
  ["ja", jaMessages as Record<string, string>],
  ["ko", koMessages as Record<string, string>],
  ["es", esMessages as Record<string, string>],
  ["pt-br", ptBrMessages as Record<string, string>],
  ["ru", ruMessages as Record<string, string>],
];

const CHANNEL_ID = "channel-launch";
const ARTIFACT_ID = asArtifactId("pt_release-rules");

const state = vi.hoisted(() => ({
  announcement: undefined as unknown,
  unavailable: undefined as string | undefined,
  kind: null as ArtifactKind | null,
  cards: [] as Array<{ id: string; title: string; kind: ArtifactKind; latestVersion: number; updatedAt: string }>,
  opened: [] as Array<{ id: string; channelId: string }>,
  set: [] as Array<{ channelId: string; artifactId: string | null }>,
}));

vi.mock("../../../store/channelAnnouncementStore", () => ({
  useChannelAnnouncement: () => state.announcement,
  useChannelAnnouncementUnavailable: () => state.unavailable,
  setChannelAnnouncement: async (channelId: string, artifactId: string | null) => {
    state.set.push({ channelId, artifactId });
  },
}));
vi.mock("../../../apps/artifacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../apps/artifacts")>();
  return {
    ...actual,
    useChannelAnnouncementKind: () => state.kind,
    openChannelAnnouncement: (id: string, _from: HTMLElement, channelId: string) => {
      state.opened.push({ id, channelId });
      return true;
    },
    useConversationArtifacts: () => ({ view: { status: "ready", cards: state.cards, nextCursor: null, more: "idle" }, retry: () => {}, showMore: () => {} }),
  };
});

function pinned(overrides: Partial<ChannelAnnouncementForPerson> = {}): ChannelAnnouncementForPerson {
  return {
    artifactId: ARTIFACT_ID,
    title: "Release rules for 1.9",
    version: 4,
    updatedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    updatedBy: { type: "agent", id: "agent-builder", name: "Builder" },
    note: null,
    seen: true,
    excerpt: null,
    ...overrides,
  };
}

function renderField({ canEdit, locale = "en", channelName = "launch", channelType = "channel", onOpened }: { canEdit: boolean; locale?: "en" | "zh-cn"; channelName?: string; channelType?: string; onOpened?: () => void }) {
  return render(
    <TestIntlProvider locale={locale}>
      <ChannelAnnouncementField channelId={CHANNEL_ID} channelName={channelName} channelType={channelType} canEdit={canEdit} onOpened={onOpened} />
    </TestIntlProvider>,
  );
}

beforeEach(() => {
  state.announcement = undefined;
  state.unavailable = undefined;
  state.kind = null;
  state.cards = [];
  state.opened = [];
  state.set = [];
});
afterEach(() => cleanup());

test("the copy says Pinned content, never Announcement, in English and Chinese", () => {
  assert.equal(en["channel.announcement.label"], "Pinned content");
  assert.equal(zh["channel.announcement.label"], "置顶内容");
  assert.equal(en["channel.announcement.details.replace"], "Replace pin");
  assert.equal(en["channel.announcement.details.remove"], "Unpin");
  assert.equal(zh["channel.announcement.details.replace"], "更换置顶");
  assert.equal(zh["channel.announcement.details.remove"], "取消置顶");
  for (const [id, text] of Object.entries(en)) {
    if (id.startsWith("channel.announcement.")) assert.doesNotMatch(text, /announcement/i, id);
  }
  for (const [id, text] of Object.entries(zh)) {
    if (id.startsWith("channel.announcement.")) assert.doesNotMatch(text, /公告/, id);
  }
});

test("pinned: a section headed Pinned content with one row: kind icon, title, Updated by and time; the row opens it", () => {
  state.announcement = pinned();
  state.kind = "html";
  const opened = vi.fn();
  renderField({ canEdit: false, onOpened: opened });

  const section = screen.getByRole("region", { name: en["channel.announcement.label"] });
  const row = within(section).getByTestId("channel-settings-announcement-item");
  assert.equal(row.dataset.kind, "html", "the row draws the Artifact's kind (HTML here)");
  assert.equal(within(row).getByTestId("channel-settings-announcement-link").textContent, "Release rules for 1.9");
  assert.match(within(row).getByTestId("channel-settings-announcement-meta").textContent ?? "", /^Updated by Builder · .+/);
  // A long name gives way, the time doesn't: only the name truncates.
  assert.equal(within(row).getByTestId("channel-settings-announcement-meta-name").textContent, "Builder");
  assert.match(within(row).getByTestId("channel-settings-announcement-meta-name").className, /\btruncate\b/);
  assert.match(within(row).getByTestId("channel-settings-announcement-meta-time").className, /\bshrink-0\b/);

  fireEvent.click(within(row).getByTestId("channel-settings-announcement-link"));
  assert.deepEqual(state.opened, [{ id: ARTIFACT_ID, channelId: CHANNEL_ID }]);
  assert.equal(opened.mock.calls.length, 1, "the host hears it opened (a phone closes the details page)");
});

test("pinned, kind not read yet: the row shows a document icon", () => {
  state.announcement = pinned();
  renderField({ canEdit: false });
  assert.equal(screen.getByTestId("channel-settings-announcement-item").dataset.kind, "markdown");
});

test("a member sees the pinned row without ⋯", () => {
  state.announcement = pinned();
  renderField({ canEdit: false });
  assert.ok(screen.queryByTestId("channel-settings-announcement-actions") === null, "no ⋯ for who can't change it");
});

test("a manager's ⋯ offers Replace pin and Unpin; Unpin confirms, then unpins", async () => {
  state.announcement = pinned();
  renderField({ canEdit: true });

  fireEvent.click(screen.getByTestId("channel-settings-announcement-actions"));
  const items = await screen.findAllByRole("menuitem");
  assert.deepEqual(items.map((item) => item.textContent), ["Replace pin", "Unpin"]);

  fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
  const confirm = await screen.findByTestId("channel-settings-announcement-remove-confirm");
  assert.equal(confirm.textContent, "Unpin");
  fireEvent.click(confirm);
  await waitFor(() => assert.deepEqual(state.set, [{ channelId: CHANNEL_ID, artifactId: null }]));
});

test("a manager's Replace pin opens the picker titled Replace pin", async () => {
  state.announcement = pinned();
  renderField({ canEdit: true });
  fireEvent.click(screen.getByTestId("channel-settings-announcement-actions"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Replace pin" }));
  assert.ok(await screen.findByRole("dialog", { name: "Replace pin" }));
});

test("nothing pinned, a manager: the same heading over Nothing pinned and Pin an Artifact (the picker)", async () => {
  state.announcement = null;
  renderField({ canEdit: true });

  const section = screen.getByRole("region", { name: en["channel.announcement.label"] });
  const empty = within(section).getByTestId("channel-settings-announcement-empty");
  assert.match(empty.textContent ?? "", /Nothing pinned/);
  fireEvent.click(within(empty).getByRole("button", { name: "Pin an Artifact" }));
  assert.ok(await screen.findByRole("dialog", { name: "Pin an Artifact" }));
});

test("nothing pinned, in Chinese: 置顶内容 over 没有置顶内容 and 置顶一个 Artifact", () => {
  state.announcement = null;
  renderField({ canEdit: true, locale: "zh-cn" });
  const section = screen.getByRole("region", { name: "置顶内容" });
  assert.match(section.textContent ?? "", /没有置顶内容/);
  assert.ok(within(section).getByRole("button", { name: "置顶一个 Artifact" }));
});

test("nothing pinned, a member: no section at all", () => {
  state.announcement = null;
  const { container } = renderField({ canEdit: false });
  assert.ok(container.querySelector("[data-testid=channel-settings-announcement]") === null);
});

test("nothing pinned on a joint a sharing server has it off on, a manager: why, and no Pin an Artifact", () => {
  state.announcement = null;
  state.unavailable = "joint_server_off";
  renderField({ canEdit: true });

  const section = screen.getByRole("region", { name: en["channel.announcement.label"] });
  const row = within(section).getByTestId("channel-settings-announcement-unavailable");
  assert.match(row.textContent ?? "", /Nothing pinned/);
  assert.ok((row.textContent ?? "").includes("Another server sharing this channel has turned off pinning, so you can't pin here."), row.textContent ?? "");
  assert.ok(within(section).queryByRole("button") === null, "no Pin an Artifact");
  assert.ok(within(section).queryByTestId("channel-settings-announcement-empty") === null);
  assert.equal(zh["channel.announcement.details.unavailableJoint"], "共享这个频道的另一个服务器关闭了置顶功能，所以这里不能置顶。");
});

test("nothing pinned on such a joint, a member: no section at all", () => {
  state.announcement = null;
  state.unavailable = "joint_server_off";
  const { container } = renderField({ canEdit: false });
  assert.ok(container.querySelector("[data-testid=channel-settings-announcement]") === null);
});

test("DM copy across all 8 locales: every dm* key exists and never renders #{channel} or #@peer", () => {
  const dmKeys = [
    "channel.announcement.picker.dmLead",
    "channel.announcement.picker.dmLabel",
    "channel.announcement.picker.dmGroup",
    "channel.announcement.picker.dmEmpty",
    "channel.announcement.picker.dmFailed",
    "channel.announcement.replace.dmBody",
    "channel.announcement.remove.dmBody",
    "channel.announcement.event.setUntitledDm",
    "channel.announcement.event.replacedUntitledDm",
    "channel.announcement.event.removedUntitledDm",
  ];
  for (const [locale, messages] of allLocales) {
    for (const key of dmKeys) {
      const text = messages[key];
      assert.ok(typeof text === "string" && text.length > 0, `${locale}: missing ${key}`);
      assert.doesNotMatch(text, /#\{|\bchannel\b|频道|頻道|チャンネル|채널|canal|канал/i, `${locale}:${key} = ${text}`);
    }
  }
});

test("DM picker, replace and unpin dialogs use DM phrasing without # prefix; untitled DM event lines say this DM; channelDomain keeps DM peer metadata on channel:updated", async () => {
  // 1. Empty DM picker
  state.announcement = null;
  const { unmount } = renderField({ canEdit: true, channelName: "Tenny", channelType: "dm" });
  fireEvent.click(screen.getByRole("button", { name: "Pin an Artifact" }));
  const picker = await screen.findByRole("dialog", { name: "Pin an Artifact" });
  assert.match(picker.textContent ?? "", /Shown at the top of your DM with Tenny\./);
  assert.match(picker.textContent ?? "", /This DM has no Artifacts yet\./);
  assert.doesNotMatch(picker.textContent ?? "", /#Tenny|in the channel/i);
  unmount();

  // 2. Replace & Unpin confirmation dialogs in a DM
  state.announcement = pinned({ title: "Current notes" });
  state.cards = [{ id: "pt_next", title: "Next notes", kind: "markdown", latestVersion: 2, updatedAt: new Date().toISOString() }];
  renderField({ canEdit: true, channelName: "Tenny", channelType: "dm" });
  fireEvent.click(screen.getByTestId("channel-settings-announcement-actions"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Replace pin" }));
  const replacePicker = await screen.findByRole("dialog", { name: "Replace pin" });
  assert.match(replacePicker.textContent ?? "", /Artifacts in this DM/);
  fireEvent.click(within(replacePicker).getByText("Next notes"));
  fireEvent.click(screen.getByTestId("channel-settings-announcement-picker-confirm"));
  const replaceConfirm = await screen.findByRole("dialog", { name: "Replace pin?" });
  assert.match(replaceConfirm.textContent ?? "", /“Next notes” is pinned in this DM instead\. “Current notes” stays in the DM as an Artifact\./);
  assert.doesNotMatch(replaceConfirm.textContent ?? "", /#Tenny|channel/i);
  fireEvent.click(within(replaceConfirm).getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByTestId("channel-settings-announcement-actions"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Unpin" }));
  const removeConfirm = await screen.findByRole("dialog", { name: "Unpin?" });
  assert.match(removeConfirm.textContent ?? "", /This DM will have nothing pinned\. “Current notes” stays in the DM as an Artifact/);
  assert.doesNotMatch(removeConfirm.textContent ?? "", /#Tenny|channel/i);

  // 3. Untitled event line in DM vs channel
  const intl = createIntl({ locale: "en", messages: en });
  const untitledNotice = { kind: "channel-announcement", change: "set", actor: { type: "user", id: "u1", name: "Ada" }, artifactId: "pt_1", title: null };
  assert.equal(channelAnnouncementNoticeLine(untitledNotice, intl.formatMessage, { isDm: true }), "Ada pinned content in this DM");
  assert.equal(channelAnnouncementNoticeLine(untitledNotice, intl.formatMessage, { isDm: false }), "Ada pinned content in the channel");

  // 4. Bare channel:updated row on a DM preserves peer metadata and peer name while updating announcementArtifactId
  const initial: ChannelDomainState = {
    channels: [],
    dmChannels: [{
      id: "dm-1",
      name: "tenny",
      type: "dm",
      peerType: "agent",
      peerId: "agent-tenny",
      peerName: "tenny",
      peerDisplayName: "Tenny",
      lounge: { channelId: "lounge-1", listed: true },
    } as ChannelDomainState["dmChannels"][number]],
    channelActivity: {},
  };
  const patched = patchChannel(initial, { id: "dm-1", name: "dm:synthetic-internal", type: "dm", announcementArtifactId: "pt_1" } as never, "dm");
  assert.equal(patched.dmChannels[0]?.announcementArtifactId, "pt_1");
  assert.equal(patched.dmChannels[0]?.hasAnnouncement, true);
  assert.equal(patched.dmChannels[0]?.name, "tenny");
  assert.equal(patched.dmChannels[0]?.peerDisplayName, "Tenny");
  assert.equal(patched.dmChannels[0]?.peerType, "agent");
  assert.deepEqual(patched.dmChannels[0]?.lounge, { channelId: "lounge-1", listed: true });
});

test("ChannelAnnouncementStripPlaceholder reserves exact 1-line strip height from frame 0 and paints skeleton bars only after 1s", () => {
  vi.useFakeTimers();
  try {
    render(<ChannelAnnouncementStripPlaceholder />);
    const placeholder = screen.getByTestId("channel-announcement-strip-placeholder");
    assert.equal(placeholder.dataset.shown, "false");
    assert.equal(placeholder.querySelectorAll("[data-slot=skeleton]").length, 0, "blank reserved box during first 1s");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    assert.equal(placeholder.dataset.shown, "true");
    assert.ok(placeholder.querySelectorAll("[data-slot=skeleton]").length >= 3, "paints icon + title + excerpt skeleton bars after 1s");
  } finally {
    vi.useRealTimers();
  }
});
