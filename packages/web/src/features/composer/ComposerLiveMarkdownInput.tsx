import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { MessageMention } from "../../store/messageStore";
import type { CSSProperties } from "react";
import type { ComposerField } from "./composerField";
import type { DictationRange } from "./voiceDictationTextHelpers";
import type { LiveMarkdownEditor } from "./liveMarkdownEditor";
import type { LiveMarkdownModule } from "./useComposerLiveMarkdown";

export interface ComposerLiveMarkdownInputProps {
  module: LiveMarkdownModule;
  /** The text when the editor opens; after that the composer writes it through the field. */
  value: string;
  id?: string;
  placeholder: string;
  maxLength?: number;
  style?: CSSProperties;
  /** The mentions picked for this message, drawn as one unit each. */
  mentions: readonly MessageMention[];
  /** Dictation's words not yet final, underlined as the textarea's overlay does. */
  provisionalRange: DictationRange | null;
  /** The field the composer reads and writes through, or null once the editor goes. */
  onField: (field: ComposerField | null) => void;
  onChange: (value: string, caret: number) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  onPaste: (event: ClipboardEvent) => boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
}

/**
 * The expanded composer's field as the live Markdown editor, in the place and
 * box of raft-ui's composer input. The composer drives it through its
 * `ComposerField`, exactly as it drives the textarea.
 */
export function ComposerLiveMarkdownInput({
  module,
  value,
  id,
  placeholder,
  maxLength,
  style,
  mentions,
  provisionalRange,
  onField,
  onChange,
  onKeyDown,
  onPaste,
  onCompositionStart,
  onCompositionEnd,
}: ComposerLiveMarkdownInputProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<LiveMarkdownEditor | null>(null);
  // The editor is made once; it calls the composer's latest handlers.
  const handlers = useRef({ onChange, onKeyDown, onPaste, onCompositionStart, onCompositionEnd });
  useLayoutEffect(() => {
    handlers.current = { onChange, onKeyDown, onPaste, onCompositionStart, onCompositionEnd };
  });
  const opening = useRef({ value, placeholder, maxLength, id });

  useLayoutEffect(() => {
    const parent = parentRef.current;
    if (!parent) return;
    const { value: text, placeholder: hint, maxLength: max, id: fieldId } = opening.current;
    const editor = module.createLiveMarkdownEditor({
      parent,
      value: text,
      selection: { start: text.length, end: text.length },
      placeholder: hint,
      maxLength: max ?? -1,
      contentAttributes: { "data-testid": "composer-live-markdown", "aria-label": hint, ...(fieldId ? { id: fieldId } : {}) },
      className: "min-h-0 flex-1",
      onChange: (next, caret) => handlers.current.onChange(next, caret),
      onKeyDown: (event) => handlers.current.onKeyDown(event),
      onPaste: (event) => handlers.current.onPaste(event),
      onCompositionStart: () => handlers.current.onCompositionStart(),
      onCompositionEnd: () => handlers.current.onCompositionEnd(),
    });
    editorRef.current = editor;
    // The composer hands it the caret and focus of the field it replaces.
    onField(editor.field);
    return () => {
      onField(null);
      editorRef.current = null;
      editor.destroy();
    };
  }, [module, onField]);

  const mentionNames = useMemo(() => mentions.map((mention) => mention.name), [mentions]);
  useEffect(() => { editorRef.current?.setMentionNames(mentionNames); }, [mentionNames]);
  useEffect(() => { editorRef.current?.setProvisionalRange(provisionalRange); }, [provisionalRange]);
  useEffect(() => { editorRef.current?.setPlaceholder(placeholder); }, [placeholder]);

  // raft-ui's composer input (recipe `input`: type, padding, min height), filling the expanded frame.
  return (
    <div
      ref={parentRef}
      data-slot="composer-input"
      className="flex min-h-6 w-full min-w-0 flex-1 cursor-text flex-col px-0.5 font-sans text-body font-normal text-foreground [&_.cm-editor]:min-h-0 [&_.cm-editor]:flex-1"
      style={style}
    />
  );
}
