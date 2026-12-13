import assert from "node:assert/strict";
import { composerActiveFormats, composerFormatToggleEdit } from "../composerFormatToggle";
import type { ComposerInlineToolId } from "../composerMarkdown";

// Kirby: the inline format tools toggle, in the textarea and the live editor alike (one function for both).
// `[` and `]` in a case mark the selection (one `|` for a caret); the result is written the same way.

function parse(marked: string) {
  const caret = marked.indexOf("|");
  if (caret >= 0) return { value: marked.slice(0, caret) + marked.slice(caret + 1), start: caret, end: caret };
  const start = marked.indexOf("{");
  const end = marked.indexOf("}") - 1;
  return { value: marked.replace("{", "").replace("}", ""), start, end };
}

function show(value: string, start: number, end: number) {
  return start === end ? `${value.slice(0, start)}|${value.slice(start)}` : `${value.slice(0, start)}{${value.slice(start, end)}}${value.slice(end)}`;
}

function toggle(marked: string, tool: ComposerInlineToolId) {
  const { value, start, end } = parse(marked);
  const edit = composerFormatToggleEdit(value, start, end, tool);
  if (!edit) return marked;
  const next = value.slice(0, edit.start) + edit.text + value.slice(edit.end);
  return show(next, edit.selectionStart, edit.selectionEnd);
}

function active(marked: string) {
  const { value, start, end } = parse(marked);
  return [...composerActiveFormats(value, start, end)].sort();
}

test("on: the selection wrapped, staying on its text; a caret gets the empty pair", () => {
  assert.equal(toggle("a {word} b", "bold"), "a **{word}** b");
  assert.equal(toggle("a {word} b", "italic"), "a _{word}_ b");
  assert.equal(toggle("a {word} b", "strikethrough"), "a ~~{word}~~ b");
  assert.equal(toggle("a {word} b", "code"), "a `{word}` b");
  assert.equal(toggle("a {word} b", "link"), "a [{word}](https://) b");
  assert.equal(toggle("a | b", "bold"), "a **|** b");
  assert.equal(toggle("a | b", "italic"), "a _|_ b");
});

test("off: the marks selected with the text, or only the text inside them", () => {
  for (const [marked, tool] of [["**word**", "bold"], ["_word_", "italic"], ["~~word~~", "strikethrough"], ["`word`", "code"], ["[word](https://x.y)", "link"]] as const) {
    assert.equal(toggle(`a {${marked}} b`, tool), "a {word} b", `${tool}: marks selected`);
    const inner = marked.indexOf("word");
    assert.equal(toggle(`a ${marked.slice(0, inner)}{word}${marked.slice(inner + 4)} b`, tool), "a {word} b", `${tool}: inner text selected`);
  }
  assert.equal(toggle("a {**word** }b", "bold"), "a {word} b", "spaces at the selection's ends do not count");
});

test("off and on again is the text it started as", () => {
  for (const tool of ["bold", "italic", "strikethrough", "code", "link"] as const) {
    const once = toggle("say {hello} now", tool);
    assert.equal(toggle(once, tool), "say {hello} now", tool);
  }
});

test("off on part of a span: the rest keeps the format, with no space inside its marks", () => {
  assert.equal(toggle("**hello {world}**", "bold"), "**hello** {world}");
  assert.equal(toggle("**{hello} world**", "bold"), "{hello} **world**");
  assert.equal(toggle("**a {b} c**", "bold"), "**a** {b} **c**");
  assert.equal(toggle("_a {b} c_", "italic"), "_a_ {b} _c_");
  assert.equal(toggle("_a **{b}** c_", "italic"), "_a_ **{b}** _c_", "never cut through another span");
  assert.equal(toggle("[some {words} here](https://x.y)", "link"), "some {words} here", "a link comes off whole");
});

test("partly formatted: the whole selection gets the format, the inner marks merged away", () => {
  assert.equal(toggle("{a **b** c}", "bold"), "**{a b c}**");
  assert.equal(toggle("**hel{lo** wor}ld", "bold"), "**{hello wor}**ld");
  assert.equal(toggle("{a `b` c}", "code"), "`{a b c}`");
  assert.equal(toggle("{see [docs](https://d.e) now}", "link"), "[{see docs now}](https://d.e)", "the merged link keeps the address");
  assert.equal(toggle("{_a b_ c}", "bold"), "**{_a b_ c}**", "another format nests whole, never crossed");
  assert.equal(toggle("_a {b_ c}", "bold"), "**{_a b_ c}**");
});

test("a caret between an empty pair: the pair goes", () => {
  assert.equal(toggle("a **|** b", "bold"), "a | b");
  assert.equal(toggle("a _|_ b", "italic"), "a | b");
  assert.equal(toggle("a *|* b", "italic"), "a | b");
  assert.equal(toggle("a ~~|~~ b", "strikethrough"), "a | b");
  assert.equal(toggle("a `|` b", "code"), "a | b");
  assert.equal(toggle("a [|](https://) b", "link"), "a | b");
  assert.equal(toggle("a **|** b", "italic"), "a **_|_** b", "bold's pair is not italic's");
});

