import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { loadLocaleMessagesComplete, mergedMessages } from "../src/i18n/messages";
import { MembersStrip } from "../src/components/channel/MembersStrip";
import type { ChannelExternalMember } from "../src/hooks/useChannelMembers";

// The members strip of a bridged channel names its external members by their chat app
// (#botiverse-raft-IM-bridge:#74, Lagoon's mobile parity check): a Slack channel's summary is unchanged,
// a Feishu channel's says Feishu, and members of more than one chat app are "external". React only.

export const MEMBERS_STRIP_EXTERNAL_CASE_IDS = [
  "components.channel.members-strip.external",
  "components.channel.members-strip.external.zh",
] as const;
type CaseId = (typeof MEMBERS_STRIP_EXTERNAL_CASE_IDS)[number];

const member = (id: string, provider: ChannelExternalMember["provider"], displayName: string): ChannelExternalMember => ({
  id, provider, displayName, handles: [], actorKind: "human", avatarUrl: null, workspaceName: null,
});
const STRIPS: Array<{ key: string; members: ChannelExternalMember[] }> = [
  { key: "slack", members: [member("s1", "slack", "Taylor"), member("s2", "slack", "Morgan")] },
  { key: "feishu", members: [member("f1", "feishu", "李雷"), member("f2", "feishu", "韩梅梅"), member("f3", "feishu", "Wang Fang")] },
  { key: "mixed", members: [member("m1", "slack", "Taylor"), member("m2", "feishu", "李雷")] },
];
const noop = () => {};
const NONE: never[] = [];

/** The zh-cn catalog, loaded before the strips draw (the host follows the browser's language, not the case's). */
function Chinese({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    void loadLocaleMessagesComplete("zh-cn").then(() => { if (live) setReady(true); });
    return () => { live = false; };
  }, []);
  if (!ready) return null;
  return <IntlProvider locale="zh-cn" defaultLocale="en" messages={mergedMessages("zh-cn")}>{children}</IntlProvider>;
}

export function MembersStripExternalCase({ caseId }: { caseId: CaseId }) {
  const strips = (
    <div className="stack-y-3">
      {STRIPS.map((strip) => (
        <div key={strip.key} data-strip={strip.key}>
          <MembersStrip channelAgents={NONE} channelHumans={NONE} channelExternalMembers={strip.members} loading={false} onOpen={noop} />
        </div>
      ))}
    </div>
  );
  return (
    <div data-visual-case={caseId} className="bg-layer-canvas p-4">
      <div data-shot="scene" className="w-[720px]">
        {caseId.endsWith(".zh") ? <Chinese>{strips}</Chinese> : strips}
      </div>
    </div>
  );
}
