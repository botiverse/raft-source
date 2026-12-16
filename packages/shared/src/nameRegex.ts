// Its own module so a reader of agent-facing text (agentText/attachedFrames.ts)
// can test a handle without loading the package root (index.ts), which
// re-exports it.

/**
 * Regex for valid `name` fields (user, agent, channel).
 * Must start with a letter; rest can be letters, digits, underscore, hyphen.
 * Disallows: pure numbers, leading digits, spaces, @, #, and other special characters.
 */
export const NAME_MIN_LENGTH = 1;
export const NAME_MAX_LENGTH = 32;

export const NAME_REGEX = /^[\p{L}][\p{L}\p{N}_-]*$/u;