test("a caret inside a span takes the whole span's format off; outside, the pair goes in", () => {
  assert.equal(toggle("a **wo|rd** b", "bold"), "a wo|rd b");
  assert.equal(toggle("a _wo|rd_ b", "italic"), "a wo|rd b");
  assert.equal(toggle("a [wo|rd](https://x.y) b", "link"), "a wo|rd b");
  assert.equal(toggle("a **w|ord** b", "bold"), "a w|ord b", "near the start of its text too");
});

test("a caret at the end of a span's text steps out past its closing mark; just outside, back in; the text as it is", () => {
  assert.equal(toggle("hi **word|**", "bold"), "hi **word**|");
  assert.deepEqual(active("hi **word|**"), ["bold"]);
  assert.deepEqual(active("hi **word**|"), [], "outside, not pressed");
  assert.equal(toggle("hi **word**|", "bold"), "hi **word|**", "never `**word****`");
  assert.equal(toggle("|**word** hi", "bold"), "**|word** hi");
  assert.equal(toggle("**|word** hi", "bold"), "|**word** hi", "at the start of its text: out again, never stripped");
  assert.deepEqual(active("**|word** hi"), ["bold"]);
  assert.equal(toggle("[link|](https://x.y) z", "link"), "[link](https://x.y)| z");
});

test("italic: `**bold**` is not italic, `*italic*` is; `*` where a letter touches the mark", () => {
  assert.deepEqual(active("**{bold}**"), ["bold"]);
  assert.deepEqual(active("*{it}*"), ["italic"]);
  assert.deepEqual(active("***{both}***"), ["bold", "italic"]);
  assert.equal(toggle("***{both}***", "italic"), "**{both}**");
  assert.equal(toggle("***{both}***", "bold"), "*{both}*");
  assert.equal(toggle("*{it}*", "italic"), "{it}");
  assert.equal(toggle("foo{bar}", "italic"), "foo*{bar}*", "foo_bar_ would not be italic");
  assert.equal(toggle("a |word", "italic"), "a *|*word");
});

test("inline code: its text is not other formats, and the other tools format it whole", () => {
  assert.deepEqual(active("`a **{b}** c`"), ["code"]);
  assert.equal(toggle("`a **{b}** c`", "bold"), "**{`a **b** c`}**");
  assert.equal(toggle("x `co|de` y", "bold"), "x **`co|de`** y");
  assert.equal(toggle("x **`co|de`** y", "bold"), "x `co|de` y");
});

test("CJK text: on, off and partial as for any other", () => {
  assert.equal(toggle("这是{重要}的", "bold"), "这是**{重要}**的");
  assert.equal(toggle("这是**{重要}**的", "bold"), "这是{重要}的");
  assert.deepEqual(active("这是**重|要**的"), ["bold"]);
  assert.equal(toggle("这是{重要}的", "italic"), "这是*{重要}*的", "`_` between CJK letters would not be italic");
  assert.equal(toggle("{日本語の**テキスト**}", "bold"), "**{日本語のテキスト}**");
});

test("across lines: each line on its own, less its list or quote marker; off only when every line has it", () => {
  assert.equal(toggle("{one\ntwo}", "bold"), "**{one**\n**two}**");
  assert.equal(toggle("{- one\n- two}", "bold"), "- **{one**\n- **two}**");
  assert.equal(toggle("{> one\n> two}", "italic"), "> _{one_\n> _two}_");
  assert.equal(toggle("{**one**\n**two**}", "bold"), "{one\ntwo}");
  assert.equal(toggle("{**one**\n\ntwo}", "bold"), "{**one**\n\n**two}**", "a line without it: on for the rest");
  assert.equal(toggle("{a\n```\ncode\n```\nb}", "bold"), "**{a**\n```\ncode\n```\n**b}**", "a code block's lines are left alone");
});

test("pressed: the caret or selection in the format, or between its empty pair", () => {
  assert.deepEqual(active("a **b|c** d"), ["bold"]);
  assert.deepEqual(active("a **|** d"), ["bold"]);
  assert.deepEqual(active("a {b} c"), []);
  assert.deepEqual(active("{a **b** c}"), [], "part of it is not pressed");
  assert.deepEqual(active("[_li|nk_](https://x.y)"), ["italic", "link"]);
  assert.deepEqual(active("~~**{x}**~~"), ["bold", "strikethrough"]);
});

