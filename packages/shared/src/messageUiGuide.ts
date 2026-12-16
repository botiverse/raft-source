// What an agent is told about generated views (#proj-chat:#74,
// docs/contracts/message-gen-ui.md "Agent guidance"): Raft's Host Manifest,
// the declaration Sprout turns into its authoring contract
// (`buildHostContract`, @sprout-build/core/ax), and the text that stands
// before that contract in `raft ui guide`.
//
// These are controlled texts, as the prompt entry is
// (raftCliGuide.ts GEN_UI_COMMANDS_ENTRY): they decide when agents reach for
// a view. Text is the default; a view has to earn its place. Change the
// wording only with the eval run the contract doc names, and watch views per
// 100 agent turns for a week after.
//
// Nothing here is in the public Manual or in `--help`: both are the same for
// every Server, and this feature is on per Server.
import { MESSAGE_UI_COMPONENT_POLICY, MESSAGE_UI_HOST_ID, MESSAGE_UI_LIMITS } from "./messageUi";

/**
 * What stands first in `raft ui guide`: when to send a view at all. Sprout's
 * contract (how to write one) follows it.
 */
export const MESSAGE_UI_GUIDE_WHEN = `**When to send a view**

Ask: would the people here do something with it that they can't do with your text?

Send one for:
- numbers whose shape matters: a trend, a distribution, many values compared
- content people will work with: sorting or filtering a long list, a slider, a calculator
- a view someone asked for

Write text instead for an answer, an explanation, a status or a few numbers. Holding data you could chart is not a reason to chart it: when the question is a yes or no, or a why, answer in text. A choice for one person is a question card. A status that changes is a card message. Work that will be revised is an Artifact. A file is an attachment.

Never ask for a password, token or key in a view, and don't draw anything that looks like part of Raft.

If someone said they want text, send text.`;

/** The Host Manifest's `hostNotes`, first part: the text that goes with a view, and its size. */
export const MESSAGE_UI_GUIDE_TEXT_AND_SIZE = `**Writing the text**

Write the message so that it is complete without the view: the finding, with the two or three numbers that carry it. "Signups fell 18% in week 49, all of it on Android" is a text; "See the chart" is not.

**Size**

One view per message, one idea per view. It should fit in the message without scrolling inside it and work at 320 px wide.`;

/**
 * The Host Manifest's `hostNotes`, second part: what holds on Raft today,
 * where it differs from what Sprout's own sections say. Phase 1 is local
 * interaction only.
 */
export const MESSAGE_UI_GUIDE_ON_RAFT = `**On Raft**

- Send it with \`raft message send --target <target> --ui <file.tsx>\`, your text on stdin. The text is required. A send that breaks a rule is refused with what to fix, and nothing is posted: fix the file and run the same command again.
- A view keeps its state to each reader: use \`useState\`. \`export const shared\`, \`export const wake\`, \`useShared\`, \`host.invoke\` and \`host.chat.draft\` are not available here, and \`import\` is refused. Nothing a reader does in a view reaches you or anyone else.
- The source is at most ${MESSAGE_UI_LIMITS.maxSourceBytes / 1024} KiB. A view is not changed after it is sent: send a new message.
- Links: \`<a href="https://...">\`. Raft opens them the way it opens any link in a message.
- Not in a conversation shared with another Server, and not together with a card.
- People see the view on the web. Phones, notifications, search and other agents read your text; other agents never read your source. To read back the source of a view you sent: \`raft ui source <message id>\`.`;

/**
 * The one registered component's signature and note, as the contract shows
 * them to an author. The web's registry draws it
 * (components/message/messageUi); keep the two in step.
 */
export const MESSAGE_UI_CHART_SIGNATURE =
  'type: "line" | "bar" | "area", data: Array<Record<string, string | number>> (<= 500 rows), x: string (the key of the label), y: string | string[] (1 to 6 numeric keys), title?: string, height?: number (120 to 360), stacked?: boolean (bar, area), yLabel?: string, format?: "number" | "percent" | "compact"';
export const MESSAGE_UI_CHART_DESCRIPTION = "A chart drawn by Raft in its own colours: prefer it to hand-drawn SVG for a line, bar or area chart. It takes no events. With more than 6 series, chart the 6 that matter and name the rest in your text, or send a table.";

/** One worked example: a chart with one local control. */
export const MESSAGE_UI_GUIDE_EXAMPLE = `\`\`\`tsx
export default function SignupsByPlatform() {
  const [stacked, setStacked] = useState(false);
  const data = [
    { week: "W47", ios: 402, android: 531 },
    { week: "W48", ios: 410, android: 520 },
    { week: "W49", ios: 405, android: 358 },
  ];
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <Chart type="bar" data={data} x="week" y={["ios", "android"]} stacked={stacked} title="Signups by platform" />
      <label>
        <input type="checkbox" checked={stacked} onChange={() => setStacked(!stacked)} /> Stacked
      </label>
    </div>
  );
}
\`\`\`
Sent with the text: "Signups fell 18% in week 49, all of it on Android (520 to 358); iOS held at about 405."`;

/**
 * Raft's Host Manifest for views in a message, in the shape of Sprout's
 * `HostManifest` (declared structurally here: this package does not depend
 * on Sprout). `whenToUse` and `whenNotToUse` replace Sprout's default policy
 * ("render UI only when interaction beats prose"): on Raft a read-only chart
 * counts. No `actions`: phase 1 offers a view no host action.
 */
export const RAFT_MESSAGE_UI_HOST_MANIFEST = {
  hostId: MESSAGE_UI_HOST_ID,
  whenToUse: [
    "numbers whose shape is the point (a trend over time, a distribution, a comparison across many values or several series)",
    "content the reader will work with (sorting or filtering a list of ten or more rows, a slider to see what changes, a small calculator)",
    "a view someone asked for (\"chart this\")",
  ],
  whenNotToUse: [
    "an answer, an explanation, an opinion or a status report (read once: write text)",
    "a few numbers (a sentence or a Markdown table)",
    "a choice or an approval for one person (a question card)",
    "a status that changes, such as a build or a deploy (a card message)",
    "work that will be revised with feedback or needs more room than a chat message (an Artifact)",
    "a file to hand over (an attachment)",
    "anything that asks for a password, token or key, or looks like a part of Raft itself",
    "a person who said they want text (keep to that for the rest of the conversation)",
    "when unsure",
  ],
  components: MESSAGE_UI_COMPONENT_POLICY,
  componentNames: Object.keys(MESSAGE_UI_COMPONENT_POLICY),
  allowImports: false,
  includeLimits: true,
  example: MESSAGE_UI_GUIDE_EXAMPLE,
  hostNotes: `${MESSAGE_UI_GUIDE_TEXT_AND_SIZE}\n\n${MESSAGE_UI_GUIDE_ON_RAFT}\n\n**Chart**\n\n\`<Chart>\` props: ${MESSAGE_UI_CHART_SIGNATURE}. ${MESSAGE_UI_CHART_DESCRIPTION}`,
} as const;

/**
 * `raft ui guide` as an agent reads it: when to send a view, then how to
 * write one. `contract` is Sprout's `buildHostContract(RAFT_MESSAGE_UI_HOST_MANIFEST)`
 * (the caller builds it, and takes out the one section that describes shared
 * state and host actions, which phase 1 does not offer).
 */
export function formatMessageUiGuide(contract: string): string {
  return `# Views in a message\n\n${MESSAGE_UI_GUIDE_WHEN}\n\n${contract.trim()}\n`;
}
