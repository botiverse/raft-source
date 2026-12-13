import { Option, type Argument, type Command } from "commander";
import { raftTextHoldsBreak } from "@botiverse/raft-shared/src/agentCliSurface";

import type { CommandContext, CommandRuntimeOptions } from "./context";
import { createCommandContext } from "./context";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { passiveAgentId } from "../ax/passiveEngine";
import { resolveStateDbPath } from "../state/agentLedger";
import { renderError } from "./renderer";
import { CliError, CliExit, cliError, toCliError } from "./errors";
import { assertGuidanceWithinLimits, attachGuidanceToHelp, commandPath, gateCommandGuidance } from "../ax/commandGuidance";

export interface CommandOptionSpec {
  flags: string;
  description: string;
  parse?: (value: string, previous: any) => any;
  hidden?: boolean;
  /**
   * The value is free text that may hold several lines (a description, a
   * note, a reason, JSON). Left out, the value must be one line: one that
   * holds a line break is refused before `parse` and the command run (see
   * registerCliCommand). Setting it is a promise that every sentence and next
   * step that writes the value back folds it or leaves it out, and it adds
   * the option to the pinned list in argumentLinesGuard.test.ts.
   */
  mayHoldLines?: boolean;
}

export interface CommandSpec {
  name: string;
  description: string;
  arguments?: string[];
  /**
   * The entries of `arguments`, spelled as they are there, whose value is
   * free text that may hold several lines. Every other positional must be one
   * line (CommandOptionSpec.mayHoldLines says what that means).
   */
  argumentsMayHoldLines?: string[];
  /** Replaces the generated usage line, e.g. when a declared argument only exists to reject misuse. */
  usage?: string;
  /** Left out of `--help` listings; it still runs. */
  hidden?: boolean;
  /** Other names that run it (commander aliases), e.g. `raft cont` for `raft __continue`. */
  aliases?: string[];
  options?: CommandOptionSpec[];
  helpAfter?: string;
  /**
   * Replaces the whole generated `--help` with this exact text: a command
   * whose help is a reviewed page, word for word (`raft worker start`).
   */
  help?: string;
  /**
   * Usage guidance of a consequential command (RFC 072 §7): always printed in
   * full by `--help`; the first run in an agent's model context delivers it
   * instead of executing (ax/commandGuidance.ts). At most MAX_GUIDANCE_LINES
   * lines and MAX_GUIDANCE_CHARS characters.
   */
  guidance?: string;
  /**
   * Whether this run asks instead of holding when its guidance is new (the
   * continuation pilot): the guidance is printed without "run it again",
   * `ctx.guidanceAsk` is set, and the handler asks before it sends anything
   * (`raft task create`, `claim`). Read only for a hold; false (or failing):
   * today's hold.
   */
  guidanceAsk?: (ctx: CommandContext) => Promise<boolean>;
}

export type CommandHandler = (ctx: CommandContext, ...args: any[]) => Promise<void> | void;

export function defineCommand(spec: CommandSpec, handler: CommandHandler): {
  spec: CommandSpec;
  handler: CommandHandler;
} {
  return { spec, handler };
}

/**
 * A short hash of a run's arguments (positionals and options, keys sorted; not
 * stdin), for the guidance trace: the same hash means the agent ran the same
 * command again. Keyed with a random value kept in the agent's own state
 * directory, so a short title or id can't be confirmed by guessing it.
 * Undefined when that key can't be read or made.
 */
function argsHashOf(args: readonly unknown[], env: NodeJS.ProcessEnv): string | undefined {
  try {
    const key = guidanceTraceKey(env);
    if (!key) return undefined;
    // Commander passes the positionals, the options object, then the Command itself.
    const values = args.slice(0, -1).map((value) => (
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
        : value
    ));
    return createHmac("sha256", key).update(JSON.stringify(values)).digest("hex").slice(0, 16);
  } catch {
    return undefined;
  }
}

function guidanceTraceKey(env: NodeJS.ProcessEnv): string | undefined {
  const agentId = passiveAgentId(env);
  if (!agentId) return undefined;
  const file = path.join(path.dirname(resolveStateDbPath(agentId, env)), "guidance-trace-key");
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const key = randomBytes(16).toString("hex");
    // `wx`: a concurrent first run that already wrote one wins; read it back.
    try { writeFileSync(file, key, { mode: 0o600, flag: "wx" }); } catch { return readFileSync(file, "utf8").trim() || undefined; }
    return key;
  }
}

/** How an argument of the command line was registered: one line only, or free text that may hold several. */
export type ArgumentLines = "one-line" | "may-hold-lines";

