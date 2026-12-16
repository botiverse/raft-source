// Lone (unpaired) surrogates, read by code unit without the `u` flag and without lookbehind.
//
// Not `/[\uD800-\uDFFF]/u`, though a correct engine reads it as exactly the lone surrogates:
// WebKit's engine before Safari 16.4 (seen in WebKit 16.0) retries a failed `u` search at the
// second half of a surrogate pair, so that pattern finds the second half of every emoji and
// would cut each one in two. Lookbehind, the usual way to write "a low surrogate after no high
// one", is not there at all before 16.4 (docs/frontend/browser-support.md).

/** A high surrogate with no low one after it, or a low one with no high one before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A surrogate pair (kept as it is), or else a single surrogate: then a lone one. */
const PAIR_OR_SURROGATE = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g;

/** Whether `text` holds a lone surrogate. */
export function hasLoneSurrogate(text: string): boolean {
  return LONE_SURROGATE.test(text);
}

/** `text` with each lone surrogate replaced by `replacement` (taken literally). */
export function replaceLoneSurrogates(text: string, replacement: string): string {
  return text.replace(PAIR_OR_SURROGATE, (units) => (units.length === 2 ? units : replacement));
}
