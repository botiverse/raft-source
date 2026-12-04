import { useCallback, useState } from "react";
import { Composer, ComposerInput } from "@botiverse/raft-ui";
import { ComposerLiveMarkdownInput } from "../src/features/composer/ComposerLiveMarkdownInput";
import type { ComposerField } from "../src/features/composer/composerField";
import * as liveMarkdownModule from "../src/features/composer/liveMarkdownEditor";

// The expanded composer's live Markdown editor (#triage:#671) beside the
// textarea it replaces, for packages/visual-testing/tests/composerLiveMarkdown.spec.ts:
// the same keys and input-method compositions typed into each must make the
// same text (Tenny's condition 5), and the editor draws a sample as messages do.

export const LIVE_MARKDOWN_CASE_ID = "components.composer.live-markdown";

const SAMPLE = [
  "# Release notes",
  "Ship **today**, not _tomorrow_. Run `pnpm test` first.",
  "中文**“重点”**中文 and a [link](https://example.com/a_(b)).",
  "> Quoted line",
  "- one",
  "- two",
  "1. first",
  "1. second",
  "@alice can you check?",
].join("\n");

const noop = () => undefined;
const MENTIONS = [{ type: "user" as const, id: "user-alice", name: "alice" }];

declare global {
  interface Window {
    /** The editor's text, read by the spec. */
    __liveMarkdownValue?: () => string;
  }
}

export function LiveMarkdownEditorCase() {
  const sample = new URLSearchParams(window.location.search).get("sample") === "1";
  const [value] = useState(sample ? SAMPLE : "");
  const bindField = useCallback((field: ComposerField | null) => {
    window.__liveMarkdownValue = field ? () => field.getValue() : undefined;
  }, []);
  const neverTakesPaste = useCallback(() => false, []);
  return (
    <main className="min-h-screen bg-layer-canvas p-4 font-sans text-foreground">
      <div data-visual-case={LIVE_MARKDOWN_CASE_ID} className="flex w-full flex-col gap-4">
        {sample ? null : (
          <Composer>
            <ComposerInput data-testid="live-markdown-textarea" placeholder="Textarea" rows={3} />
          </Composer>
        )}
        <Composer className="min-h-40" data-testid="live-markdown-frame">
          <ComposerLiveMarkdownInput
            module={liveMarkdownModule}
            value={value}
            placeholder="Live Markdown"
            mentions={MENTIONS}
            provisionalRange={null}
            onField={bindField}
            onChange={noop}
            onKeyDown={noop}
            onPaste={neverTakesPaste}
            onCompositionStart={noop}
            onCompositionEnd={noop}
          />
        </Composer>
      </div>
    </main>
  );
}