const ARGUMENT_LINES = new WeakMap<object, ArgumentLines>();

/**
 * How a registered option or positional was marked, or undefined when it was
 * not registered through this file (argumentLinesGuard.test.ts walks the
 * whole program with it and fails on an undefined).
 */
export function argumentLinesOf(optionOrArgument: Option | Argument): ArgumentLines | undefined {
  return ARGUMENT_LINES.get(optionOrArgument);
}

/**
 * Whether this run asked for JSON: the command the line names declares
 * `--json`, and the line gives it as a flag. The refusal is thrown while
 * Commander is still parsing, so the line is read here: from the root down to
 * the command it names, skipping the value of each option that takes one (a
 * `--json` that is another option's value is not the flag) and stopping at
 * `--`.
 */
function askedForJson(command: Command): boolean {
  let root = command;
  while (root.parent) root = root.parent;
  const words = ((root as Command & { rawArgs?: readonly string[] }).rawArgs ?? []).slice(2);
  let at = root;
  let flagGiven = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") break;
    if (!word.startsWith("-")) {
      const child = at.commands.find((candidate) => candidate.name() === word || candidate.aliases().includes(word));
      if (child) at = child;
      continue;
    }
    if (word === "--json") {
      flagGiven = true;
      continue;
    }
    if (word.includes("=")) continue;
    // The option as the command the line has reached, or one above it, declares it; a required value is the next word, whatever it looks like.
    let option: Option | undefined;
    for (let owner: Command | null = at; owner && !option; owner = owner.parent) option = owner.options.find((candidate) => candidate.long === word || candidate.short === word);
    if (option?.required) index += 1;
  }
  return flagGiven && at.options.some((option) => option.long === "--json");
}

/**
 * The refusal of a one-line argument that holds a line break. The sentence is
 * fixed and never repeats the value: an agent types the command, but a value
 * is often copied from what someone else wrote (a target in a message, an id
 * a member posted), and an error that wrote it back would put the rest of it
 * at the left of a line of its own. `named` is the CLI's own spelling: the
 * flag, or the positional as the usage line writes it.
 */
export function oneLineArgumentRefusal(named: string, command: Command, hidden = false): CliError {
  return new CliError({
    code: "INVALID_ARG",
    message: `${named} must be one line. The value given has a line break in it.`,
    suggestedNextAction: `Give ${named} on one line and run the command again.${helpPointer(command, hidden)}`,
    ...(askedForJson(command) ? { outputMode: "json" as const } : {}),
  });
}

function helpPointer(command: Command, hidden: boolean): string {
  const path = commandPath(command);
  return hidden ? "" : ` \`${["raft", ...(path ? [path] : [])].join(" ")} --help\` shows the syntax.`;
}

/**
 * Commander keeps a word past the declared positionals on the command
 * (`command.args`) and runs the command all the same, so such a word passes
 * no positional's check. One that holds a line break is refused here, before
 * the command's code, with the same fixed sentence: a command that names its
 * extra words in an error (commands/artifact/_shared.ts refuseExtraArguments)
 * or ignores them never sees it. A command whose last positional is variadic
 * has no extra words: that positional takes them all, checked one by one.
 */
function refuseExtraArgumentWithLineBreak(command: Command, hidden: boolean): void {
  const declared = command.registeredArguments;
  if (declared.at(-1)?.variadic) return;
  if (!command.args.slice(declared.length).some((word) => raftTextHoldsBreak(word))) return;
  throw new CliError({
    code: "INVALID_ARG",
    message: "An extra argument must be one line. The value given has a line break in it.",
    suggestedNextAction: `Leave the extra argument out, or give it on one line, and run the command again.${helpPointer(command, hidden)}`,
    ...(askedForJson(command) ? { outputMode: "json" as const } : {}),
  });
}

/**
 * An option on `command` whose value must be one line (the root's
 * `--profile`; every command's options come through registerCliCommand).
 */
export function addOneLineOption(command: Command, flags: string, description: string): void {
  command.addOption(markedOption(command, { flags, description }, false));
}

function markedOption(command: Command, spec: CommandOptionSpec, hidden: boolean): Option {
  const option = new Option(spec.flags, spec.description);
  if (spec.hidden) option.hideHelp();
  const parse = spec.parse;
  // A flag takes no value: nothing to mark, nothing to check.
  if (!option.required && !option.optional) {
    if (parse) option.argParser(parse);
    return option;
  }
  if (spec.mayHoldLines) {
    ARGUMENT_LINES.set(option, "may-hold-lines");
    if (parse) option.argParser(parse);
    return option;
  }
  ARGUMENT_LINES.set(option, "one-line");
  const named = option.long ?? option.short ?? spec.flags;
  option.argParser((value: string, previous: unknown) => {
    if (raftTextHoldsBreak(value)) throw oneLineArgumentRefusal(named, command, hidden);
    if (parse) return parse(value, previous);
    // As Commander collects a variadic option that has no parser of its own.
    if (option.variadic) return previous === option.defaultValue || !Array.isArray(previous) ? [value] : [...previous, value];
    return value;
  });
  return option;
}

