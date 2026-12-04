import { useCallback } from "react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import { useIntl } from "react-intl";
import { Bold, Code, Ellipsis, Italic, Link, List, ListOrdered, Minimize2, Quote, SquareCode, Strikethrough } from "lucide-react";
import { ComposerIconButton, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Separator } from "@botiverse/raft-ui";
import type { MessageId } from "../../i18n/messages/en";
import Tooltip from "../../components/ui/Tooltip";
import { labelWithShortcut } from "../../components/ui/LabelWithShortcut";
import type { ShortcutCombo } from "../../utils/keyboardShortcuts";
import { preventToolbarButtonPointerDownBlur } from "./composerPointerHandlers";
import { applyComposerMarkdown } from "./composerMarkdown";
import type { ComposerField } from "./composerField";
import type { ComposerMarkdownTool } from "./composerMarkdown";

interface FormatTool {
  id: string;
  label: MessageId;
  icon: ReactNode;
  tool: ComposerMarkdownTool;
}

// Three groups: text, inline, blocks. No shortcut of their own (the tooltips
// show none): ⌘B / ⌘I and the like are the browser's and the desktop app's
// elsewhere, and a wired set is its own change.
const INLINE_GROUPS: readonly (readonly FormatTool[])[] = [
  [
    { id: "bold", label: "message.composer.format.bold", icon: <Bold size={18} />, tool: { kind: "wrap", before: "**", after: "**" } },
    { id: "italic", label: "message.composer.format.italic", icon: <Italic size={18} />, tool: { kind: "wrap", before: "_", after: "_" } },
    { id: "strikethrough", label: "message.composer.format.strikethrough", icon: <Strikethrough size={18} />, tool: { kind: "wrap", before: "~~", after: "~~" } },
  ],
  [
    { id: "code", label: "message.composer.format.code", icon: <Code size={18} />, tool: { kind: "wrap", before: "`", after: "`" } },
    { id: "link", label: "message.composer.format.link", icon: <Link size={18} />, tool: { kind: "wrap", before: "[", after: "](https://)" } },
  ],
];
const BLOCK_TOOLS: readonly FormatTool[] = [
  { id: "numbered-list", label: "message.composer.format.numberedList", icon: <ListOrdered size={18} />, tool: { kind: "line", prefix: "1. " } },
  { id: "bulleted-list", label: "message.composer.format.bulletedList", icon: <List size={18} />, tool: { kind: "line", prefix: "- " } },
  { id: "quote", label: "message.composer.format.quote", icon: <Quote size={18} />, tool: { kind: "line", prefix: "> " } },
  { id: "code-block", label: "message.composer.format.codeBlock", icon: <SquareCode size={18} />, tool: { kind: "wrap", before: "```\n", after: "\n```", ownLines: true } },
];

const TOOL_BY_ID = new Map([...INLINE_GROUPS.flat(), ...BLOCK_TOOLS].map((tool) => [tool.id, tool.tool]));

const ESCAPE: ShortcutCombo = { key: "Escape" };

/**
 * The expanded composer's top row (#triage:#629, cindyz's option A): the
 * Markdown tools at the start, Collapse at the end. In a narrow column the
 * block tools fold into a ⋯ menu. Collapse's tooltip shows Esc, the key
 * that also collapses (useComposerExpand); no Esc text on the row itself.
 */
export function ComposerFormatBar({ fieldRef, onCollapse }: { fieldRef: RefObject<ComposerField | null>; onCollapse: () => void }) {
  const { formatMessage } = useIntl();
  // One handler for every tool (a button or a menu item), by its `data-format-tool`.
  const apply = useCallback((event: MouseEvent<HTMLElement>) => {
    const tool = TOOL_BY_ID.get(event.currentTarget.dataset.formatTool ?? "");
    const input = fieldRef.current;
    // `isConnected`: the ⋯ menu's press blurs the box, and a blurred empty quote gap unmounts.
    if (tool && input?.element.isConnected) applyComposerMarkdown(input, tool);
  }, [fieldRef]);
  // Closed, the menu gives focus back to the box, where the tool wrote.
  const finalFocus = useCallback(() => fieldRef.current?.element ?? null, [fieldRef]);
  const button = ({ id, label, icon }: FormatTool) => (
    <Tooltip key={id} content={formatMessage({ id: label })}>
      <ComposerIconButton
        type="button"
        onPointerDown={preventToolbarButtonPointerDownBlur}
        onClick={apply}
        data-format-tool={id}
        aria-label={formatMessage({ id: label })}
        data-testid={`composer-format-${id}`}
      >
        {icon}
      </ComposerIconButton>
    </Tooltip>
  );
  const separator = <Separator orientation="vertical" className="mx-1 h-4 self-center" />;
  const collapseLabel = formatMessage({ id: "message.composer.collapse" });
  const moreLabel = formatMessage({ id: "message.composer.format.more" });
  return (
    <div className="@container/composer-format -mx-1.5 -mt-1 mb-1 flex min-w-0 items-center gap-1 border-b border-line-seam pb-1.5" data-testid="composer-format-bar">
      <div className="flex min-w-0 flex-1 items-center gap-0.5" role="group" aria-label={formatMessage({ id: "message.composer.format.toolbar" })}>
        {INLINE_GROUPS.map((group, index) => (
          <div key={index} className="flex items-center gap-0.5">
            {index > 0 ? separator : null}
            {group.map(button)}
          </div>
        ))}
        <div className="hidden items-center gap-0.5 @[30rem]/composer-format:flex">
          {separator}
          {BLOCK_TOOLS.map(button)}
        </div>
        <div className="flex items-center @[30rem]/composer-format:hidden">
          {separator}
          <DropdownMenu>
            <Tooltip content={moreLabel}>
              <DropdownMenuTrigger
                render={(
                  <ComposerIconButton type="button" aria-label={moreLabel} data-testid="composer-format-more">
                    <Ellipsis size={18} />
                  </ComposerIconButton>
                )}
              />
            </Tooltip>
            <DropdownMenuContent align="start" aria-label={moreLabel} finalFocus={finalFocus}>
              {BLOCK_TOOLS.map(({ id, label, icon }) => (
                <DropdownMenuItem key={id} onClick={apply} data-format-tool={id}>
                  {icon}
                  <span>{formatMessage({ id: label })}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <Tooltip content={labelWithShortcut(collapseLabel, ESCAPE, formatMessage)}>
        <ComposerIconButton
          type="button"
          onPointerDown={preventToolbarButtonPointerDownBlur}
          onClick={onCollapse}
          aria-label={collapseLabel}
          aria-keyshortcuts="Escape"
          data-testid="composer-collapse"
          className="shrink-0"
        >
          <Minimize2 size={18} />
        </ComposerIconButton>
      </Tooltip>
    </div>
  );
}