test("a span of the format touching the selection joins it: never `****` between them", () => {
  assert.equal(toggle("{foo}**bar**", "bold"), "**{foobar}**");
  assert.equal(toggle("**foo**{bar}", "bold"), "**{foobar}**");
  assert.equal(toggle("{中文}**粗体**", "bold"), "**{中文粗体}**");
  assert.equal(toggle("{a}*b*", "italic"), "_{ab}_");
  assert.equal(toggle("{a}_b_", "italic"), "*{a}*_b_", "`_a__b_` would not read: `*` does");
  assert.equal(toggle("~~a~~{b}~~c~~", "strikethrough"), "~~{abc}~~");
});

test("task items: the box is not the item's text", () => {
  assert.equal(toggle("{- [ ] task}", "bold"), "- [ ] **{task}**");
  assert.equal(toggle("{- [x] done\n- [X] also}", "strikethrough"), "- [x] ~~{done~~\n- [X] ~~also}~~");
  assert.equal(toggle("{1. [ ] first}", "italic"), "1. [ ] _{first}_");
});

test("tables: formats inside a cell count; a selection across cells or rows is not formatted", () => {
  const table = "| a | b |\n| - | - |\n";
  const row = (cells: string) => `${table}${cells}`;
  const at = (text: string, part: string, tool: ComposerInlineToolId, length = part.length) => {
    const start = text.lastIndexOf(part);
    const edit = composerFormatToggleEdit(text, start, start + length, tool);
    return edit ? text.slice(0, edit.start) + edit.text + text.slice(edit.end) : text;
  };
  assert.equal(at(row("| **x** | y |"), "x", "bold"), row("| x | y |"));
  const caret = row("| **xy** | z |").indexOf("xy") + 1;
  assert.deepEqual([...composerActiveFormats(row("| **xy** | z |"), caret, caret)], ["bold"]);
  assert.equal(at(row("| x | y |"), "x", "italic"), row("| _x_ | y |"));
  assert.equal(at(row("| x | y |"), "x | y", "bold"), row("| x | y |"), "across a cell's edge: nothing");
  assert.equal(at(row("| x | y |"), table, "bold", table.length + 9), row("| x | y |"), "across rows: nothing");
});

test("fenced code in a quote and math are not text to format", () => {
  assert.equal(toggle("{> ```\n> code\n> ```}", "bold"), "{> ```\n> code\n> ```}");
  assert.equal(toggle("{a\n> ```\n> code\n> ```}", "bold"), "**{a}**\n> ```\n> code\n> ```");
  assert.equal(toggle("x $a{+}b$ y", "bold"), "x **{$a+b$}** y", "inline math is one unit");
  assert.equal(toggle("x $a|+b$ y", "italic"), "x _$a|+b$_ y");
});

test("marks that would not read as the format: the whole word, else nothing", () => {
  assert.equal(toggle("foo{(bar)}baz", "italic"), "_{foo(bar)baz}_");
  assert.equal(toggle("foo{(bar)}baz", "bold"), "**{foo(bar)baz}**");
  assert.equal(toggle("a {word} b", "bold"), "a **{word}** b", "what reads is left as it is");
});

// Each one press: off; a second press: on again, never marks piling up.
test("off part of a span where the rest would not read as the format: off the whole span", () => {
  const cases: Array<[string, ComposerInlineToolId, string, string]> = [
    ["**foo-{bar}-baz**", "bold", "foo-{bar}-baz", "foo-**{bar}**-baz"],
    ["**a/{b}/c**", "bold", "a/{b}/c", "a/**{b}**/c"],
    ["_a/{b}/c_", "italic", "a/{b}/c", "a/_{b}_/c"],
    ["~~a/{b}/c~~", "strikethrough", "a/{b}/c", "a/~~{b}~~/c"],
    ["**({a})**", "bold", "({a})", "(**{a}**)"],
    ["**x({a})y**", "bold", "x({a})y", "x(**{a}**)y"],
    ["**a\\*{b}**", "bold", "a\\*{b}", "a\\***{b}**"],
  ];
  for (const [from, tool, off, on] of cases) {
    assert.equal(toggle(from, tool), off, from);
    assert.deepEqual(active(off), [], `${from}: not pressed after`);
    assert.equal(toggle(off, tool), on, `${from}: pressed again`);
    assert.deepEqual(active(on), [tool], `${from}: on again`);
  }
});

test("italic at the end of bold text: the `*` pair it wrote goes again on the next press", () => {
  assert.equal(toggle("**ab|**", "italic"), "**ab*|***");
  assert.equal(toggle("**ab*|***", "italic"), "**ab|**");
});

test("only spaces between two spans of the format: they join", () => {
  assert.equal(toggle("**a**{ }**b**", "bold"), "**{a b}**");
});

test("the whole of `***x***` selected: each format comes off by itself", () => {
  assert.equal(toggle("{***x***}", "bold"), "*{x}*");
  assert.equal(toggle("{***x***}", "italic"), "{**x**}");
});