function markedArgument(command: Command, spelled: string, mayHoldLines: boolean, hidden: boolean): Argument {
  const argument = command.createArgument(spelled);
  if (mayHoldLines) {
    ARGUMENT_LINES.set(argument, "may-hold-lines");
    return argument;
  }
  ARGUMENT_LINES.set(argument, "one-line");
  argument.argParser((value: string, previous: unknown) => {
    if (raftTextHoldsBreak(value)) throw oneLineArgumentRefusal(spelled, command, hidden);
    // As Commander collects a variadic positional that has no parser of its own.
    return argument.variadic ? [...(Array.isArray(previous) ? previous : []), value] : value;
  });
  return argument;
}

/**
 * Registers a command with Commander. This is the one place a command's
 * positionals and options are declared, so it is where a one-line argument
 * that holds a line break is refused (oneLineArgumentRefusal): before the
 * option's own `parse`, the guidance gate and the handler, so no sentence of
 * the command ever sees such a value. An argument is one line unless its spec
 * says `mayHoldLines` / `argumentsMayHoldLines`.
 */
export function registerCliCommand(
  parent: Command,
  command: ReturnType<typeof defineCommand>,
  runtimeOptions: CommandRuntimeOptions = {},
): void {
  const child = parent.command(command.spec.name, command.spec.hidden ? { hidden: true } : {}).description(command.spec.description);
  for (const alias of command.spec.aliases ?? []) child.alias(alias);
  const hidden = command.spec.hidden === true;
  const positionals = command.spec.arguments ?? [];
  const freeText = command.spec.argumentsMayHoldLines ?? [];
  for (const spelled of freeText) {
    if (!positionals.includes(spelled)) throw new Error(`${command.spec.name}: argumentsMayHoldLines names ${JSON.stringify(spelled)}, which is not one of its arguments`);
  }
  for (const arg of positionals) {
    child.addArgument(markedArgument(child, arg, freeText.includes(arg), hidden));
  }
  if (command.spec.usage) child.usage(command.spec.usage);
  for (const option of command.spec.options ?? []) {
    child.addOption(markedOption(child, option, hidden));
  }
  if (command.spec.guidance) {
    assertGuidanceWithinLimits(command.spec.name, command.spec.guidance);
    attachGuidanceToHelp(child, command.spec.guidance, { env: runtimeOptions.env });
  }
  if (command.spec.helpAfter) {
    child.addHelpText("after", command.spec.helpAfter);
  }
  if (command.spec.help) {
    const help = command.spec.help.endsWith("\n") ? command.spec.help : `${command.spec.help}\n`;
    child.helpInformation = () => help;
  }
  child.action(async (...args: any[]) => {
    const ctx = createCommandContext(runtimeOptions);
    try {
      refuseExtraArgumentWithLineBreak(child, hidden);
      const guidanceAsk = command.spec.guidanceAsk;
      const gate = command.spec.guidance
        ? await gateCommandGuidance(commandPath(child), command.spec.guidance, ctx.io.stdout, ctx.env, argsHashOf(args, ctx.env), guidanceAsk && (() => guidanceAsk(ctx)))
        : "execute";
      // Asking instead: the handler builds the request and asks before sending it (task/_taskWriteContinuation.ts).
      if (gate === "ask") ctx.guidanceAsk = true;
      if (gate === "held") {
        throw cliError("GUIDANCE_DELIVERED", "Not executed; the command's guidance was delivered instead.", {
          effect: "not_executed",
          retryable: true,
          // The text above already says what happened and what to do.
          textDetailMode: "omit_restated_lines",
          suggestedNextAction: "Run the same command again unchanged.",
        });
      }
      await command.handler(ctx, ...args);
    } catch (err) {
      // CliExit is the sanctioned "account already written, set the status"
      // exit. Wrapping it in toCliError turned every such exit into a spurious
      // "Unexpected error: CliExit(1) / Code: INTERNAL_BUG" on stderr — an
      // internal-tool-error claim about a perfectly normal refusal (task #60).
      if (err instanceof CliExit) throw err;
      const cliError = toCliError(err);
      renderError(ctx.io, cliError);
      throw new CliExit(cliError.exitCode);
    }
  });
}
