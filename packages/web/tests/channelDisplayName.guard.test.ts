import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isTestPath } from "../scripts/testLocations";
import { en } from "../src/i18n/messages/en";
import { mergedMessages } from "../src/i18n/messages";
import { DISPLAY_LOCALES } from "@botiverse/raft-shared";

/**
 * A channel is shown by channelDisplayName (#triage:#789, artin's call): an
 * agent's Lounge as "{Name}'s Lounge" ("{name} 的会客厅"), with no `#`, never
 * by its channel name, a reserved slug (`_lounge-<agent>-<id4>`). A place
 * that names a channel by hand is where the slug leaks: the agent's profile
 * listed its Lounge as `_lounge-kirby-ab12` beside the sofa, a forward into a
 * Lounge was toasted as `#_lounge-…`.
 *
 * The rule: the `#` before a channel's name is made in two modules only,
 * components/agent/channelDisplayName.ts (what a channel is called on screen)
 * and utils/channelSigil.ts (its `channelSigil`, and `channelRefText` for the
 * text of a `#name` ref, an address typed or parsed). Anywhere else in the
 * web's core none of these appears (comments aside):
 * 1. a `#` glued to a name in a template literal, `#${…name…}` /
 *    `#${…Name…}` (anywhere in it), or `"#" + …`;
 * 2. a call of channelSigil;
 * 3. in a .tsx, a `#` glued to a name in JSX text, `#{task.channelName}`;
 * 4. a channel's name drawn as a JSX child: `{channel.name}`, `{ch.name}`,
 *    `{parentChannel?.name}`, `{channelName}`, `{item.parentChannelName}`,
 *    and the same with a fallback, `{channel?.name ?? …}` / `{… || …}` (an
 *    attribute, `name={channel.name}`, is not drawn text);
 * 5. in a .tsx that knows Lounges (reads `loungeAgentId` or draws
 *    `AgentLoungeIcon`), any `{x.name}` JSX child: the AgentChatTab leak was
 *    `{item.name}` next to the sofa.
 * A channel that can't be a Lounge goes through channelDisplayName all the
 * same: one way to name a channel, nothing to keep a list of.
 *
 * And the catalogs: no message (any locale) puts a `#` before a `{channel}`
 * placeholder; the caller passes channelDisplayName's label, which has the
 * `#` for a channel and none for a Lounge.
 *
 * Not caught, review's: a name in a ternary branch of JSX
 * (`) : channel.name}`), which reads like any object property; and catalog
 * messages whose channel placeholder has another name (`#{name}`, as in the
 * channel-create, joint, Slack and Feishu bridge messages, where no Lounge
 * goes: a Lounge is never created, joint or bridged there).
 *
 * The apps under src/apps/<id>/ import no core (scripts/ci/check-app-module-
 * boundaries.ts), so not this helper: an app names a home through its host
 * (artifactShareHost's useLoungeTitle) and is not scanned here.
 */

const srcRoot = resolve(import.meta.dirname, "../src");
const packageRoot = resolve(import.meta.dirname, "..");

const NAMING_MODULES = new Set(["components/agent/channelDisplayName.ts", "utils/channelSigil.ts"]);

const HASH_TEMPLATE = /#\$\{[^}`]*[nN]ame\b[^}`]*\}/g;
const HASH_JSX_TEXT = /#\{[^}]*[nN]ame\b/g;
const HASH_CONCAT = /(["'])#\1\s*\+/g;
const SIGIL_CALL = /\bchannelSigil\(/g;
const CHANNEL_NAME_CHILD = /(?<![=\w$])\{\s*(?:[\w$.?]*[cC]hannel\w*\??\.name|[\w$.?]*[cC]hannelName|ch\??\.name)\s*(?:\}|\?\?|\|\|)/g;
const ANY_NAME_CHILD = /(?<![=\w$])\{\s*[\w$.?]+\??\.name\s*\}/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry) && !isTestPath(relative(packageRoot, path)) ? [path] : [];
  });
}

/** The source without its comments (a doc comment may say `{channelName}`), line numbers kept. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

/** Each hand-made channel name in a file's source (the rules in the head comment), as `line: text`. */
function handMadeChannelNames(source: string, tsx: boolean): string[] {
  const code = withoutComments(source);
  const knowsLounges = tsx && (code.includes("loungeAgentId") || code.includes("AgentLoungeIcon"));
  const rules = [HASH_TEMPLATE, HASH_CONCAT, SIGIL_CALL, ...(tsx ? [HASH_JSX_TEXT, CHANNEL_NAME_CHILD] : []), ...(knowsLounges ? [ANY_NAME_CHILD] : [])];
  const found = new Map<number, string>();
  for (const rule of rules) {
    for (const match of code.matchAll(rule)) {
      found.set(match.index, `${code.slice(0, match.index).split("\n").length}: ${match[0]}`);
    }
  }
  return [...found.values()];
}

