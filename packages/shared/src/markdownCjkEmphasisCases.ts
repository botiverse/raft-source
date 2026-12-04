/**
 * Canonical CJK + punctuation emphasis cases shared between chat Markdown
 * (`remark-cjk-friendly` / `micromark-extension-cjk-friendly` in `packages/web`)
 * and Artifact Markdown pages (`marked-cjk-friendly` in `packages/content-worker`).
 *
 * Strict CommonMark refuses to open or close `**` adjacent to full-width CJK
 * punctuation when CJK text touches the other side (e.g. `**结论：**改价`),
 * leaving literal asterisks in Chinese/Japanese/Korean prose. Both renderers
 * apply `tats-u/markdown-cjk-friendly`'s specification and run against these
 * exact cases so chat and Artifacts never drift (#proj-workspace:#393).
 */
export const CJK_EMPHASIS_CASES: ReadonlyArray<readonly [source: string, strong: string]> = [
  ["**结论：**改价后，终身版用满时只相当于 1–2 个月的 Pro；档位 4 的终身价还不到新 Pro 一个月的钱。", "结论："],
  ["**和 Pro 的两点不同：**AppSumo 的人和 Agent 各有上限，互不占用（Pro 现在是合在一起算席位）。", "和 Pro 的两点不同："],
  ["**已定（cindyz，11-23）：**AppSumo 上的售价和档位不改。", "已定（cindyz，11-23）："],
  ["你说**“副作用放进 --help 而不只是 PR 正文”这个判断对**——我同意", "“副作用放进 --help 而不只是 PR 正文”这个判断对"],
  ["**中文，**中文", "中文，"],
  ["这是**“重点”**。", "“重点”"],
  ["日本語の**「強調」**です", "「強調」"],
];
