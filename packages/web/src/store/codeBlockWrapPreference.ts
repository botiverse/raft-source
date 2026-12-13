import { createLocalViewPreference } from "./localViewPreference";

/**
 * Whether the code blocks in messages wrap their long lines in this browser:
 * `scroll` (the default, as in an editor or on GitHub) or `wrap`. One choice
 * for every message's code: the wrap toggle on any block changes it, and it
 * is kept in localStorage, so it holds after a reload and in every channel
 * (raft-ui CodeBlock, "Behavior").
 */
export type CodeBlockWrap = "wrap" | "scroll";

export const CODE_BLOCK_WRAP_STORAGE_KEY = "raft_code_block_wrap";

const preference = createLocalViewPreference<CodeBlockWrap>({
  storageKey: CODE_BLOCK_WRAP_STORAGE_KEY,
  values: ["wrap", "scroll"],
  fallback: "scroll",
});

export const readCodeBlockWrap = preference.read;
export const writeCodeBlockWrap = preference.write;
/** Tests: forget a choice that storage refused. */
export const resetCodeBlockWrapForTests = preference.resetForTests;

export function useCodeBlockWrap(): CodeBlockWrap {
  return preference.useValue();
}
