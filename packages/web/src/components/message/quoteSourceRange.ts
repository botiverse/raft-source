// The renderer alone registers source runs. Raw HTML, data attributes and
// content fetched to decorate a chip cannot supply a message's source.
import type { Element, Root, RootContent, Text as HastText } from "hast";
import type { VFile } from "vfile";
import { alignWithSource } from "../../utils/markdownSourceAlignment";

type InlineFormat = { start: number; end: number; innerStart: number; innerEnd: number };
type DocumentSource = { text: string; formats: InlineFormat[] };
type Run = { doc: DocumentSource; start: number; end: number; leaf: Element | HastText };
const runs = new WeakMap<object, Run>();
const mounted = new WeakMap<HTMLElement, Run>();

export function quoteSourceRef(node?: object) {
  const run = node && runs.get(node);
  return run && ((element: HTMLSpanElement | null) => {
    if (!element) return;
    mounted.set(element, run);
    return () => { mounted.delete(element); };
  });
}

// After sanitization, keep a position on each selectable leaf. Do not change
// the children of custom renderers (code highlighting, math, app previews).
export function rehypeQuoteSourceRuns() {
  return (tree: Root, file: VFile) => {
    const doc: DocumentSource = { text: String(file.value), formats: [] };
    function visit(parent: Root | Element) {
      parent.children = parent.children.map((child: RootContent) => {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        const leaf = child.type === "text" || (child.type === "element" && ["a", "code", "mark"].includes(child.tagName));
        if (leaf && start !== undefined && end !== undefined && end > start) {
          const wrapper: Element = { type: "element", tagName: "span", properties: {}, children: [child] };
          runs.set(wrapper, { doc, start, end, leaf: child });
          return wrapper;
        }
        if (child.type === "element" && !["pre", "code", "a", "math"].includes(child.tagName)) {
          const innerStart = child.children[0]?.position?.start.offset;
          const innerEnd = child.children.at(-1)?.position?.end.offset;
          visit(child);
          if (["strong", "em", "del"].includes(child.tagName) && start !== undefined && end !== undefined
            && innerStart !== undefined && innerEnd !== undefined) {
            doc.formats.push({ start, end, innerStart, innerEnd });
          }
        }
        return child;
      }) as typeof parent.children;
    }
    visit(tree);
  };
}

function offsetWithin(host: HTMLElement, node: Node, offset: number, fallback: number) {
  if (!host.contains(node)) return fallback;
  const prefix = host.ownerDocument.createRange();
  prefix.selectNodeContents(host);
  prefix.setEnd(node, offset);
  return prefix.toString().length;
}

/** Resolve from the live rendered message at activation, including element-boundary selections. */
export function selectedSource(range: Range, root: HTMLElement): string | null {
  if (!root.isConnected || !range.intersectsNode(root)) return null;
  const hosts = new Set<HTMLElement>();
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!range.intersectsNode(text) || !text.length
      || range.startContainer === text && range.startOffset === text.length
      || range.endContainer === text && range.endOffset === 0) continue;
    if (text.parentElement?.closest("[data-quote-source-unavailable], [data-quote-reply-preview='true']")) return null;
    let host = text.parentElement;
    while (host && host !== root && !mounted.has(host)) host = host.parentElement;
    if (host && mounted.has(host)) hosts.add(host);
    else if (text.data.trim()) return null;
  }

  let first: Run | undefined;
  let start = 0;
  let end = 0;
  for (const host of hosts) {
    const run = mounted.get(host)!;
    if (first && first.doc !== run.doc) return null;
    const visible = host.textContent ?? "";
    const from = offsetWithin(host, range.startContainer, range.startOffset, 0);
    const to = offsetWithin(host, range.endContainer, range.endOffset, visible.length);
    if (to <= from) continue;
    let sourceStart = run.start;
    let sourceEnd = run.end;
    if (from > 0 || to < visible.length) {
      // Only a whole chip stands for its entire token. On a partial chip,
      // use the actual label when it exists in the source. A generated
      // title with no matching source can still be quoted as plain text.
      const raw = run.doc.text.slice(run.start, run.end);
      if (run.leaf.type === "text" && visible === run.leaf.value && raw !== visible) {
        const { offsets } = alignWithSource(visible, raw, run.start);
        sourceStart = offsets[from]!;
        sourceEnd = offsets[to]!;
      } else {
        const label = raw.startsWith(`[${visible}](`) ? 1 : raw.indexOf(visible);
        const authorLabel = run.leaf.type === "element" && run.leaf.children.length === 1
          && run.leaf.children[0]?.type === "text" && run.leaf.children[0].value === visible;
        if (label < 0 || raw !== visible && !authorLabel) return null;
        sourceStart += label + from;
        sourceEnd = run.start + label + to;
      }
    }
    if (!first) {
      first = run;
      start = sourceStart;
    } else if (sourceStart < end || /[^\s*_~`>#-]/u.test(run.doc.text.slice(end, run.start))) {
      // Never bridge an omitted definition, separate preview, or unrendered content.
      return null;
    }
    end = sourceEnd;
  }
  if (!first) return null;
  // Include delimiters of fully selected formatting, from innermost out.
  for (const format of first.doc.formats) {
    if (start > format.innerStart || end < format.innerEnd) continue;
    if (start === format.innerStart) start = format.start;
    if (end === format.innerEnd) end = format.end;
  }
  return first.doc.text.slice(start, end);
}