test("the rules catch each hand-made channel name, and nothing named", () => {
  const caught = (source: string, tsx = true) => handMadeChannelNames(source, tsx).length;
  assert.equal(caught("const a = `#${channel.name}`;", false), 1);
  assert.equal(caught("const a = `#${destination.name}`;", false), 1, "the forward toast's leak");
  assert.equal(caught("const a = `#${currentChannel?.name ?? \"\"}`;", false), 1);
  assert.equal(caught("const a = `#${parts.channelName}:${parts.threadShortId}`;", false), 1);
  assert.equal(caught("const p = `[SOS] stopped in #${channelName} because`;", false), 1, "mid-template");
  assert.equal(caught("const a = \"#\" + name;", false), 1);
  assert.equal(caught("const a = '#' + channel.name;", false), 1);
  assert.equal(caught("const a = channelSigil(task.channelName);", false), 1);
  assert.equal(caught("<span>{channel.name}</span>"), 1);
  assert.equal(caught("<span>{parentChannel?.name}</span>"), 1);
  assert.equal(caught("<span>{ch.name}</span>"), 1);
  assert.equal(caught("<span>{channelName}</span>"), 1);
  assert.equal(caught("<span>{item.parentChannelName}</span>"), 1);
  assert.equal(caught("<span>{channel?.name ?? fallback}</span>"), 1);
  assert.equal(caught("<span>{task.channelName || fallback}</span>"), 1);
  assert.equal(caught("<h2>#{task.channelName || fallback}</h2>"), 2, "JSX text # (and the fallback)");
  assert.equal(caught("<AgentLoungeIcon /><ListRowTitle>{item.name}</ListRowTitle>"), 1, "the AgentChatTab leak");
  assert.equal(caught("const id = row.loungeAgentId; <span>{scopePlace.name}</span>"), 1, "a file that knows Lounges");

  assert.equal(caught("<Row name={channel.name} />"), 0, "an attribute is not drawn text");
  assert.equal(caught("<span>{agent.name}</span>"), 0, "not a channel, in a file that knows no Lounge");
  assert.equal(caught("<ListRowTitle>{named.text}</ListRowTitle>"), 0);
  assert.equal(caught("const a = `#${taskNumber}`; const b = `#${CSS.escape(id)}`;", false), 0, "not a name");
  assert.equal(caught("/** Overrides the default `Message {channelName}` placeholder. */\n// `#${channel.name}`\nconst a = 1;", false), 0, "comments");
  assert.equal(caught("const a = channelDisplayName(channel, { formatMessage }).label; const b = channelRefText(name);", false), 0);
});

test("a channel is named by channelDisplayName, not by hand (a Lounge would show its slug)", () => {
  const problems: string[] = [];
  for (const path of sourceFiles(srcRoot)) {
    const file = relative(srcRoot, path).split("\\").join("/");
    if (NAMING_MODULES.has(file) || file.startsWith("apps/")) continue;
    for (const hit of handMadeChannelNames(readFileSync(path, "utf8"), path.endsWith(".tsx"))) problems.push(`${file}:${hit}`);
  }
  assert.deepEqual(
    problems,
    [],
    "name a channel with channelDisplayName / useChannelDisplayName(Of) (components/agent/channelDisplayName.ts), a ref's text with channelRefText (utils/channelSigil.ts)",
  );
});

/** Catalog messages with a `#` right before a `{channel}` placeholder, as `locale id`. */
function hashedChannelMessages(catalog: Readonly<Record<string, string>>, locale: string): string[] {
  return Object.entries(catalog).filter(([, text]) => /[#＃]\{channel\}/.test(text)).map(([id]) => `${locale} ${id}`);
}

test("the catalog rule catches a `#` before `{channel}`, and nothing else", () => {
  assert.deepEqual(hashedChannelMessages({ a: "Join #{channel}", b: "Join {channel}", c: "Task #{taskNumber}", d: "＃{channel}" }, "xx"), ["xx a", "xx d"]);
});

test("no catalog message puts `#` before a channel: the caller's channelDisplayName label carries it", () => {
  const problems = [
    ...hashedChannelMessages(en, "en"),
    ...DISPLAY_LOCALES.filter((locale) => locale !== "en").flatMap((locale) => hashedChannelMessages(mergedMessages(locale), locale)),
  ];
  assert.deepEqual(problems, []);
});
