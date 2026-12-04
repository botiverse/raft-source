import assert from "node:assert/strict";
import test from "node:test";

import { CJK_EMPHASIS_CASES } from "@botiverse/raft-shared/src/markdownCjkEmphasisCases";
import { renderMarkdownToHtml } from "../src/markdown";

const CINDYZ_REPORT_DOC = `**结论：**改价后，终身版用满时只相当于 1–2 个月的 Pro；档位 4 的终身价还不到新 Pro 一个月的钱。这是按 AppSumo 的标价算的，没扣 AppSumo 的分成。

- **和 Pro 的两点不同：**AppSumo 的人和 Agent 各有上限，互不占用（Pro 现在是合在一起算席位）；外部频道和每月上传有上限，Pro 都不限。
- **改价以后：**同样的用量，每档对应的 Pro 月费涨了三成多，终身版显得更划算。如果还保留 Agent 上限，Pro 用户的 Agent 不限，终身版用户反而受限，会有意见。所以第 6 条默认取消 Agent 上限，只按人数分档。Agent 跑在用户自己的计算机上，取消上限对我们几乎没有成本。
- **用量：**通过 AppSumo 开通的 server 很少（11-16 不到 10 个）。
- **已定（cindyz，11-23）：**AppSumo 上的售价和档位不改。已经卖出去的终身版也不动，只看第 6 条（Agent 上限）。`;

function docBody(markdown: string): string {
  const page = renderMarkdownToHtml(markdown, "CJK Emphasis");
  const match = /<div class="doc">([\s\S]*?)<\/div><\/div><\/div>\s*<script>/.exec(page);
  assert.ok(match, "rendered .doc container");
  return match[1]!;
}

test("Artifact Markdown bolds every shared CJK emphasis case identically to chat", () => {
  for (const [source, strong] of CJK_EMPHASIS_CASES) {
    const html = docBody(source);
    assert.ok(html.includes(`<strong>${strong}</strong>`), `${source} -> ${html}`);
    assert.ok(!html.includes("**"), `no literal ** left in ${html}`);
  }
});

test("renders the exact multi-bullet Chinese report from #proj-workspace:#393 without raw asterisks", () => {
  const html = docBody(CINDYZ_REPORT_DOC);
  assert.ok(!html.includes("**"), `unexpected raw ** in ${html}`);
  for (const label of ["结论：", "和 Pro 的两点不同：", "改价以后：", "用量：", "已定（cindyz，11-23）："]) {
    assert.ok(html.includes(`<strong>${label}</strong>`), `missing <strong>${label}</strong> in ${html}`);
  }
});

test("preserves PageTokenizer full-width bare-link cutoff alongside CJK emphasis and GFM strikethrough", () => {
  const url = "https://app.raft.build/artifacts/H6XqAbcDEF123";
  const html = docBody(`**结论：**见 ${url}（v10），~~旧方案：~~已废弃。`);
  assert.ok(html.includes("<strong>结论：</strong>"), html);
  assert.ok(html.includes(`<a href="${url}">${url}</a>（v10）`), html);
  assert.ok(html.includes("<del>旧方案：</del>已废弃"), html);
});

test("keeps CommonMark rule for Latin text (** between ASCII letters and quotes stays literal)", () => {
  const html = docBody('a**"b"**c and plain **bold** text');
  assert.ok(!html.includes('<strong>"b"</strong>') && !html.includes("<strong>&quot;b&quot;</strong>"), html);
  assert.ok(html.includes("<strong>bold</strong>"), html);
});

test("renders CJK emphasis inside headings and strips <strong> cleanly in Outline", () => {
  const page = renderMarkdownToHtml("## **结论：**改价方案\n\n正文", "Heading Outline");
  assert.ok(page.includes('<h2 id="结论改价方案"><strong>结论：</strong>改价方案</h2>'), page);
  assert.ok(page.includes('<a href="#结论改价方案" title="结论：改价方案">结论：改价方案</a>'), page);
});
