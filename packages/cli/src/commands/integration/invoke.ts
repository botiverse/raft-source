// `raft integration invoke --service <service> --action <action>` — invoke a manifest-backed HTTP API action.

import {
  AGENT_BODY_CONTINUATION_PREFIX,
  appReplyText,
  findIntegrationService,
  findListedIntegrationService,
  foldAgentOneLineText,
  formatAppReplyTextBlock,
  indentAgentBodyContinuationLines,
  quoteAgentOneLineText,
  replaceAgentLineBreaks,
  type AppReplyText,
  raftHoldsLineBreak,
  raftOneLineValue,
} from "@botiverse/raft-shared/src/agentCliSurface";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { TransformCallback } from "node:stream";
import type { Command } from "commander";

import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import type { AgentContext } from "../../auth/env";
import { cliError, CliError, type CliErrorCode, type CliErrorOptions, type FileWriteEffectState, listedCliErrorCode, serverRefusalCode } from "../../core/errors";
import { writeJson, writeText, NL, adoptCliReplyText } from "../../core/renderer";
import { CanonicalFetchTransportError } from "../../proxy";
import { AgentManifestPolicyError, appHostRedirectError, fetchAppHost } from "./manifestRoute";
import { apiFailureError } from "../_apiFailure";
import { agentHandoffProtocol } from "./agentHandoffDirect";
import { loginWithAgentProof } from "./agentHandoffProof";
import type { IntegrationLoginResponse, RegisteredIntegrationService } from "./_format";
import { findMcpAppForService, formatAppResultLines, mcpAppIsNotAgentLoginMessage } from "./_format";
import { redactActionErrorValue, redactCredentialText } from "./_redact";
import {
  cookieHeaderForUrl,
  ensureIntegrationServiceSession,
  loadVerifiedIntegrationSession,
  type SessionCookie,
} from "./_session";
import {
  type AgentManifest,
  type AgentManifestActionV0,
  type AgentManifestV0,
} from "./manifest";
import {
  resolveRegisteredActionBaseUrl,
} from "./actionV1";
import { ACTION_RESULT_CHILD_ENV, CHILD_ENV_RESULT_HEADER, unknownActionResult } from "./childEnvContract";
import {
  actionResultMismatchV1Error,
  actionUndeclaredV1Error,
  formatIntegrationReceiptV1,
  IntegrationV1Error,
  invokeManifestActionV1,
  localCliDesignBlockedError,
  preflightManifestActionV1,
} from "./invokeV1";
import type { AgentManifestActionV1, AgentManifestV1 } from "./manifestV1";
import {
  humanSurface,
  probeIntegrationManifest,
  type ManifestObservation,
  type ManifestProbeResult,
} from "./readiness";
import { buildIntegrationReadinessV1 } from "./readinessV1";
import { exceptionText, joinOutside, oneLineValue, outside, outsideOneLine, outsidePath, type OutsideSentence } from "../../core/outsideText";

/** Default maximum bytes allowed for a file-response download (100 MiB). */
const DEFAULT_MAX_FILE_RESPONSE_BYTES = 100 * 1024 * 1024;
/** Absolute ceiling for file-response downloads; manifest cannot exceed this. */
const ABSOLUTE_MAX_FILE_RESPONSE_BYTES = 1024 * 1024 * 1024;

function isPosixPlatform(): boolean {
  return process.platform !== "win32";
}

function assertPosixPlatform(operation: string): void {
  if (!isPosixPlatform()) {
    throw new Error(
      `private file permissions are not supported on ${process.platform}; ${operation} requires a POSIX platform`,
    );
  }
}

function createPrivateDirectory(dirPath: string): void {
  assertPosixPlatform("private directory creation");
  fs.mkdirSync(dirPath, { mode: 0o700 });
}

function enforcePrivateDirectory(dirPath: string): void {
  assertPosixPlatform("private directory mode enforcement");
  fs.chmodSync(dirPath, 0o700);
  const stats = fs.statSync(dirPath);
  const actualMode = stats.mode & 0o777;
  if (actualMode !== 0o700) {
    throw new Error(
      `failed to enforce private directory mode 0700 for ${dirPath}: got 0${actualMode.toString(8)}`,
    );
  }
}

function createPrivateFile(filePath: string): number {
  assertPosixPlatform("private file creation");
  return fs.openSync(filePath, "w", 0o600);
}

function enforcePrivateFile(fd: number, filePath: string): void {
  assertPosixPlatform("private file mode enforcement");
  fs.fchmodSync(fd, 0o600);
  const stats = fs.fstatSync(fd);
  const actualMode = stats.mode & 0o777;
  if (actualMode !== 0o600) {
    throw new Error(
      `failed to enforce private file mode 0600 for ${filePath}: got 0${actualMode.toString(8)}`,
    );
  }
}

/**
 * Find the first ancestor of `dirPath` that does not currently exist. This is
 * the directory that `mkdirSync(..., { recursive: true })` would create first;
 * recording it before the mutation lets us emit a truthful partial-effect
 * receipt if the recursive creation fails after mutating some ancestors.
 */
function findFirstMissingAncestor(dirPath: string): string | null {
  const resolved = path.resolve(dirPath);
  if (fs.existsSync(resolved)) return null;
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  const missingParent = findFirstMissingAncestor(parent);
  return missingParent ?? resolved;
}

interface InvokeOptions {
  service?: string;
  action?: string;
  listActions?: boolean;
  preflight?: boolean;
  param?: string[];
  dataJson?: string;
  dataFile?: string;
  scope?: string[];
  target?: string;
  retryInvocation?: string;
  output?: string;
  json?: boolean;
}

interface ParsedInvokeArgs {
  serviceArg?: string;
  actionArg?: string;
  opts: InvokeOptions;
}

type ActionResult =
  | { kind: "json"; status: number; value: unknown }
  | { kind: "text"; status: number; value: string }
  | {
    kind: "file";
    status: number;
    filePath: string;
    contentType: string | null;
    size: number;
    created: boolean;
    overwritten: boolean;
    unknown: boolean;
    dirCreated: boolean;
    dirCreatedPath?: string;
    dirCleaned: boolean;
    tempDirCreated: boolean;
    tempDirCleaned: boolean;
    cleanupFailed: boolean;
    retainedTempArtifacts?: string[];
  };

type IntegrationActionListData = {
  service: string;
  manifestUrl: string | null;
  status: ManifestObservation["status"];
  surface: ManifestObservation["surface"];
  manifestObservation: ManifestObservation;
  actions: AgentManifestActionV0[];
};

const MAX_ACTION_ERROR_BODY_LENGTH = 8_192;

function isJsonContentType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function truncateActionErrorBody(value: string): string {
  if (value.length <= MAX_ACTION_ERROR_BODY_LENGTH) return value;
  return `${value.slice(0, MAX_ACTION_ERROR_BODY_LENGTH)}...[truncated]`;
}

function formatJsonActionErrorBody(value: unknown): string {
  const serialized = JSON.stringify(redactActionErrorValue(value));
  return truncateActionErrorBody(serialized ?? "<empty>");
}

function formatTextActionErrorBody(value: string): string {
  const redacted = redactCredentialText(value.trim());
  return truncateActionErrorBody(redacted || "<empty>");
}

/** Exported for the column-0 guard (columnZeroGuard.test.ts). */
export function formatActionErrorBody(rawBody: string): string {
  try {
    return formatJsonActionErrorBody(JSON.parse(rawBody));
  } catch {
    return formatTextActionErrorBody(rawBody);
  }
}

// The App wrote the body: a line break in it (in its text, or one JSON leaves
// bare inside a string: NEL, U+2028, U+2029) continues behind `  │ `, never at
// column 0.
function actionFailureMessage(status: number, responseBody: string): string {
  return `service action failed (HTTP ${status}); response body: ${indentAgentBodyContinuationLines(responseBody)}`;
}

/**
 * An app's own typed answer, in one of two shapes:
 * - nested `{ error: { code, message, details? } }`, as Raft Artifacts sends;
 * - flat `{ error: "<sentence>", code, retryable?, next?, retry_after? }`, as
 *   Vault sends (`appFlatAnsweredMessage`).
 * Its message often says what happened and what to do next ("Held — not
 * posted. … repeat this call with seen=44 …"), so it goes on its own lines
 * instead of inside one escaped JSON line after "failed": as a quoted block,
 * every line behind `  │ `, the first too (the App's words, as its reply text
 * is shown). Its code and request id are folded to one line. Anything else
 * keeps `actionFailureMessage`.
 */
function appAnsweredMessage(status: number, body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error === "string") return appFlatAnsweredMessage(status, body as Record<string, unknown>);
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const { code, message, details, request_id: requestId, ...errorRest } = error as Record<string, unknown>;
  if (typeof code !== "string" || typeof message !== "string" || !message.trim()) return null;
  // Folded first: a code of line separators alone is no code.
  const shownCode = foldAgentOneLineText(redactCredentialText(code));
  if (!shownCode) return null;
  const lines = [
    `service action answered HTTP ${status} ${shownCode}:`,
    `${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(truncateActionErrorBody(redactCredentialText(message.trim())))}`,
  ];
  if (details && typeof details === "object" && Object.keys(details).length > 0) {
    lines.push(`details: ${indentAgentBodyContinuationLines(formatJsonActionErrorBody(details))}`);
  }
  if (typeof requestId === "string" && requestId.trim()) lines.push(`request_id: ${foldAgentOneLineText(redactCredentialText(requestId.trim()))}`);
  // Nothing the app sent is dropped: any other field follows, redacted like the rest.
  const { error: _error, ...bodyRest } = body as Record<string, unknown>;
  const rest = { ...(Object.keys(errorRest).length > 0 ? { error: errorRest } : {}), ...bodyRest };
  if (Object.keys(rest).length > 0) lines.push(`other fields: ${indentAgentBodyContinuationLines(formatJsonActionErrorBody(rest))}`);
  return lines.join("\n");
}

/**
 * The flat shape: top-level string `error` (the App's sentence) and string
 * `code`. Printed like the nested shape (the sentence quoted under the
 * status and code), then the fields an agent acts on, each on its own line:
 * `retryable` (a boolean), `next` (the command the App says to run next,
 * quoted behind `  │ ` like the sentence, under "next step, as the App gives
 * it:") and `retry_after` (seconds, a number). Every other field follows as
 * the nested shape's do, redacted; a field of another type stays among them.
 */
function appFlatAnsweredMessage(status: number, body: Record<string, unknown>): string | null {
  const { error, code, retryable, next, retry_after: retryAfter, request_id: requestId, ...rest } = body;
  if (typeof error !== "string" || !error.trim() || typeof code !== "string") return null;
  const shownCode = foldAgentOneLineText(redactCredentialText(code));
  if (!shownCode) return null;
  const lines = [
    `service action answered HTTP ${status} ${shownCode}:`,
    `${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(truncateActionErrorBody(redactCredentialText(error.trim())))}`,
  ];
  const unshown: Record<string, unknown> = { ...rest };
  if (typeof retryable === "boolean") lines.push(`retryable: ${retryable}`);
  else if (retryable !== undefined) unshown.retryable = retryable;
  // `next` is the App's text too, and the one an agent runs: quoted like the sentence, under a label of ours.
  const shownNext = typeof next === "string" ? truncateActionErrorBody(redactCredentialText(next.trim())) : "";
  if (shownNext) lines.push("next step, as the App gives it:", `${AGENT_BODY_CONTINUATION_PREFIX}${indentAgentBodyContinuationLines(shownNext)}`);
  else if (next !== undefined) unshown.next = next;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0) lines.push(`retry_after: ${retryAfter} seconds`);
  else if (retryAfter !== undefined) unshown.retry_after = retryAfter;
  const shownRequestId = typeof requestId === "string" ? foldAgentOneLineText(redactCredentialText(requestId.trim())) : "";
  if (shownRequestId) lines.push(`request_id: ${shownRequestId}`);
  else if (requestId !== undefined) unshown.request_id = requestId;
  // Nothing the app sent is dropped: any other field follows, redacted like the rest.
  if (Object.keys(unshown).length > 0) lines.push(`other fields: ${indentAgentBodyContinuationLines(formatJsonActionErrorBody(unshown))}`);
  return lines.join("\n");
}

/**
 * A non-2xx action answer. 401, and a 403 without the App's own typed error,
 * mean the stored service session was refused: log in again. A 403 that
 * carries the App's typed error, nested (`{ error: { code, message } }`:
 * `FORBIDDEN`, `PUBLIC_ADMIN_REQUIRED`, …) or flat (`{ error: "<sentence>",
 * code }`: Vault's `SECRET_REQUEST_RECIPIENT_NOT_ALLOWED`, …), is the App
 * refusing the action itself; logging in again would not change it, so it
 * reads as the App's answer, with no login step.
 */
// refusal-ok: the integration service's own host answers, not the Raft Server's; its body is shown (reply text, typed error, or the bounded body) beside the login step.
export function actionFailureError(status: number, body: unknown, responseBody: string, serviceClientId: string) {
  const reply = appReplyText(redactActionErrorValue(body));
  if (reply) return appReplyTextFailureError(status, body, reply, responseBody, serviceClientId);
  const answered = appAnsweredMessage(status, body);
  const answer = { httpStatus: status, body: redactActionErrorValue(body) };
  if (status === 401 || (status === 403 && answered === null)) {
    return new AppActionAnswerError({
      message: rejectedSessionMessage(status, responseBody),
      suggestedNextAction: `Run \`raft integration login --service ${oneLineValue(serviceClientId)}\` and retry the action.`,
    }, answer);
  }
  return new AppActionAnswerError({ message: answered ?? actionFailureMessage(status, responseBody) }, answer);
}

/**
 * A non-2xx answer with the App's reply text: that text (one sentence and the
 * next step) is the message, quoted as a block; the rest of the body is not
 * printed, and `--json` keeps it (redacted, capped) as `details.response_body`.
 * A 401 is still the refused session with its login step; any other status,
 * a 403 too, is the App's own answer, like a typed `{ error: { code, message } }`.
 */
function appReplyTextFailureError(
  status: number,
  body: unknown,
  reply: AppReplyText,
  responseBody: string,
  serviceClientId: string,
) {
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  const rawCode = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  const code = typeof rawCode === "string" ? foldAgentOneLineText(redactCredentialText(rawCode)) : "";
  // The action did not run: the cut note says only where the text was cut.
  const block = formatAppReplyTextBlock(reply, "").join("\n");
  const details = { response_body: responseBody };
  if (status === 401) {
    return cliError(undefined, `service session was rejected or expired (HTTP ${status}):\n${block}`, {
      details,
      suggestedNextAction: `Run \`raft integration login --service ${oneLineValue(serviceClientId)}\` and retry the action.`,
    });
  }
  return new AppReplyTextError(
    { message: `service action answered HTTP ${status}${code ? ` ${code}` : ""}:\n${block}`, details },
    { httpStatus: status, appCode: code, reply },
  );
}

/**
 * How an app action failed, for a command built on an App that must tell a
 * write that may have run from one that did not: the HTTP status the App
 * answered with (from AppReplyTextError, or the status line of
 * actionFailureMessage / appAnsweredMessage), "transport" when no answer
 * came back, else null (not an action failure).
 */
export function appActionFailureStatus(error: unknown): number | "transport" | null {
  if (error instanceof AppReplyTextError) return error.httpStatus;
  if (!(error instanceof CliError) || (error.code as string) !== "INTEGRATION_INVOKE_FAILED") return null;
  if (error.layer === "integration_action_transport") return "transport";
  const status = /^service action (?:failed \(HTTP|answered HTTP) (\d{3})\b/.exec(error.message)?.[1];
  return status ? Number(status) : null;
}

/**
 * The App answered an action with an error status and its reply text (not a
 * refused session). Printed like any CliError; a command built on an App
 * (`raft reminder`) reads the status, the App's own code and the text to
 * answer in its own words.
 */
export class AppReplyTextError extends CliError {
  readonly httpStatus: number;
  /** The App's `error.code`, one line; "" when it sent none. */
  readonly appCode: string;
  readonly reply: AppReplyText;

  constructor(options: CliErrorOptions, answer: { httpStatus: number; appCode: string; reply: AppReplyText }) {
    super(options);
    this.name = "AppReplyTextError";
    this.httpStatus = answer.httpStatus;
    this.appCode = answer.appCode;
    this.reply = answer.reply;
  }
}

/**
 * The App answered an action with an error status and no reply text. Printed
 * exactly like any CliError; a command built on one App reads
 * the status and the App's parsed answer (redacted as the printed body is) to
 * answer in its own words.
 */
export class AppActionAnswerError extends CliError {
  readonly httpStatus: number;
  /** The App's parsed JSON answer, credential-shaped values redacted; a string when it was not JSON. */
  readonly body: unknown;

  constructor(options: CliErrorOptions, answer: { httpStatus: number; body: unknown }) {
    super(options);
    this.httpStatus = answer.httpStatus;
    this.body = answer.body;
  }
}

/**
 * A v0 manifest does not list the action. Printed exactly as before
 * (INVALID_ARG, "manifest does not define action X"); a command built on one
 * App tells "this App does not offer that action yet" by the
 * type rather than by the wording. A v1 manifest's equivalent is the
 * IntegrationV1Error INTEGRATION_ACTION_UNDECLARED.
 */
export class ActionNotInManifestError extends CliError {
  readonly action: string;

  constructor(action: string) {
    super({ code: "INVALID_ARG", message: `manifest does not define action ${action}` });
    this.action = action;
  }
}

function parsedJsonBody(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    return undefined;
  }
}

function rejectedSessionMessage(status: number, responseBody: string): string {
  return `service session was rejected or expired (HTTP ${status}); response body: ${indentAgentBodyContinuationLines(responseBody)}`;
}

function normalizeScopes(raw: string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const scopes = Array.from(new Set(
    raw.flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean),
  )).sort();
  if (scopes.length === 0) {
    throw cliError("INVALID_ARG", "--scope must include at least one non-empty scope");
  }
  return scopes;
}

function parseHandlerArgs(
  serviceArgOrOpts: string | InvokeOptions | undefined,
  actionArgOrOpts: string | InvokeOptions | undefined,
  maybeOpts: InvokeOptions | undefined,
): ParsedInvokeArgs {
  if (typeof serviceArgOrOpts === "object" && serviceArgOrOpts !== null) {
    return { opts: serviceArgOrOpts };
  }
  if (typeof actionArgOrOpts === "object" && actionArgOrOpts !== null) {
    return { serviceArg: serviceArgOrOpts, opts: actionArgOrOpts };
  }
  return { serviceArg: serviceArgOrOpts, actionArg: actionArgOrOpts, opts: maybeOpts ?? {} };
}

function readTextReference(value: string): string {
  if (!value.startsWith("@")) return value;
  const path = value.slice(1);
  if (!path) throw cliError("INVALID_ARG", "@ file references must include a path");
  if (path === "-") return fs.readFileSync(0, "utf8");
  return fs.readFileSync(path, "utf8");
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // The JSON parser quotes a few characters of the text around the place it stopped at, line breaks and all.
    throw cliError("INVALID_ARG", outside`${label} is not valid JSON: ${outsideOneLine((err as Error).message)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw cliError("INVALID_ARG", `${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

type DeclaredParamTypeLookup = (name: string) => string | readonly string[] | undefined;
type DeclaredParamType = ReturnType<DeclaredParamTypeLookup>;

/** What the action declares about the parameters `--param` may set. */
type DeclaredParams = {
  /** The service id as `--service` takes it, for the next step of a refusal. */
  service: string;
  action: string;
  typeOf: DeclaredParamTypeLookup;
  /** The keys the action takes; undefined when it does not say (any key goes). */
  names?: readonly string[];
  /**
   * Whether a body key outside `names` still reaches the service through
   * --data-json (v0: nothing checks it locally) or is refused there too (v1
   * `additionalProperties: false`).
   */
  othersViaDataJson?: boolean;
  /**
   * The JSON types a `--param` literal may be sent as (v1, whose input schema
   * is checked here); absent, every value is text (v0).
   */
  literalTypesOf?: (name: string) => readonly string[] | undefined;
};

function declaredTypeList(declaredType: DeclaredParamType): string[] {
  return (Array.isArray(declaredType) ? declaredType : [declaredType])
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim().toLowerCase());
}

function structuredParamTypeLabel(
  declaredType: DeclaredParamType,
): string | null {
  const types = declaredTypeList(declaredType);
  const structured = ["array", "object"].filter((value) => types.includes(value));
  return structured.length > 0 ? structured.join(" or ") : null;
}

const JSON_NUMBER_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * A `--param` literal for a number/integer/boolean parameter (alone or in a
 * union without string), as the JSON value the schema expects. A string
 * among the declared types keeps the text as it is.
 */
function coerceScalarParam(key: string, value: string, types: readonly string[]): unknown {
  if (types.includes("string")) return value;
  if (!types.some((type) => type === "number" || type === "integer" || type === "boolean")) return value;
  if (types.includes("boolean") && (value === "true" || value === "false")) return value === "true";
  if ((types.includes("number") || types.includes("integer")) && JSON_NUMBER_LITERAL.test(value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
    if (Number.isFinite(number) && types.includes("number")) return number;
    // Past 2^53 an integer is not held exactly (9007199254740993 would go out
    // as …992), and a JSON number in --data-json is read the same way.
    if (Number.isInteger(number)) {
      throw cliError(
        "INVALID_ARG",
        `--param ${key} is declared ${types.join(" or ")}, but ${value} is past the largest exact integer (2^53 - 1), so it would not be sent as written; if the action also takes it as a string, send it as one with --data-json`,
      );
    }
  }
  if (types.includes("null") && value === "null") return null;
  const label = types.join(" or ");
  throw cliError(
    "INVALID_ARG",
    `--param ${key} is declared ${label}, but its value is ${quoteAgentOneLineText(value)}; pass a valid ${label} value, or use --data-json for typed JSON`,
  );
}

function undeclaredParamError(key: string, declared: DeclaredParams & { names: readonly string[] }): CliError {
  const { service, action, names } = declared;
  // The service id is the Server's.
  const listActions = `raft integration invoke --service ${oneLineValue(service)} --list-actions --action ${action}`;
  if (names.length === 0) {
    return cliError("INVALID_ARG", `--param ${key} is not a parameter of ${action}; it takes no parameters`, {
      suggestedNextAction: `Drop --param ${key}; this action takes no input (${listActions} shows it).`,
    });
  }
  return cliError(
    "INVALID_ARG",
    `--param ${key} is not a parameter of ${action}; declared: ${foldAgentOneLineText(names.join(", "))}`,
    {
      suggestedNextAction: declared.othersViaDataJson
        ? `Run ${listActions} to see its parameters; to send a field it does not declare, put it in --data-json.`
        : `Run ${listActions} to see its parameters; it accepts no others. Typed or structured values go in --data-json.`,
    },
  );
}

/**
 * The JSON types a v1 property may hold: its `type`, or each branch's `type`
 * of an `anyOf` / `oneOf` whose branches all name one (the manifest's only
 * way to write a union, `{ anyOf: [{ type: "integer" }, { type: "null" }] }`).
 */
function declaredV1LiteralTypes(action: AgentManifestActionV1, name: string): string[] | undefined {
  const properties = action.input_schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  const property = (properties as Record<string, unknown>)[name];
  if (!property || typeof property !== "object" || Array.isArray(property)) return undefined;
  const schema = property as Record<string, unknown>;
  if (typeof schema.type === "string") return [schema.type];
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
  if (!branches || branches.length === 0) return undefined;
  const types = branches.map((branch) =>
    branch && typeof branch === "object" && typeof (branch as Record<string, unknown>).type === "string"
      ? (branch as { type: string }).type
      : undefined
  );
  return types.every((type): type is string => type !== undefined) ? types : undefined;
}

/**
 * The keys a v1 action's input schema allows, or undefined when it allows
 * others too: no `properties`, `additionalProperties` absent (JSON Schema
 * reads that as true, and so does the input check), true or a schema, or a
 * top-level combinator or `$ref` that may declare more.
 */
function declaredV1ParamNames(action: AgentManifestActionV1): string[] | undefined {
  const schema = action.input_schema;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  if (schema.additionalProperties !== false) return undefined;
  if (["allOf", "anyOf", "oneOf", "$ref"].some((keyword) => schema[keyword] !== undefined)) return undefined;
  return Object.keys(properties);
}

/** A v0 action's declared parameters and its endpoint path placeholders; undefined when it declares none. */
function declaredV0ParamNames(action: AgentManifestActionV0): string[] | undefined {
  if (!action.parameters) return undefined;
  return Array.from(new Set([...Object.keys(action.parameters), ...endpointPathParameterNames(action.endpoint.path)]));
}

function declaredV1ParamSummary(action: AgentManifestActionV1): string {
  const properties = action.input_schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return "see input_schema (--json)";
  const required = new Set(Array.isArray(action.input_schema.required) ? action.input_schema.required : []);
  const names = Object.keys(properties);
  if (names.length === 0) return "none";
  return names.map((name) => {
    const type = (declaredV1LiteralTypes(action, name) ?? []).join(" or ");
    return `${name} (${type ? `${type}, ` : ""}${required.has(name) ? "required" : "optional"})`;
  }).join(", ");
}

function declaredV1ParamType(
  action: AgentManifestActionV1,
  name: string,
): DeclaredParamType {
  const properties = action.input_schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  const property = (properties as Record<string, unknown>)[name];
  if (!property || typeof property !== "object" || Array.isArray(property)) return undefined;
  const type = (property as Record<string, unknown>).type;
  if (typeof type === "string") return type;
  if (Array.isArray(type) && type.every((value) => typeof value === "string")) {
    return type as string[];
  }
  return undefined;
}

/** The request body from `--data-json`, `--data-file` and each `--param` (exported for columnZeroGuard.test.ts: its refusals write an argument back). */
export function parseActionPayload(
  opts: Pick<InvokeOptions, "param" | "dataJson" | "dataFile">,
  declared: DeclaredParams,
): Record<string, unknown> {
  if (opts.dataJson && opts.dataFile) {
    throw cliError("INVALID_ARG", "use only one of --data-json or --data-file");
  }

  const payload: Record<string, unknown> = {};
  if (opts.dataJson) {
    Object.assign(payload, parseJsonObject(opts.dataJson, "--data-json"));
  }
  if (opts.dataFile) {
    const raw = opts.dataFile === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(opts.dataFile, "utf8");
    Object.assign(payload, parseJsonObject(raw, "--data-file"));
  }

  for (const rawParam of opts.param ?? []) {
    const separator = rawParam.indexOf("=");
    if (separator <= 0) {
      throw cliError("INVALID_ARG", "--param values must use key=value");
    }
    const key = rawParam.slice(0, separator).trim();
    if (!key) throw cliError("INVALID_ARG", "--param keys must not be empty");
    // The value may be text of several lines; the key is a name, and the sentences below write it back.
    if (raftHoldsLineBreak(key)) {
      throw cliError("INVALID_ARG", "--param keys must be one line: the part before = has a line break in it", {
        suggestedNextAction: "Write --param as key=value with the key on one line and run the command again; a value of several lines can come from a file with key=@file.",
      });
    }
    // Only --param keys: --data-json / --data-file bodies are left to the schema and the service.
    if (declared.names && !declared.names.includes(key)) {
      throw undeclaredParamError(key, { ...declared, names: declared.names });
    }
    const declaredType = declared.typeOf(key);
    const structuredType = structuredParamTypeLabel(declaredType);
    if (structuredType) {
      throw cliError(
        "INVALID_ARG",
        `--param ${key} is text-only, but the manifest declares ${structuredType}; use --data-json or --data-file for typed JSON`,
      );
    }
    const rawValue = rawParam.slice(separator + 1);
    // Only an inline literal is typed. `key=@file` / `key=@-` stays text, as
    // before: a reference carries long text (a patch, a note), and its
    // contents (a trailing newline, say) are not a literal to guess at.
    const literalTypes = declared.literalTypesOf?.(key);
    payload[key] = literalTypes && !rawValue.startsWith("@")
      ? coerceScalarParam(key, rawValue, literalTypes)
      : readTextReference(rawValue);
  }

  return payload;
}

/**
 * A required v0 parameter must be present. A JSON null from --data-json or
 * --data-file counts as present when it goes in the JSON body, which sends it
 * as written: an action may give null a meaning ("no answer yet"). A path
 * segment or a GET's query string has no null, so there it is still refused,
 * here, before login.
 */
function validateRequiredParams(action: AgentManifestActionV0, payload: Record<string, unknown>): void {
  const pathParams = endpointPathParameterNames(action.endpoint.path);
  for (const [name, spec] of Object.entries(action.parameters ?? {})) {
    if (!spec.required) continue;
    const value = payload[name];
    if (value === undefined || value === "") {
      throw cliError("INVALID_ARG", `missing required parameter ${name}`);
    }
    if (value !== null) continue;
    if (pathParams.has(name)) {
      throw cliError("INVALID_ARG", `required parameter ${name} is null, but it is a path segment and a path cannot carry null`);
    }
    if (action.endpoint.method === "GET") {
      throw cliError(
        "INVALID_ARG",
        `required parameter ${name} is null, but ${action.name} is a GET and a query string cannot carry null`,
      );
    }
  }
}

function safeUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw cliError("INVALID_ARG", `${label} must be a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw cliError("INVALID_ARG", `${label} must use http or https`);
  }
  if (url.username || url.password) {
    throw cliError("INVALID_ARG", `${label} must not include credentials`);
  }
  return url;
}

function endpointPathParameterNames(endpointPath: string): Set<string> {
  return new Set(Array.from(endpointPath.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g), (match) => match[1]));
}

function substituteEndpointPathParams(endpointPath: string, payload: Record<string, unknown>): string {
  return endpointPath.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const value = payload[name];
    if (value === undefined || value === null || value === "") {
      throw cliError("INVALID_ARG", `missing path parameter ${name}`);
    }
    return encodeURIComponent(typeof value === "string" ? value : JSON.stringify(value));
  });
}

function payloadWithoutEndpointPathParams(
  endpointPath: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const pathParams = endpointPathParameterNames(endpointPath);
  return Object.fromEntries(Object.entries(payload).filter(([name]) => !pathParams.has(name)));
}

function resolveActionUrl(input: {
  service: RegisteredIntegrationService;
  manifest: AgentManifestV0;
  action: AgentManifestActionV0;
  payload: Record<string, unknown>;
}): URL {
  const base =
    input.manifest.execution.base_url
    ?? input.manifest.app_origin
    ?? input.service.homepageUrl
    ?? (input.service.returnUrl ? safeUrl(input.service.returnUrl, "service return URL").origin : null);
  if (!base) {
    throw cliError(
      "INVALID_ARG",
      "manifest must provide execution.base_url or app_origin, or the service must provide a homepage/return URL",
    );
  }
  const baseUrl = safeUrl(base, "action base URL");
  return new URL(substituteEndpointPathParams(input.action.endpoint.path, input.payload), baseUrl);
}

function appendPayloadAsQuery(url: URL, payload: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
}

function appendResourceLocatorQuery(input: {
  url: URL;
  action: AgentManifestActionV0;
  payload: Record<string, unknown>;
}): void {
  const { url, action, payload } = input;
  if (/\{id\}/.test(action.endpoint.path)) return;
  const id = payload.id;
  if (id === undefined || id === null || id === "" || url.searchParams.has("id")) return;
  url.searchParams.set("id", typeof id === "string" ? id : JSON.stringify(id));
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  // RFC 5987 extended filename: filename*=charset'lang'encoded-value
  const extendedMatch = /filename\*=\s*([^'"\s]+)\s*'[^']*'\s*([^;]+)/i.exec(header);
  if (extendedMatch) {
    const charset = extendedMatch[1].trim().toLowerCase();
    const encodedValue = extendedMatch[2].trim();
    if (charset !== "utf-8") return null;
    try {
      return decodeURIComponent(encodedValue);
    } catch {
      return null;
    }
  }
  // RFC 6266 simple filename, with or without quotes
  const match = /filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  if (!match) return null;
  const value = (match[1] ?? match[2]).trim();
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sanitizeFilename(value: string): string | null {
  const base = path.basename(value.replace(/\\/g, "/"));
  if (base === "." || base === "..") return null;
  const sanitized = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/_{2,}/g, "_").replace(/(^_|_$)/g, "");
  return sanitized || "download";
}

function defaultDownloadFilename(action: AgentManifestActionV0, contentType: string | null): string {
  const suffix = contentType?.includes("gzip") ? ".gz" : "";
  return `${action.name}${suffix}`;
}

interface DownloadPath {
  filePath: string;
  /** When set, the parent directory was created as a private temporary directory. */
  defaultTempDir?: string;
}

function resolveDownloadPath(input: {
  action: AgentManifestActionV0;
  output?: string;
  contentDisposition: string | null;
  contentType: string | null;
}): DownloadPath {
  if (input.output) {
    return { filePath: path.resolve(input.output) };
  }
  const filename = parseContentDispositionFilename(input.contentDisposition)
    ?? input.action.response?.filename
    ?? defaultDownloadFilename(input.action, input.contentType);
  const safe = sanitizeFilename(filename) ?? "download";
  // Plan a private temporary directory, but do not create it yet. Creation is
  // deferred until after all zero-effect guards (null body, declared size cap)
  // have passed, so preflight failures cannot leak world-readable directories.
  const defaultTempDir = path.join(os.tmpdir(), `raft-integration-invoke-${crypto.randomUUID()}`);
  return { filePath: path.join(defaultTempDir, safe), defaultTempDir };
}

interface FileWriteResult {
  size: number;
  created: boolean;
  overwritten: boolean;
  unknown: boolean;
  dirCreated: boolean;
  dirCreatedPath?: string;
  dirCleaned: boolean;
  tempDirCreated: boolean;
  tempDirCleaned: boolean;
  cleanupFailed: boolean;
  retainedTempArtifacts?: string[];
}

function fileWriteError(input: {
  code: "LOCAL_WRITE_SOURCE_FAILED" | "LOCAL_WRITE_DESTINATION_FAILED" | "LOCAL_WRITE_PARTIAL_FAILED" | "LOCAL_WRITE_POST_COMMIT_FAILED" | "LOCAL_WRITE_SIZE_EXCEEDED" | "LOCAL_WRITE_FAILED";
  phase: string;
  message: string | OutsideSentence;
  cause?: unknown;
  effectState: FileWriteEffectState;
  cleanupOutcome: CleanupOutcome;
}): CliError {
  // A retained artifact after cleanup failure is always a partial effect,
  // regardless of the original failure classification.
  const code = input.cleanupOutcome.kind === "retained" ? "LOCAL_WRITE_PARTIAL_FAILED" : input.code;
  const phase = input.cleanupOutcome.kind === "retained" ? "partial_cleanup" : input.phase;
  return cliError(code, input.message, {
    cause: input.cause,
    faultDomain: `file_write:${phase}`,
    effectState: input.effectState,
  });
}

/**
 * Construct a terminal file-write error before any filesystem effects exist.
 * Pre-effect failures have no artifact to clean up, so they do not need a
 * `CleanupOutcome`; using a separate helper guarantees that post-effect callers
 * cannot accidentally bypass the finalizer.
 */
function fileWriteErrorBeforeEffects(input: {
  code: "LOCAL_WRITE_FAILED" | "LOCAL_WRITE_SIZE_EXCEEDED";
  phase: string;
  message: string | OutsideSentence;
  cause?: unknown;
  effectState: FileWriteEffectState;
}): CliError {
  return cliError(input.code, input.message, {
    cause: input.cause,
    faultDomain: `file_write:${input.phase}`,
    effectState: input.effectState,
  });
}

/**
 * A deferred failure descriptor thrown inside `writeFileResponse` when a failure
 * occurs after filesystem effects exist. The terminal `CliError` must be built
 * only after `CleanupOutcome.finalize` has run and returned the final disk state.
 * This guarantees that the receipt reflects the actual outcome, not a snapshot
 * taken before cleanup.
 */
class FileWriteFailure extends Error {
  constructor(public readonly descriptor: {
    code: "LOCAL_WRITE_SIZE_EXCEEDED" | "LOCAL_WRITE_SOURCE_FAILED" | "LOCAL_WRITE_DESTINATION_FAILED" | "LOCAL_WRITE_FAILED";
    phase: string;
    message: string | OutsideSentence;
    cause?: unknown;
    bytesWritten?: number;
  }) {
    super(String(descriptor.message));
  }
}

class ByteLimitTransform extends Transform {
  private bytesReceived = 0;
  private limitExceeded = false;

  constructor(private readonly limit: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    this.bytesReceived += chunk.length;
    if (this.bytesReceived > this.limit) {
      this.limitExceeded = true;
      callback(new Error(`file response exceeds maximum allowed size of ${this.limit} bytes`));
      return;
    }
    callback(null, chunk);
  }

  get exceeded(): boolean {
    return this.limitExceeded;
  }
}

/**
 * Opaque cleanup outcome. The private constructor and nominal brand prevent
 * callers from fabricating a structural `{ kind: "cleaned" }` literal, and the
 * private `cleaned` factory ensures that a `kind=cleaned` value is only ever
 * produced as the witness of an actual cleanup operation performed by
 * `CleanupOutcome.finalize`. Terminal receipts must be constructed from a value
 * produced by the finalizer so the receipt reflects the actual disk state.
 */
export class CleanupOutcome {
  private readonly __cleanupOutcomeBrand = "CleanupOutcome";
  private constructor(
    public readonly kind: "cleaned" | "retained",
    public readonly path?: string,
  ) {}
  private static cleaned(): CleanupOutcome {
    return new CleanupOutcome("cleaned");
  }
  /**
   * Public factory for intentionally retained artifacts. This is safe to expose
   * because it always promotes the terminal receipt to PARTIAL and carries the
   * exact retained path; it cannot hide an artifact.
   */
  static retained(path: string): CleanupOutcome {
    return new CleanupOutcome("retained", path);
  }
  private static removeArtifact(artifactPath: string): string | null {
    try {
      fs.rmSync(artifactPath, { recursive: true, force: true });
      return null;
    } catch {
      return artifactPath;
    }
  }
  /**
   * The only public way to obtain a `kind=cleaned` outcome: perform the cleanup,
   * update the receipt, and return cleaned only if the artifact was actually
   * removed. A retained path is returned if cleanup fails.
   */
  static finalize(
    artifactPath: string,
    effect: FileWriteEffectState,
    options: {
      cleanedField: "dirCleaned" | "tempDirCleaned";
      bytesWritten?: number;
    },
  ): CleanupOutcome {
    if (options.bytesWritten !== undefined && effect.bytesWritten === undefined) {
      effect.bytesWritten = options.bytesWritten;
    }
    const retained = CleanupOutcome.removeArtifact(artifactPath);
    if (retained) {
      effect.cleanupFailed = true;
      effect.retainedTempArtifacts = [...(effect.retainedTempArtifacts ?? []), retained];
      return CleanupOutcome.retained(retained);
    }
    effect[options.cleanedField] = true;
    // The artifact is gone: remove it from retained-state bookkeeping. Retained
    // paths are terminal state, not append-only creation facts.
    effect.retainedTempArtifacts = effect.retainedTempArtifacts?.filter((p) => p !== artifactPath);
    if (options.cleanedField === "dirCleaned") {
      effect.retainedParentDirs = undefined;
    }
    return CleanupOutcome.cleaned();
  }
}

/**
 * A writable stream backed by an already-open file descriptor that counts bytes
 * actually written through successful `fs.write` callbacks. This is the
 * authoritative source for `bytesWritten`: it records destination-accepted
 * bytes, not upstream attempted bytes.
 *
 * The stream waits for all in-flight `fs.write` callbacks to settle before
 * closing the file descriptor. Callers must `await destination.settled()` after
 * a pipeline failure before reading `bytesWritten` or finalizing cleanup, so the
 * receipt reflects every byte that was actually accepted by the destination.
 */
class CountingFileWritable extends Writable {
  bytesWritten = 0;
  private fd: number;
  private fdClosed = false;
  private pendingWrites = 0;
  private closeCallback: ((error: Error | null) => void) | null = null;
  private closeError: Error | null = null;
  private settledResolve!: () => void;
  private settledPromise: Promise<void>;

  constructor(fd: number) {
    super();
    this.fd = fd;
    this.settledPromise = new Promise((resolve) => {
      this.settledResolve = resolve;
    });
  }

  /**
   * Resolves once all in-flight writes have settled and the file descriptor has
   * been closed. Safe to call multiple times.
   */
  settled(): Promise<void> {
    return this.settledPromise;
  }

  private writeChunk(chunk: Buffer, callback: (error?: Error | null) => void, offset = 0): void {
    this.pendingWrites++;
    fs.write(this.fd, chunk, offset, chunk.length - offset, null, (err, written) => {
      this.pendingWrites--;
      if (err) {
        callback(err);
      } else if (written === undefined || written <= 0) {
        // A zero-progress write would otherwise recurse forever on the same
        // offset. Treat it as a destination no-progress error.
        callback(new Error(`destination write made no progress (written=${written ?? "undefined"})`));
      } else {
        this.bytesWritten += written;
        if (offset + written < chunk.length) {
          this.writeChunk(chunk, callback, offset + written);
          return;
        }
        callback();
      }
      this.tryClose();
    });
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    // Defensive: do not accept new writes once destroy has been requested.
    if (this.closeCallback) {
      callback(new Error("CountingFileWritable is being destroyed"));
      return;
    }
    this.writeChunk(chunk, callback);
  }

  override _final(callback: (error?: Error | null) => void) {
    callback();
  }

  override _destroy(error: Error | null, callback: (error: Error | null) => void) {
    if (this.fdClosed) {
      callback(error);
      return;
    }
    this.closeCallback = callback;
    this.closeError = error;
    this.tryClose();
  }

  private tryClose(): void {
    if (!this.closeCallback || this.pendingWrites > 0 || this.fdClosed) {
      return;
    }
    this.fdClosed = true;
    fs.close(this.fd, (closeErr) => {
      const cb = this.closeCallback!;
      this.closeCallback = null;
      cb(this.closeError ?? closeErr);
      this.settledResolve();
    });
  }
}

async function writeFileResponse(input: {
  response: Response;
  filePath: string;
  defaultTempDir?: string;
  maxBytes: number;
}): Promise<FileWriteResult> {
  const target = path.resolve(input.filePath);
  const parentDir = path.dirname(target);
  const effect: FileWriteEffectState = {
    targetPath: target,
    targetCommitted: false,
    unknown: true,
    created: false,
    overwritten: false,
  };
  let tempDir: string | null = null;
  let tempFile: string | null = null;

  try {
    const body = input.response.body;
    if (!body) {
      throw fileWriteErrorBeforeEffects({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message: "service action returned an empty file response body",
        effectState: effect,
      });
    }

    // Guard: reject file responses whose declared size exceeds the cap before
    // creating any filesystem effects. Content-Length is advisory; the streaming
    // cap below is the authoritative limit.
    const contentLengthHeader = input.response.headers.get("content-length");
    const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(declaredLength) && declaredLength > input.maxBytes) {
      throw fileWriteErrorBeforeEffects({
        code: "LOCAL_WRITE_SIZE_EXCEEDED",
        phase: "size_limit",
        message: `file response declared size (${declaredLength} bytes) exceeds maximum allowed size (${input.maxBytes} bytes)`,
        effectState: effect,
      });
    }

    // Phase: prepare — create directories only after all zero-effect guards.
    let dirCreatedPath: string | undefined;
    if (input.defaultTempDir) {
      // Default temp dir must be private; it is part of the security contract.
      // The directory is created first, its effect is recorded immediately, and
      // only then do we attempt to enforce its mode. This ordering guarantees
      // that any cleanup after an enforcement failure sees the real path.
      try {
        createPrivateDirectory(input.defaultTempDir);
      } catch (error) {
        throw fileWriteErrorBeforeEffects({
          code: "LOCAL_WRITE_FAILED",
          phase: "prepare",
          message: outside`failed to create private temporary directory ${outsidePath(input.defaultTempDir)}: ${exceptionText(error)}`,
          cause: error,
          effectState: effect,
        });
      }
      dirCreatedPath = input.defaultTempDir;
      effect.dirCreated = true;
      effect.dirCreatedPath = dirCreatedPath;
      effect.retainedParentDirs = [dirCreatedPath];
      try {
        enforcePrivateDirectory(input.defaultTempDir);
      } catch (error) {
        const cleanupOutcome = CleanupOutcome.finalize(dirCreatedPath, effect, { cleanedField: "dirCleaned" });
        throw fileWriteError({
          code: "LOCAL_WRITE_FAILED",
          phase: "prepare",
          message: cleanupOutcome.kind === "retained"
            ? outside`created private temporary directory ${outsidePath(dirCreatedPath)} but could not enforce its mode or remove it: ${exceptionText(error)}`
            : outside`failed to enforce private mode for temporary directory ${outsidePath(dirCreatedPath)}: ${exceptionText(error)}`,
          cause: error,
          effectState: effect,
          cleanupOutcome,
        });
      }
    } else {
      // User-controlled parent directory: only create missing ancestors.
      let firstMissingAncestor: string | null = null;
      try {
        firstMissingAncestor = findFirstMissingAncestor(parentDir);
        dirCreatedPath = fs.mkdirSync(parentDir, { recursive: true }) ?? undefined;
      } catch (error) {
        if (firstMissingAncestor && fs.existsSync(firstMissingAncestor)) {
          // Recursive mkdir created at least one ancestor before failing. The
          // failure is therefore a partial effect, not a pre-effect error.
          effect.dirCreated = true;
          effect.dirCreatedPath = firstMissingAncestor;
          effect.retainedParentDirs = [firstMissingAncestor];
          throw fileWriteError({
            code: "LOCAL_WRITE_FAILED",
            phase: "prepare",
            message: outside`failed to create output directory ${outsidePath(parentDir)}: ${exceptionText(error)}`,
            cause: error,
            effectState: effect,
            cleanupOutcome: CleanupOutcome.retained(firstMissingAncestor),
          });
        }
        throw fileWriteErrorBeforeEffects({
          code: "LOCAL_WRITE_FAILED",
          phase: "prepare",
          message: outside`failed to create output directory ${outsidePath(parentDir)}: ${exceptionText(error)}`,
          cause: error,
          effectState: effect,
        });
      }
    }
    effect.dirCreated = dirCreatedPath !== undefined;
    effect.dirCreatedPath = dirCreatedPath;
    effect.retainedParentDirs = dirCreatedPath ? [dirCreatedPath] : undefined;

    // Create a private staging temp directory inside the parent so the final
    // rename is atomic and stays on the same filesystem.
    tempDir = path.join(parentDir, `.raft-invoke-write-${crypto.randomUUID()}`);
    try {
      createPrivateDirectory(tempDir);
    } catch (error) {
      // Only the system-owned default temp dir may be auto-cleaned on staging
      // failure. Explicit output ancestors are intentionally retained: we cannot
      // safely distinguish newly-created ancestors from pre-existing user data.
      if (dirCreatedPath && dirCreatedPath === input.defaultTempDir) {
        const cleanupOutcome = CleanupOutcome.finalize(dirCreatedPath, effect, { cleanedField: "dirCleaned" });
        throw fileWriteError({
          code: "LOCAL_WRITE_FAILED",
          phase: "prepare",
          message: cleanupOutcome.kind === "retained"
            ? outside`failed to create private temporary write directory in ${outsidePath(parentDir)} and could not clean up ${outsidePath(dirCreatedPath)}: ${exceptionText(error)}`
            : outside`failed to create private temporary write directory in ${outsidePath(parentDir)}: ${exceptionText(error)}`,
          cause: error,
          effectState: effect,
          cleanupOutcome,
        });
      }
      if (dirCreatedPath) {
        // An explicit output ancestor was created before staging failed; it is
        // user-controlled and intentionally retained.
        effect.dirCreated = true;
        effect.dirCreatedPath = dirCreatedPath;
        effect.retainedParentDirs = [dirCreatedPath];
        throw fileWriteError({
          code: "LOCAL_WRITE_FAILED",
          phase: "prepare",
          message: outside`failed to create private temporary write directory in ${outsidePath(parentDir)}: ${exceptionText(error)}`,
          cause: error,
          effectState: effect,
          cleanupOutcome: CleanupOutcome.retained(dirCreatedPath),
        });
      }
      // No filesystem artifact was created.
      throw fileWriteErrorBeforeEffects({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message: outside`failed to create private temporary write directory in ${outsidePath(parentDir)}: ${exceptionText(error)}`,
        cause: error,
        effectState: effect,
      });
    }
    effect.tempDirCreated = true;
    try {
      enforcePrivateDirectory(tempDir);
    } catch (error) {
      const failedTempDir = tempDir;
      const cleanupOutcome = CleanupOutcome.finalize(failedTempDir, effect, { cleanedField: "tempDirCleaned" });
      tempDir = null;
      throw fileWriteError({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message: cleanupOutcome.kind === "retained"
          ? outside`created temporary write directory ${outsidePath(failedTempDir)} but could not enforce its mode or remove it: ${exceptionText(error)}`
          : outside`failed to enforce private mode for temporary write directory ${outsidePath(failedTempDir)}: ${exceptionText(error)}`,
        cause: error,
        effectState: effect,
        cleanupOutcome,
      });
    }
    tempFile = path.join(tempDir, "payload");

    // Phase: stream — copy the response body into the private temp file.
    // We listen for errors on all sides so that source-read,
    // destination-write, and size-limit failures can be classified separately.
    let failedSide: "source" | "destination" | null = null;
    let sizeLimitExceeded = false;
    const source = Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
    source.on("error", () => {
      if (!failedSide) failedSide = "source";
    });
    const byteLimit = new ByteLimitTransform(input.maxBytes);
    byteLimit.on("error", () => {
      if (byteLimit.exceeded) {
        sizeLimitExceeded = true;
      }
    });

    let fd: number;
    try {
      fd = createPrivateFile(tempFile);
    } catch (error) {
      // Defer terminal error construction until after the staging temp directory
      // has been finalized. The temp directory was created before this step, so
      // a failed open still requires cleanup.
      throw new FileWriteFailure({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message: outside`failed to create private temporary file ${outsidePath(tempFile)}: ${exceptionText(error)}`,
        cause: error,
      });
    }
    effect.tempFileCreated = true;
    effect.tempFilePath = tempFile;
    try {
      enforcePrivateFile(fd, tempFile);
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure; the cleanup path below owns the final state.
      }
      const failedTempDir = tempDir;
      const cleanupOutcome = CleanupOutcome.finalize(failedTempDir, effect, { cleanedField: "tempDirCleaned" });
      tempDir = null;
      throw fileWriteError({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message: cleanupOutcome.kind === "retained"
          ? outside`created private temporary file ${outsidePath(tempFile)} but could not enforce its mode or remove it: ${exceptionText(error)}`
          : outside`failed to enforce private mode for temporary file ${outsidePath(tempFile)}: ${exceptionText(error)}`,
        cause: error,
        effectState: effect,
        cleanupOutcome,
      });
    }
    let destination: CountingFileWritable;
    try {
      destination = new CountingFileWritable(fd);
    } catch (error) {
      // Defer terminal error construction until the staging temp directory has
      // been finalized. The temp file was opened before this step, so a failed
      // stream setup still requires cleanup.
      throw new FileWriteFailure({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message: outside`failed to create destination stream for ${outsidePath(tempFile)}: ${exceptionText(error)}`,
        cause: error,
      });
    }
    destination.on("error", () => {
      if (!failedSide) failedSide = "destination";
    });

    try {
      await pipeline(source, byteLimit, destination);
    } catch (error) {
      // Wait for any in-flight destination writes to settle before reading the
      // counter; otherwise a teardown race could omit bytes whose callbacks
      // complete after `pipeline` rejects.
      await destination.settled();
      // Record bytes actually written by the destination stream; CountingFileWritable
      // counts only bytes that made it through a successful fs.write callback.
      const bytesWritten = destination.bytesWritten;
      if (sizeLimitExceeded) {
        throw new FileWriteFailure({
          code: "LOCAL_WRITE_SIZE_EXCEEDED",
          phase: "size_limit",
          message: `file response exceeds maximum allowed size of ${input.maxBytes} bytes`,
          cause: error,
          bytesWritten,
        });
      }
      const side = failedSide ?? "source";
      if (side === "source") {
        throw new FileWriteFailure({
          code: "LOCAL_WRITE_SOURCE_FAILED",
          phase: "source_read",
          message: outside`failed to read response body from service: ${exceptionText(error)}`,
          cause: error,
          bytesWritten,
        });
      }
      throw new FileWriteFailure({
        code: "LOCAL_WRITE_DESTINATION_FAILED",
        phase: "destination_write",
        message: outside`failed to write response body to temporary file: ${exceptionText(error)}`,
        cause: error,
        bytesWritten,
      });
    }

    // Phase: commit — atomically publish the completed temp file.
    try {
      fs.renameSync(tempFile, target);
      effect.targetCommitted = true;
    } catch (error) {
      // Defer terminal error construction until the staging temp directory has
      // been finalized; the temp file still exists after a failed rename.
      await destination.settled();
      throw new FileWriteFailure({
        code: "LOCAL_WRITE_FAILED",
        phase: "commit",
        message: outside`failed to commit downloaded file to ${outsidePath(target)}: ${exceptionText(error)}`,
        cause: error,
        bytesWritten: destination.bytesWritten,
      });
    }

    // The file is now committed. Best-effort cleanup of the empty staging
    // directory; failure is recorded as a partial effect but does not undo success.
    const committedTempDir = tempDir;
    const postCommitCleanupOutcome = CleanupOutcome.finalize(committedTempDir, effect, { cleanedField: "tempDirCleaned" });
    tempDir = null;
    tempFile = null;

    // Phase: receipt — derive the receipt from the committed file on disk.
    let stats: fs.Stats;
    try {
      stats = fs.statSync(target);
      effect.bytesWritten = stats.size;
    } catch (error) {
      throw fileWriteError({
        code: "LOCAL_WRITE_POST_COMMIT_FAILED",
        phase: "post_commit",
        message: outside`file was written to ${outsidePath(target)} but could not be verified: ${exceptionText(error)}`,
        cause: error,
        effectState: effect,
        cleanupOutcome: postCommitCleanupOutcome,
      });
    }

    return {
      size: stats.size,
      created: false,
      overwritten: false,
      unknown: true,
      dirCreated: effect.dirCreated ?? false,
      dirCreatedPath,
      dirCleaned: effect.dirCleaned ?? false,
      tempDirCreated: effect.tempDirCreated ?? false,
      tempDirCleaned: effect.tempDirCleaned ?? false,
      cleanupFailed: effect.cleanupFailed ?? false,
      retainedTempArtifacts: effect.retainedTempArtifacts,
    };
  } catch (error) {
    if (error instanceof FileWriteFailure) {
      // Roll back the uncommitted temp directory and construct the terminal
      // receipt only after the final disk state is known. Parent directories
      // created by mkdirSync are intentionally retained: we cannot safely
      // distinguish newly-created ancestors from pre-existing ones.
      if (tempDir) {
        const cleanupOutcome = CleanupOutcome.finalize(tempDir, effect, {
          cleanedField: "tempDirCleaned",
          bytesWritten: error.descriptor.bytesWritten,
        });
        const message = cleanupOutcome.kind === "retained"
          ? outside`failed during file write and could not clean up partial artifact: ${error.descriptor.message}`
          : error.descriptor.message;
        throw fileWriteError({
          code: error.descriptor.code,
          phase: error.descriptor.phase,
          message,
          cause: error.descriptor.cause,
          effectState: effect,
          cleanupOutcome,
        });
      }
      // No temporary artifact remains (any explicit output ancestor is
      // intentionally retained and already recorded in effect_state).
      throw cliError(error.descriptor.code, error.descriptor.message, {
        cause: error.descriptor.cause,
        faultDomain: `file_write:${error.descriptor.phase}`,
        effectState: effect,
      });
    }
    if (error instanceof CliError) throw error;
    // Unexpected errors after filesystem effects also need cleanup. The terminal
    // receipt must be built from the cleanup outcome, not from a pre-cleanup
    // snapshot.
    let bytesWritten: number | undefined;
    if (tempFile) {
      try {
        bytesWritten = fs.statSync(tempFile).size;
      } catch {
        // Ignore stat failure; receipt will show undefined bytesWritten.
      }
    }
    if (tempDir) {
      const cleanupOutcome = CleanupOutcome.finalize(tempDir, effect, {
        cleanedField: "tempDirCleaned",
        bytesWritten,
      });
      const message = cleanupOutcome.kind === "retained"
        ? outside`failed during file write and could not clean up partial artifact: ${exceptionText(error)}`
        : outside`failed to write response to ${outsidePath(target)}: ${exceptionText(error)}`;
      throw fileWriteError({
        code: "LOCAL_WRITE_FAILED",
        phase: "prepare",
        message,
        cause: error,
        effectState: effect,
        cleanupOutcome,
      });
    }
    // No temporary artifact remains.
    throw cliError("LOCAL_WRITE_FAILED", outside`failed to write response to ${outsidePath(target)}: ${exceptionText(error)}`, {
      cause: error,
      faultDomain: "file_write:prepare",
      effectState: effect,
    });
  }
}

async function invokeHttpAction(input: {
  url: URL;
  action: AgentManifestActionV0;
  payload: Record<string, unknown>;
  cookies: SessionCookie[];
  service: RegisteredIntegrationService;
  env: NodeJS.ProcessEnv;
  output?: string;
  /** `raft integration exec` only: send CHILD_ENV_RESULT_HEADER (childEnvContract.ts). */
  childEnv?: boolean;
}): Promise<ActionResult> {
  const url = new URL(input.url);
  const cookie = cookieHeaderForUrl(input.cookies, url);
  if (!cookie) {
    throw cliError(
      undefined,
      "service callback handoff did not set a session cookie usable for the action URL; ensure the cookie host and Path cover the action endpoint",
    );
  }
  const isFileResponse = input.action.response?.type === "file";
  const declaredContentType = input.action.response?.contentType;
  const payload = payloadWithoutEndpointPathParams(input.action.endpoint.path, input.payload);
  const headers: Record<string, string> = {
    accept: isFileResponse
      ? (declaredContentType ? `${declaredContentType},*/*` : "*/*")
      : "application/json,text/plain,*/*",
    cookie,
  };
  if (input.childEnv) headers[CHILD_ENV_RESULT_HEADER.name] = CHILD_ENV_RESULT_HEADER.value;
  const init: RequestInit = {
    method: input.action.endpoint.method,
    headers,
    redirect: "manual",
  };

  if (input.action.endpoint.method === "GET") {
    appendPayloadAsQuery(url, payload);
  } else {
    appendResourceLocatorQuery({ url, action: input.action, payload });
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(payload);
  }

  let response: Response;
  try {
    // The manifest's address rule, pinned, no redirects (manifestRoute.ts).
    response = await fetchAppHost(url, init, input.env, input.service);
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw appHostRedirectError(response.status, response.headers.get("location"), url);
    }
  } catch (cause) {
    if (cause instanceof AgentManifestPolicyError) {
      throw cliError(undefined, cause.message, {
        cause,
        layer: "integration_action_policy",
        faultDomain: "integration_action_policy",
        retryable: false,
        suggestedNextAction: cause.nextAction ?? "Ask the service owner to serve the action at its final URL.",
      });
    }
    if (!(cause instanceof CanonicalFetchTransportError)) throw cause;
    const diagnostics = cause.diagnostics;
    // The cause code is the `.code` of an exception.
    const causeSuffix = diagnostics.causeCode ? `/${oneLineValue(diagnostics.causeCode)}` : "";
    throw cliError(
      undefined,
      `service action transport failed before a response (${diagnostics.causeClass}${causeSuffix} at ${diagnostics.url})`,
      {
        cause,
        layer: "integration_action_transport",
        faultDomain: "integration_action_transport",
        retryable: true,
        suggestedNextAction: "Retry the action after the reported integration route is reachable.",
        details: {
          actual_url: diagnostics.url,
          cause_class: diagnostics.causeClass,
          cause_code: diagnostics.causeCode ?? null,
        },
      },
    );
  }
  const contentType = response.headers.get("content-type");

  if (isFileResponse) {
    if (!response.ok) {
      const rawBody = await response.text().catch(() => "");
      throw actionFailureError(response.status, parsedJsonBody(rawBody), formatActionErrorBody(rawBody), input.service.clientId);
    }
    const { filePath, defaultTempDir } = resolveDownloadPath({
      action: input.action,
      output: input.output,
      contentDisposition: response.headers.get("content-disposition"),
      contentType,
    });
    const manifestMaxBytes = input.action.response?.maxBytes;
    const maxBytes = Math.min(
      manifestMaxBytes ?? DEFAULT_MAX_FILE_RESPONSE_BYTES,
      ABSOLUTE_MAX_FILE_RESPONSE_BYTES,
    );
    const writeResult = await writeFileResponse({ response, filePath, defaultTempDir, maxBytes });
    return {
      kind: "file",
      status: response.status,
      filePath,
      contentType,
      size: writeResult.size,
      created: writeResult.created,
      overwritten: writeResult.overwritten,
      unknown: writeResult.unknown,
      dirCreated: writeResult.dirCreated,
      dirCreatedPath: writeResult.dirCreatedPath,
      dirCleaned: writeResult.dirCleaned,
      tempDirCreated: writeResult.tempDirCreated,
      tempDirCleaned: writeResult.tempDirCleaned,
      cleanupFailed: writeResult.cleanupFailed,
      retainedTempArtifacts: writeResult.retainedTempArtifacts,
    };
  }

  if (isJsonContentType(contentType ?? "")) {
    const rawBody = await response.text();
    let value: unknown;
    try {
      value = JSON.parse(rawBody);
    } catch {
      if (!response.ok) {
        throw cliError(
          undefined,
          actionFailureMessage(response.status, formatActionErrorBody(rawBody)),
        );
      }
      throw cliError("INVALID_JSON_RESPONSE", `service action returned invalid JSON (HTTP ${response.status})`);
    }
    if (!response.ok) {
      throw actionFailureError(response.status, value, formatJsonActionErrorBody(value), input.service.clientId);
    }
    return { kind: "json", status: response.status, value };
  }

  const value = await response.text();
  if (!response.ok) {
    throw actionFailureError(response.status, parsedJsonBody(value), formatActionErrorBody(value), input.service.clientId);
  }
  return { kind: "text", status: response.status, value };
}

function buildIntegrationActionListData(input: {
  service: RegisteredIntegrationService;
  /** `data.service`: see answeredServiceId. */
  answeredService: string;
  manifest: AgentManifestV0;
  observation: ManifestObservation;
}): IntegrationActionListData {
  return {
    service: input.answeredService,
    manifestUrl: input.service.agentManifestUrl,
    status: input.observation.status,
    surface: input.observation.surface,
    manifestObservation: input.observation,
    actions: input.manifest.actions ?? [],
  };
}

/** A leaf of the v0 action list: a string quoted on one line (a manifest's free text holds any line separator), anything else as JSON. */
function formatStructuredLeaf(value: unknown): string {
  return typeof value === "string" ? quoteAgentOneLineText(value) : JSON.stringify(value);
}

function formatStructuredValue(value: unknown, indent = 0): string[] {
  const prefix = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix}[]`];
    return value.flatMap((item) => {
      const rendered = formatStructuredValue(item, indent + 2);
      return [
        `${prefix}-${rendered[0]?.slice(indent + 2) ? ` ${rendered[0].slice(indent + 2)}` : ""}`,
        ...rendered.slice(1),
      ];
    });
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length === 0) return [`${prefix}{}`];
    return entries.flatMap(([key, item]) => {
      if (item === null || typeof item !== "object") {
        return [`${prefix}${key}: ${formatStructuredLeaf(item)}`];
      }
      return [`${prefix}${key}:`, ...formatStructuredValue(item, indent + 2)];
    });
  }
  return [`${prefix}${formatStructuredLeaf(value)}`];
}

function formatActions(data: IntegrationActionListData): string {
  const lines = formatStructuredValue(data);
  for (const action of data.actions) {
    if (
      action.endpoint.method !== "GET"
      && Object.hasOwn(action.parameters ?? {}, "id")
      && !/\{id\}/.test(action.endpoint.path)
    ) {
      lines.push(`note (${action.name}): id is treated as the resource locator and is also sent as query ?id=; JSON body is preserved`);
    }
    if (action.result) {
      lines.push(unknownActionResult(action.result)
        ? `note (${action.name}): result ${action.result} is not known to this CLI; update the Raft CLI to call it`
        : `note (${action.name}): result ${action.result}; run it with raft integration exec`);
    }
  }
  if (data.actions.length > 0) {
    lines.push(`next: raft integration invoke --service ${JSON.stringify(data.service)} --action ${JSON.stringify(data.actions[0]?.name ?? "<name>")}`);
  }
  return lines.join("\n");
}

function formatV1Actions(input: {
  service: RegisteredIntegrationService;
  manifestUrl: string;
  manifest: AgentManifestV1;
  observation: ManifestObservation;
  actorId: string;
  sessionPresent: boolean;
}): string {
  const lines = [
    `Actions for ${foldAgentOneLineText(input.service.name)}`,
    `service: ${oneLineValue(input.service.clientId)}`,
    `manifest: ${foldAgentOneLineText(input.manifestUrl)}`,
    "schema: raft-agent-manifest.v1",
    `manifest status: ${input.observation.status}`,
    `action surface: ${humanSurface(input.observation.surface)}`,
    `observed at: ${input.observation.observed_at}`,
    `source: ${input.observation.source}`,
  ];
  if (input.manifest.execution.mode === "local_cli") {
    lines.push("- none");
    lines.push("readiness: local_cli_design_blocked");
    lines.push("next: use the documented Web surface; local command execution and credential materialization are unavailable");
    return lines.join("\n");
  }
  if (input.manifest.actions.length === 0) {
    lines.push("- none");
    lines.push("readiness: zero_action_manifest");
    lines.push("next: use the app on the Web; this valid manifest declares no agent-callable actions");
    return lines.join("\n");
  }
  for (const action of input.manifest.actions) {
    const readiness = buildIntegrationReadinessV1({
      actorId: input.actorId,
      observation: input.observation,
      manifest: input.manifest,
      actionName: action.name,
      sessionPresent: input.sessionPresent,
    });
    lines.push(`- ${action.name}`);
    // The path is shown as the manifest has it (its own spaces kept); the validator refuses a line
    // separator in one, and the renderer does not depend on that.
    lines.push(`  endpoint: ${action.endpoint.method} ${replaceAgentLineBreaks(action.endpoint.path, " ")}`);
    if (action.description) lines.push(`  description: ${foldAgentOneLineText(action.description)}`);
    lines.push(`  params: ${foldAgentOneLineText(declaredV1ParamSummary(action))}`);
    lines.push(`  effect: ${action.effect}`);
    lines.push(`  idempotency: ${action.idempotency.mode}`);
    lines.push(`  readback: ${action.readback.mode}`);
    lines.push(`  rollback: ${action.rollback.mode}`);
    if (action.result) {
      lines.push(unknownActionResult(action.result)
        ? `  result: ${action.result} (not known to this CLI; update the Raft CLI to call it)`
        : `  result: ${action.result} (run it with raft integration exec)`);
    }
    lines.push(`  readiness: ${readiness.overall}`);
    lines.push(`  authority: ${readiness.authority.status}`);
  }
  lines.push(`next: raft integration invoke --service ${quoteAgentOneLineText(input.service.clientId)} --action ${JSON.stringify(input.manifest.actions[0]?.name ?? "<name>")}`);
  return lines.join("\n");
}

function formatMissingManifestActions(input: {
  service: RegisteredIntegrationService;
  observation: ManifestObservation;
}): string {
  return [
    `Actions for ${foldAgentOneLineText(input.service.name)}`,
    `service: ${oneLineValue(input.service.clientId)}`,
    `manifest: ${foldAgentOneLineText(input.observation.manifest_url ?? "-")}`,
    `manifest status: ${input.observation.status}`,
    `action surface: ${humanSurface(input.observation.surface)}`,
    `observed at: ${input.observation.observed_at}`,
    `source: ${input.observation.source}`,
    `evidence ceiling: ${input.observation.evidence_ceiling}`,
    "- none",
    `next: ${input.observation.next_action}`,
  ].join("\n");
}

function pickViewerUrl(value: unknown): string | null {
  return value && typeof value === "object" && typeof (value as { viewerUrl?: unknown }).viewerUrl === "string"
    ? (value as { viewerUrl: string }).viewerUrl
    : null;
}

function formatActionResult(input: {
  service: RegisteredIntegrationService;
  action: AgentManifestActionV0;
  result: ActionResult;
}): string {
  const reply = input.result.kind === "json" ? appReplyText(input.result.value) : null;
  if (reply && input.result.kind === "json") {
    // The App said what happened in its own words: those, not its JSON (`--json` has it all).
    const lines = [
      `Action invoked: ${input.action.name} (${oneLineValue(input.service.clientId)}, HTTP ${input.result.status})`,
      ...formatAppReplyTextBlock(reply),
    ];
    const viewerUrl = pickViewerUrl(input.result.value);
    if (viewerUrl) lines.push(`viewer URL: ${foldAgentOneLineText(viewerUrl)}`);
    return lines.join("\n");
  }
  const lines = [
    `Action invoked: ${input.action.name}`,
    `service: ${oneLineValue(input.service.clientId)}`,
    `status: HTTP ${input.result.status}`,
  ];
  if (input.result.kind === "file") {
    lines.push(`file: ${input.result.filePath}`);
    // The App's header, on one line.
    lines.push(`content type: ${input.result.contentType ? foldAgentOneLineText(input.result.contentType) : "-"}`);
    lines.push(`size: ${input.result.size} bytes`);
    const effect = input.result.unknown
      ? "unknown"
      : input.result.overwritten
      ? "overwrote"
      : "created";
    lines.push(`effect: ${effect}`);
    if (input.result.dirCreated) {
      const dirStatus = input.result.dirCleaned ? "created and cleaned" : "created";
      lines.push(`directory: ${dirStatus}${input.result.dirCreatedPath ? ` (${input.result.dirCreatedPath})` : ""}`);
    }
    const tempStatus = input.result.cleanupFailed
      ? "cleanup failed"
      : input.result.tempDirCleaned
      ? "cleaned"
      : input.result.tempDirCreated
      ? "retained"
      : null;
    if (tempStatus) {
      const retained = input.result.retainedTempArtifacts?.[0];
      lines.push(`temp directory: ${tempStatus}${retained ? ` (${retained})` : ""}`);
    }
    return lines.join("\n");
  }
  // The answer is the App's: every line of it behind the body prefix (formatAppResultLines).
  if (input.result.kind === "json") {
    const viewerUrl = pickViewerUrl(input.result.value);
    if (viewerUrl) lines.push(`viewer URL: ${foldAgentOneLineText(viewerUrl)}`);
    lines.push(...formatAppResultLines(JSON.stringify(input.result.value, null, 2)));
  } else if (input.result.value) {
    lines.push(...formatAppResultLines(input.result.value));
  }
  return lines.join("\n");
}

export function approvalRequiredNextAction(input: {
  service: RegisteredIntegrationService;
  login: IntegrationLoginResponse;
  requestedTarget?: string;
}): OutsideSentence {
  // The Server's ids, inside a next step: placed as outside values, so the text envelope shows each on one line.
  const requestId = outsideOneLine(input.login.approval?.requestId ?? input.login.requestId ?? "-");
  const target = input.login.approval?.target ?? input.requestedTarget?.trim() ?? null;
  const cardId = input.login.approval?.actionCardMessageId ?? null;
  const actionCardMessageId = cardId === null ? null : outsideOneLine(cardId);
  // A target that holds a line break is `?` in the sentence (raftOneLineValue) and stands in no command: the placeholder does.
  const loginTarget = target !== null && !raftHoldsLineBreak(target) ? target : "<current-channel-or-thread>";
  const loginCommand = `raft integration login --service ${quoteAgentOneLineText(input.service.clientId)} --target ${JSON.stringify(loginTarget)}`;

  if (actionCardMessageId) {
    return joinOutside([
      outside`Approval request ${requestId} was posted to ${raftOneLineValue(target ?? "-")} as card ${actionCardMessageId}.`,
      "Ask a server owner/admin to approve the card; when they do, a reply in the card's thread @mentions you; then rerun the same integration invoke command.",
      `If the approval card must be posted again, run \`${loginCommand}\`.`,
    ], " ");
  }

  return joinOutside([
    outside`Approval request ${requestId} exists, but no approval card was posted.`,
    `Run \`${loginCommand}\` to post the owner/admin approval card in the current conversation,`,
    "then ask a server owner/admin to approve it and rerun the same integration invoke command.",
  ], " ");
}

function manifestObservationErrorMessage(observation: ManifestObservation): string {
  const details = [observation.detail];
  if (observation.http_status !== undefined && !observation.detail?.includes(`HTTP ${observation.http_status}`)) {
    details.push(`HTTP ${observation.http_status}`);
  }
  if (observation.content_type) details.push(`content-type ${observation.content_type}`);
  if (observation.schema_path) details.push(`schema path ${observation.schema_path}`);
  if (observation.retry_after !== undefined) details.push(`retry-after ${observation.retry_after ?? "unknown"}`);
  return details.filter(Boolean).join("; ") || `manifest observation failed with status ${observation.status}`;
}

function manifestObservationErrorCode(observation: ManifestObservation): string {
  switch (observation.status) {
    case "missing":
    case "not_configured":
      return "INTEGRATION_MANIFEST_MISSING";
    case "invalid":
      return "INTEGRATION_MANIFEST_INVALID";
    case "unavailable":
      return "INTEGRATION_MANIFEST_UNAVAILABLE";
    case "unreachable":
      return "INTEGRATION_MANIFEST_UNREACHABLE";
    case "unchecked":
      return "INTEGRATION_MANIFEST_UNCHECKED";
    case "valid":
      return "INTERNAL_BUG";
  }
}

function raiseIntegrationV1Error(error: IntegrationV1Error, json: boolean | undefined): never {
  error.outputMode = json ? "json" : "text";
  throw error;
}

function setCliErrorOutputMode(error: unknown, json: boolean | undefined): void {
  if (error instanceof CliError && error.outputMode === undefined) {
    error.outputMode = json ? "json" : "text";
  }
}

async function fetchManifestForInvoke(input: {
  probe: ManifestProbeResult;
}): Promise<AgentManifest> {
  const result = input.probe;
  if (result.observation.status === "valid" && result.manifest) {
    return result.manifest;
  }
  throw cliError(
    listedCliErrorCode(manifestObservationErrorCode(result.observation)),
    manifestObservationErrorMessage(result.observation),
    {
      cause: result.error,
      layer: result.observation.fault_domain ?? "manifest_observation",
      retryable: result.observation.retryable,
      suggestedNextAction: result.observation.next_action,
      details: {
        manifest_url: result.observation.manifest_url,
        actual_url: result.observation.actual_url ?? null,
        cause_class: result.observation.cause_class ?? null,
        cause_code: result.observation.cause_code ?? null,
        http_status: result.observation.http_status ?? null,
      },
    },
  );
}

function assertPreflightOptions(opts: InvokeOptions): void {
  if (!opts.preflight) return;
  if (opts.listActions) {
    throw cliError("INVALID_ARG", "--preflight cannot be combined with --list-actions");
  }
  const disallowed = [
    opts.param?.length ? "--param" : null,
    opts.dataJson !== undefined ? "--data-json" : null,
    opts.dataFile !== undefined ? "--data-file" : null,
    opts.scope?.length ? "--scope" : null,
    opts.target !== undefined ? "--target" : null,
    opts.retryInvocation !== undefined ? "--retry-invocation" : null,
    opts.output !== undefined ? "--output" : null,
  ].filter((value): value is string => Boolean(value));
  if (disallowed.length > 0) {
    throw cliError(
      "INVALID_ARG",
      `--preflight accepts only --service, --action, and --json; remove ${disallowed.join(", ")}`,
    );
  }
}

function actionSessionProbeUrlV1(input: {
  service: RegisteredIntegrationService;
  manifest: AgentManifestV1;
  action: AgentManifestActionV1;
}): URL {
  const base = resolveRegisteredActionBaseUrl(input);
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  const endpointPath = input.action.endpoint.path.replace(/\{[A-Za-z][A-Za-z0-9_]*\}/g, "preflight");
  const url = new URL(base);
  url.pathname = `${basePath}${endpointPath}`;
  url.search = "";
  url.hash = "";
  return url;
}

function actionContractInvalidV1Error(input: {
  service: RegisteredIntegrationService;
  action: AgentManifestActionV1;
  error: unknown;
}): IntegrationV1Error {
  return new IntegrationV1Error({
    schema: "raft-integration-error.v1",
    code: "INTEGRATION_ACTION_CONTRACT_INVALID",
    message: input.error instanceof Error
      ? input.error.message.slice(0, 512)
      : "The action contract cannot be bound to the registered service.",
    service_id: input.service.clientId,
    action: input.action.name,
    effect: input.action.effect,
    fault_domain: "manifest_policy",
    retryable: false,
    evidence: {
      manifest: "valid",
      auth: "unknown",
      authority: "unknown",
      transport: "not_attempted",
      response_schema: "not_run",
      readback: "not_run",
    },
    schema_path: null,
    http_status: null,
    request_id: null,
    next_action: "Ask the service owner to correct the registered manifest action contract.",
  });
}

function authNotReadyV1Error(input: {
  service: RegisteredIntegrationService;
  action: AgentManifestActionV1;
}): IntegrationV1Error {
  return new IntegrationV1Error({
    schema: "raft-integration-error.v1",
    code: "INTEGRATION_AUTH_NOT_READY",
    message: "No existing agent session is bound to this service action.",
    service_id: input.service.clientId,
    action: input.action.name,
    effect: input.action.effect,
    fault_domain: "auth",
    retryable: false,
    evidence: {
      manifest: "valid",
      auth: "not_ready",
      authority: "unknown",
      transport: "not_attempted",
      response_schema: "not_run",
      readback: "not_run",
    },
    schema_path: null,
    http_status: null,
    request_id: null,
    next_action: `Run \`raft integration login --service ${quoteAgentOneLineText(input.service.clientId)}\` before invoking this action.`,
  });
}

function actionPreflightDataV1(input: {
  service: RegisteredIntegrationService;
  action: AgentManifestActionV1;
  observation: ManifestObservation;
}) {
  return {
    schema: "raft-integration-invoke-preflight.v1" as const,
    service_id: input.service.clientId,
    manifest: {
      status: "valid" as const,
      observed_at: input.observation.observed_at,
      source: input.observation.source,
    },
    action: {
      name: input.action.name,
      effect: input.action.effect,
      contract_status: "valid" as const,
    },
    auth: { status: "session_bound" as const },
    invoke: { status: "attemptable_unverified" as const },
    transport: { status: "not_attempted" as const },
  };
}

function formatActionPreflightV1(data: ReturnType<typeof actionPreflightDataV1>): string {
  return [
    `Preflight: ${data.invoke.status}`,
    `service: ${oneLineValue(data.service_id)}`,
    `manifest: ${data.manifest.status}`,
    `action: ${data.action.name}`,
    `effect: ${data.action.effect}`,
    `contract: ${data.action.contract_status}`,
    `auth: ${data.auth.status}`,
    `transport: ${data.transport.status}`,
    `observed at: ${data.manifest.observed_at}`,
    `source: ${data.manifest.source}`,
  ].join("\n");
}

type IntegrationApi = ReturnType<typeof createAgentApiSurfaceClient>;

/**
 * The id `--json` answers in `data.service`. When `--service` named the App by
 * one of its old ids (a renamed App, RFC 084), the id as the caller wrote it,
 * so a client that checks "the answered service is the one I asked for" keeps
 * working after a rename. Otherwise, and for a name, the App's current client
 * id. Text output and next-step commands always show the current id.
 *
 * The CLI can't tell an old id from an id-shaped name the server matched (the
 * listed name may be the Server-confirmed one); either way the echoed value is
 * one the server resolved to this same App, never another.
 */
export function answeredServiceId(service: Pick<RegisteredIntegrationService, "id" | "clientId" | "name">, serviceQuery: string): string {
  const asked = serviceQuery.trim();
  const lower = asked.toLowerCase();
  if (asked === service.id || lower === service.clientId.toLowerCase()) return service.clientId;
  if (lower === service.name.trim().toLowerCase() || !OLD_CLIENT_ID_SHAPE.test(lower)) return service.clientId;
  return asked;
}

/** The shape of a client id (server oauthClientKeys CLIENT_KEY_REGEX, lowercased). */
const OLD_CLIENT_ID_SHAPE = /^[a-z][a-z0-9-]{2,63}$/;

/** The registered service an invoke names: listed id or client id first, then the server's answer for an old id or a name. */
async function resolveInvokeService(api: IntegrationApi, serviceQuery: string): Promise<RegisteredIntegrationService> {
  const listRes = await api.integrations.list();
  if (!listRes.ok || !listRes.data) {
    throw apiFailureError(listRes, undefined);
  }

  // A listed id or client id needs no second call; for an old id or a name the server decides.
  let service = findListedIntegrationService(listRes.data.services, serviceQuery);
  if (!service) {
    const asked = await api.integrations.list({ service: serviceQuery });
    service = findIntegrationService(asked.ok && asked.data ? asked.data : listRes.data, serviceQuery);
  }
  if (!service) {
    const mcpApp = findMcpAppForService(listRes.data, serviceQuery);
    if (mcpApp) throw cliError(undefined, mcpAppIsNotAgentLoginMessage(mcpApp, "invoke"));
    throw cliError("INTEGRATION_NOT_FOUND", `No registered integration matched ${serviceQuery}`);
  }
  return service;
}

/** What `invoke` and `exec` pass on to the action, as a next step repeats it. */
type ActionCallOptions = Pick<InvokeOptions, "param" | "dataJson" | "dataFile" | "scope" | "target">;

function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** The same call through the other command, as one line to run. */
function actionCommandLine(verb: "invoke" | "exec", serviceId: string, actionName: string, opts: ActionCallOptions): string {
  const words = ["raft", "integration", verb, "--service", shellWord(serviceId), "--action", shellWord(actionName)];
  for (const param of opts.param ?? []) words.push("--param", shellWord(param));
  if (opts.dataJson !== undefined) words.push("--data-json", shellWord(opts.dataJson));
  if (opts.dataFile !== undefined) words.push("--data-file", shellWord(opts.dataFile));
  for (const scope of opts.scope ?? []) words.push("--scope", shellWord(scope));
  if (opts.target !== undefined) words.push("--target", shellWord(opts.target));
  if (verb === "exec") words.push("--", "<command>", "[args...]");
  return foldAgentOneLineText(words.join(" "));
}

/**
 * Refuse an action whose declared `result` does not fit the command, before
 * any login or request: `invoke` never calls a child_env action (its answer
 * is credentials meant only for a child process), `exec` calls nothing else,
 * and neither calls an action whose result kind this CLI does not know (it
 * may return secrets too), nor a write whose readback calls one.
 */
function assertActionResultFits(input: {
  command: "invoke" | "exec";
  service: RegisteredIntegrationService;
  action:
    | { kind: "v0"; value: AgentManifestActionV0 }
    | { kind: "v1"; value: AgentManifestActionV1; manifest: AgentManifestV1 };
  opts: ActionCallOptions;
  json?: boolean;
  /** As invokeAppAction's hidePayload: the next step never carries the payload. */
  hidePayload?: { nextStep?: string };
}): void {
  const action = input.action.value;
  const name = action.name;
  const hidden = input.hidePayload;
  const commandOpts: ActionCallOptions = hidden ? {} : input.opts;
  const refuse = (message: string, nextAction: string, unknownResult: boolean): never => {
    if (input.action.kind === "v1") {
      raiseIntegrationV1Error(
        actionResultMismatchV1Error({ serviceId: input.service.clientId, action: input.action.value, unknownResult, message, nextAction }),
        input.json,
      );
    }
    const error = cliError(undefined, message, { suggestedNextAction: nextAction });
    setCliErrorOutputMode(error, input.json);
    throw error;
  };
  const updateCli = "Update the Raft CLI (on a Raft Computer, update the Computer, which bundles it), then run the same command again.";
  const unknown = unknownActionResult(action.result);
  if (unknown) {
    refuse(`${name} returns \`${unknown}\`, which this CLI doesn't know, so it does not call it; nothing was sent`, updateCli, true);
  }
  if (input.action.kind === "v1" && input.action.value.readback.mode === "action") {
    const readbackName = input.action.value.readback.action;
    const readback = input.action.manifest.actions.find((candidate) => candidate.name === readbackName);
    const readbackUnknown = unknownActionResult(readback?.result);
    if (readbackUnknown) {
      refuse(`${name} reads back through ${readbackName}, which returns \`${readbackUnknown}\`, a kind this CLI doesn't know, so it does not call it; nothing was sent`, updateCli, true);
    }
  }
  const childEnv = action.result === ACTION_RESULT_CHILD_ENV;
  if (childEnv === (input.command === "exec")) return;
  if (childEnv) {
    refuse(
      `${name} answers with env for a child process (result: child_env), so raft integration invoke does not call it; nothing was sent`,
      hidden?.nextStep
        ?? `Run \`${actionCommandLine("exec", input.service.clientId, name, commandOpts)}\`: it puts the env only in <command>'s environment and keeps the values out of output.`,
      false,
    );
  }
  refuse(
    `${name} is not a child_env action, so raft integration exec does not call it; nothing was sent`,
    hidden?.nextStep ?? `Run \`${actionCommandLine("invoke", input.service.clientId, name, commandOpts)}\`.`,
    false,
  );
}

interface ResolvedActionInvokeInput {
  cmdCtx: CommandContext;
  agentContext: AgentContext;
  api: IntegrationApi;
  service: RegisteredIntegrationService;
  payload: Record<string, unknown>;
  scope?: string[];
  target?: string;
  json?: boolean;
  /** `raft integration exec`: the action is a child_env one and gets its request header. */
  childEnv?: boolean;
}

/** A manifest v1 action: contract preflight, stored session or Agent Login, then the call. */
async function invokeResolvedV1Action(input: ResolvedActionInvokeInput & {
  manifest: AgentManifestV1;
  action: AgentManifestActionV1;
  retryInvocation?: string;
}) {
  const { agentContext, api, service, manifest, action, payload } = input;
  try {
    preflightManifestActionV1({
      actorContext: agentContext,
      service,
      manifest,
      action,
      payload,
    });
  } catch (error) {
    if (error instanceof IntegrationV1Error) raiseIntegrationV1Error(error, input.json);
    throw error;
  }
  const storedSession = await loadVerifiedIntegrationSession({ service, agentContext, env: input.cmdCtx.env, api });
  const requestedScopes = normalizeScopes(input.scope);
  let cookies = requestedScopes || input.target ? null : storedSession?.cookies ?? null;
  if (!cookies) {
    const loginScopes = normalizeScopes([
      ...(input.scope ?? []),
      ...action.authority.required_scopes,
    ]);
    const flow = await loginWithAgentProof({ api, context: agentContext, env: input.cmdCtx.env, body: {
      service: service.clientId,
      scopes: loginScopes,
      target: input.target?.trim() || undefined,
    } });
    const loginRes = flow.result;
    if (!loginRes.ok || !loginRes.data) {
      const error = new IntegrationV1Error({
        schema: "raft-integration-error.v1",
        code: loginRes.errorCode ?? (loginRes.status >= 500 ? "SERVER_5XX" : "INTEGRATION_AUTH_NOT_READY"),
        message: loginRes.error ?? `Agent Login failed with HTTP ${loginRes.status}.`,
        service_id: service.clientId,
        action: action.name,
        effect: action.effect,
        fault_domain: "auth",
        retryable: loginRes.status >= 500,
        evidence: {
          manifest: "valid",
          auth: "not_ready",
          authority: "unknown",
          transport: "not_attempted",
          response_schema: "not_run",
          readback: "not_run",
        },
        schema_path: null,
        http_status: loginRes.status,
        request_id: null,
        next_action: `Run \`raft integration login --service ${quoteAgentOneLineText(service.clientId)}\` and retry.`,
      });
      raiseIntegrationV1Error(error, input.json);
    }
    agentHandoffProtocol(loginRes.data.agentHandoffProtocol);
    if (loginRes.data.status === "approval_required") {
      const error = new IntegrationV1Error({
        schema: "raft-integration-error.v1",
        code: "INTEGRATION_AUTH_NOT_READY",
        message: "Human approval is required before invoking this integration action.",
        service_id: service.clientId,
        action: action.name,
        effect: action.effect,
        fault_domain: "auth",
        retryable: false,
        evidence: {
          manifest: "valid",
          auth: "not_ready",
          authority: "unknown",
          transport: "not_attempted",
          response_schema: "not_run",
          readback: "not_run",
        },
        schema_path: null,
        http_status: null,
        request_id: loginRes.data.approval?.requestId ?? loginRes.data.requestId ?? null,
        next_action: approvalRequiredNextAction({
          service,
          login: loginRes.data,
          requestedTarget: input.target,
        }).raw,
      });
      raiseIntegrationV1Error(error, input.json);
    }
    const session = await ensureIntegrationServiceSession({
      login: loginRes.data,
      service,
      agentContext,
      env: input.cmdCtx.env,
      api,
      verifier: flow.verifier,
      refresh: true,
    }).finally(() => { if (loginRes.data?.agentHandoffProtocol === "v1") flow.clear(); });
    cookies = session.cookies;
  }

  let result;
  try {
    result = await invokeManifestActionV1({
      actorContext: agentContext,
      env: input.cmdCtx.env,
      service,
      manifest,
      action,
      payload,
      cookies,
      retryInvocationId: input.retryInvocation?.trim() || undefined,
      childEnv: input.childEnv,
    });
  } catch (error) {
    if (error instanceof IntegrationV1Error) raiseIntegrationV1Error(error, input.json);
    throw error;
  }
  return result;
}

/** A manifest v0 action: required params, stored session or Agent Login, then the HTTP call. */
async function invokeResolvedV0Action(input: ResolvedActionInvokeInput & {
  manifest: AgentManifestV0;
  action: AgentManifestActionV0;
  output?: string;
}): Promise<ActionResult> {
  const { agentContext, api, service, manifest, action, payload } = input;
  validateRequiredParams(action, payload);
  const scopes = normalizeScopes(input.scope);
  const storedSession = scopes || input.target
    ? null
    : await loadVerifiedIntegrationSession({ service, agentContext, env: input.cmdCtx.env, api });
  let cookies = storedSession?.cookies ?? null;
  if (!cookies) {
    const flow = await loginWithAgentProof({ api, context: agentContext, env: input.cmdCtx.env, body: {
      service: service.clientId,
      scopes,
      target: input.target?.trim() || undefined,
    } });
    const loginRes = flow.result;
    if (!loginRes.ok || !loginRes.data) {
      const code = serverRefusalCode(loginRes.errorCode)
        ?? (loginRes.status >= 500 ? "SERVER_5XX" : undefined);
      throw cliError(code, loginRes.error ?? `HTTP ${loginRes.status}`);
    }
    agentHandoffProtocol(loginRes.data.agentHandoffProtocol);
    if (loginRes.data.status === "approval_required") {
      throw cliError(
        undefined,
        "human approval is required before invoking this integration action",
        {
          suggestedNextAction: approvalRequiredNextAction({
            service,
            login: loginRes.data,
            requestedTarget: input.target,
          }),
        },
      );
    }

    const session = await ensureIntegrationServiceSession({
      login: loginRes.data,
      service,
      agentContext,
      env: input.cmdCtx.env,
      api,
      verifier: flow.verifier,
      refresh: true,
    }).finally(() => { if (loginRes.data?.agentHandoffProtocol === "v1") flow.clear(); });
    cookies = session.cookies;
  }

  const url = resolveActionUrl({ service, manifest, action, payload });
  let result: ActionResult;
  try {
    result = await invokeHttpAction({
      url,
      action,
      payload,
      cookies,
      service,
      env: input.cmdCtx.env,
      output: input.output,
      childEnv: input.childEnv,
    });
  } catch (error) {
    setCliErrorOutputMode(error, input.json);
    throw error;
  }
  return result;
}

function payloadAsOptions(payload: Record<string, unknown>): ActionCallOptions {
  return Object.keys(payload).length > 0 ? { dataJson: JSON.stringify(payload) } : {};
}

/**
 * Invoke one app action the way `raft integration invoke` does (service lookup,
 * manifest, stored session or Agent Login, the call) and return the action's
 * parsed answer. Throws the same typed errors. For commands built on an app
 * (`raft reminder trigger`) that print their own output.
 */
export async function invokeAppAction(
  cmdCtx: CommandContext,
  input: {
    service: string;
    action: string;
    payload: Record<string, unknown>;
    json?: boolean;
    /** A command that targets a first-party app by name: only the platform-marked official service counts, never a look-alike. */
    requireOfficial?: boolean;
    /**
     * The payload holds values that are never printed (a command that sends
     * a secret's values):
     * a refusal's next step leaves it out (no `--data-json`), and names
     * `nextStep` instead when given (how to send the values again).
     */
    hidePayload?: { nextStep?: string };
  },
): Promise<{ service: RegisteredIntegrationService; value: unknown }> {
  const agentContext = cmdCtx.loadAgentContext();
  const api = createAgentApiSurfaceClient(cmdCtx.createApiClient(agentContext));
  const service = await resolveInvokeService(api, input.service);
  if (input.requireOfficial && service.official !== true) {
    throw cliError("INTEGRATION_NOT_FOUND", `No official integration matched ${input.service}`);
  }
  const manifest = await fetchManifestForInvoke({
    probe: await probeIntegrationManifest(service, { env: cmdCtx.env }),
  });
  const common = { cmdCtx, agentContext, api, service, payload: input.payload, json: input.json };
  if (manifest.schema === "slock-agent-manifest.v1") {
    if (manifest.execution.mode === "local_cli") {
      raiseIntegrationV1Error(localCliDesignBlockedError({ serviceId: service.clientId, action: input.action }), input.json);
    }
    const action = manifest.actions.find((candidate) => candidate.name === input.action);
    if (!action) {
      raiseIntegrationV1Error(actionUndeclaredV1Error({ serviceId: service.clientId, action: input.action }), input.json);
    }
    assertActionResultFits({ command: "invoke", service, action: { kind: "v1", value: action, manifest }, opts: payloadAsOptions(input.payload), json: input.json, hidePayload: input.hidePayload });
    const result = await invokeResolvedV1Action({ ...common, manifest, action });
    return { service, value: result.value };
  }
  if (manifest.execution.mode !== "http_api") {
    throw cliError(undefined, "manifest execution mode is not http_api");
  }
  const action = (manifest.actions ?? []).find((candidate) => candidate.name === input.action);
  if (!action) throw new ActionNotInManifestError(input.action);
  assertActionResultFits({ command: "invoke", service, action: { kind: "v0", value: action }, opts: payloadAsOptions(input.payload), hidePayload: input.hidePayload });
  if (action.response?.type === "file") {
    throw cliError("INVALID_ARG", `${input.action} returns a file; use raft integration invoke --output`);
  }
  const result = await invokeResolvedV0Action({ ...common, manifest, action });
  if (result.kind === "file") throw cliError("INTERNAL_BUG", "a JSON action returned a file");
  return { service, value: result.value };
}

/**
 * Call a `result: child_env` action for `raft integration exec`: the same
 * service lookup, manifest, parameters, session or Agent Login and error
 * rendering as `invoke`, plus CHILD_ENV_RESULT_HEADER. Returns the App's
 * parsed 2xx answer for exec to check; nothing here prints or stores it. An
 * answer `{ ok: false, ... }` is the App's error and is thrown like an HTTP
 * error, without any `result` it carried.
 */
export async function invokeChildEnvAction(
  cmdCtx: CommandContext,
  input: {
    service: string;
    action: string;
    opts: ActionCallOptions;
    /** As invokeAppAction's: only the platform-marked official service counts. */
    requireOfficial?: boolean;
  },
): Promise<{ service: RegisteredIntegrationService; status: number; value: unknown }> {
  const agentContext = cmdCtx.loadAgentContext();
  const api = createAgentApiSurfaceClient(cmdCtx.createApiClient(agentContext));
  const service = await resolveInvokeService(api, input.service);
  if (input.requireOfficial && service.official !== true) {
    throw cliError("INTEGRATION_NOT_FOUND", `No official integration matched ${input.service}`);
  }
  const manifest = await fetchManifestForInvoke({
    probe: await probeIntegrationManifest(service, { env: cmdCtx.env }),
  });
  const common = {
    cmdCtx,
    agentContext,
    api,
    service,
    scope: input.opts.scope,
    target: input.opts.target,
    childEnv: true,
  };
  let answer: { status: number; value: unknown };
  if (manifest.schema === "slock-agent-manifest.v1") {
    if (manifest.execution.mode === "local_cli") {
      raiseIntegrationV1Error(localCliDesignBlockedError({ serviceId: service.clientId, action: input.action }), false);
    }
    const action = manifest.actions.find((candidate) => candidate.name === input.action);
    if (!action) {
      raiseIntegrationV1Error(actionUndeclaredV1Error({ serviceId: service.clientId, action: input.action }), false);
    }
    assertActionResultFits({ command: "exec", service, action: { kind: "v1", value: action, manifest }, opts: input.opts });
    const payload = parseActionPayload(input.opts, {
      service: service.clientId,
      action: action.name,
      typeOf: (name) => declaredV1ParamType(action, name),
      names: declaredV1ParamNames(action),
      literalTypesOf: (name) => declaredV1LiteralTypes(action, name),
    });
    answer = await invokeResolvedV1Action({ ...common, manifest, action, payload });
  } else {
    if (manifest.execution.mode !== "http_api") {
      throw cliError(undefined, "manifest execution mode is not http_api");
    }
    const action = (manifest.actions ?? []).find((candidate) => candidate.name === input.action);
    if (!action) throw new ActionNotInManifestError(input.action);
    assertActionResultFits({ command: "exec", service, action: { kind: "v0", value: action }, opts: input.opts });
    const payload = parseActionPayload(input.opts, {
      service: service.clientId,
      action: action.name,
      typeOf: (name) => action.parameters?.[name]?.type,
      names: declaredV0ParamNames(action),
      othersViaDataJson: true,
    });
    const result = await invokeResolvedV0Action({ ...common, manifest, action, payload });
    if (result.kind !== "json") {
      // The answer is not echoed: it may be the credentials in another shape.
      throw cliError(
        undefined,
        `${action.name} answered HTTP ${result.status} with ${result.kind === "text" ? "a non-JSON body" : "a file"}, not the JSON a child_env action returns; nothing was run`,
      );
    }
    answer = result;
  }
  const value = answer.value;
  if (value && typeof value === "object" && !Array.isArray(value) && (value as { ok?: unknown }).ok === false) {
    const { result: _result, ...errorBody } = value as Record<string, unknown>;
    throw actionFailureError(answer.status, errorBody, formatJsonActionErrorBody(errorBody), service.clientId);
  }
  return { service, status: answer.status, value };
}

export const integrationInvokeCommand = defineCommand(
  {
    name: "invoke",
    description: "Invoke a manifest-backed HTTP API action for a registered integration",
    arguments: ["[service]", "[action]"],
    options: [
      { flags: "--service <id>", description: "Registered service id, client id, or exact service name" },
      { flags: "--action <name>", description: "Manifest action name to invoke" },
      { flags: "--list-actions", description: "List manifest actions without invoking; combine with --action NAME to inspect one" },
      {
        flags: "--preflight",
        description: "Check the exact manifest action and existing session without login or invocation",
      },
      {
        flags: "--param <key=value>", mayHoldLines: true,
        description: "Action parameter; repeatable; a key the action does not declare is refused when it takes no others. A v1 number, integer or boolean parameter is sent typed (count=3, done=true). Use key=@file or key=@- to read text. Use --data-json/--data-file for array or object fields. For non-GET actions, id is also sent as query ?id= when the manifest path has no {id}",
        parse: (value, previous: string[] = []) => {
          previous.push(value);
          return previous;
        },
      },
      { flags: "--data-json <json>", mayHoldLines: true, description: "JSON object request body for the action" },
      { flags: "--data-file <path>", description: "JSON object request body file, or - for stdin" },
      {
        flags: "--scope <scope>",
        description: "Login scope to request before invoking; can be repeated or comma-separated",
        parse: (value, previous: string[] = []) => {
          previous.push(value);
          return previous;
        },
      },
      { flags: "--target <target>", description: "Conversation target to post a human approval card when approval is required" },
      {
        flags: "--retry-invocation <uuid>",
        description: "Retry one prior manifest v1 logical invocation with the same actor, target, contract, and request binding",
      },
      { flags: "--output <path>", description: "Write a file-response action to this path instead of a temporary file" },
      { flags: "--json", description: "Emit machine-readable JSON with the App's whole answer; without it, an answer carrying a reply text prints only that text" },
    ],
  },
  async (
    cmdCtx,
    serviceArgOrOpts?: string | InvokeOptions,
    actionArgOrOpts?: string | InvokeOptions,
    maybeOpts?: InvokeOptions,
  ) => {
    const { serviceArg, actionArg, opts } = parseHandlerArgs(serviceArgOrOpts, actionArgOrOpts, maybeOpts);
    const serviceQuery = (opts.service ?? serviceArg ?? "").trim();
    const actionName = (opts.action ?? actionArg ?? "").trim();
    if (!serviceQuery) throw cliError("INVALID_ARG", "--service or service argument is required");
    if (!opts.listActions && !actionName) throw cliError("INVALID_ARG", "--action or action argument is required");
    assertPreflightOptions(opts);

    const agentContext = cmdCtx.loadAgentContext();
    const client = cmdCtx.createApiClient(agentContext);
    const api = createAgentApiSurfaceClient(client);
    const service = await resolveInvokeService(api, serviceQuery);
    const answeredService = answeredServiceId(service, serviceQuery);

    const manifestProbe = await probeIntegrationManifest(service, { env: cmdCtx.env });
    if (
      opts.listActions
      && (manifestProbe.observation.status === "not_configured" || manifestProbe.observation.status === "missing")
    ) {
      if (opts.json) {
        writeJson(cmdCtx.io, {
          ok: true,
          data: {
            service: answeredService,
            manifestUrl: service.agentManifestUrl,
            status: manifestProbe.observation.status,
            surface: manifestProbe.observation.surface,
            manifestObservation: manifestProbe.observation,
            actions: [],
          },
        });
        return;
      }
      writeText(cmdCtx.io, adoptCliReplyText(formatMissingManifestActions({ service, observation: manifestProbe.observation })), NL);
      return;
    }

    const manifest = await fetchManifestForInvoke({
      probe: manifestProbe,
    });

    if (manifest.schema === "slock-agent-manifest.v1") {
      if (opts.listActions) {
        const listedActions = manifest.actions.filter((action) => !actionName || action.name === actionName);
        if (actionName && listedActions.length === 0) throw cliError("INVALID_ARG", `manifest does not define action ${actionName}`);
        const listedManifest = { ...manifest, actions: listedActions };
        const storedSession = manifest.execution.mode === "local_cli"
          ? null
          : await loadVerifiedIntegrationSession({ service, agentContext, env: cmdCtx.env, api });
        const actionReadiness = listedActions.map((action) =>
          buildIntegrationReadinessV1({
            actorId: agentContext.agentId,
            observation: manifestProbe.observation,
            manifest,
            actionName: action.name,
            sessionPresent: Boolean(storedSession),
          })
        );
        if (opts.json) {
          writeJson(cmdCtx.io, {
            ok: true,
            data: {
              service: answeredService,
              manifestUrl: service.agentManifestUrl,
              status: manifestProbe.observation.status,
              surface: manifestProbe.observation.surface,
              manifestObservation: manifestProbe.observation,
              actions: listedActions,
              actionReadiness,
            },
          });
          return;
        }
        writeText(cmdCtx.io, adoptCliReplyText(formatV1Actions({
          service,
          manifestUrl: service.agentManifestUrl ?? "-",
          manifest: listedManifest,
          observation: manifestProbe.observation,
          actorId: agentContext.agentId,
          sessionPresent: Boolean(storedSession),
        })), NL);
        return;
      }

      if (manifest.execution.mode === "local_cli") {
        raiseIntegrationV1Error(
          localCliDesignBlockedError({ serviceId: service.clientId, action: actionName }),
          opts.json,
        );
      }
      const action = manifest.actions.find((candidate) => candidate.name === actionName);
      if (!action) {
        raiseIntegrationV1Error(
          actionUndeclaredV1Error({ serviceId: service.clientId, action: actionName }),
          opts.json,
        );
      }
      assertActionResultFits({ command: "invoke", service, action: { kind: "v1", value: action, manifest }, opts, json: opts.json });
      if (opts.output) {
        throw cliError("INVALID_ARG", "--output is only available for manifest v0 file-response actions");
      }
      if (opts.preflight) {
        const storedSession = await loadVerifiedIntegrationSession({ service, agentContext, env: cmdCtx.env, api });
        let sessionUrl: URL;
        try {
          sessionUrl = actionSessionProbeUrlV1({ service, manifest, action });
        } catch (error) {
          raiseIntegrationV1Error(actionContractInvalidV1Error({ service, action, error }), opts.json);
        }
        const sessionBound = Boolean(
          storedSession && cookieHeaderForUrl(storedSession.cookies, sessionUrl),
        );
        if (!sessionBound) {
          raiseIntegrationV1Error(authNotReadyV1Error({ service, action }), opts.json);
        }
        const data = actionPreflightDataV1({
          service,
          action,
          observation: manifestProbe.observation,
        });
        if (opts.json) {
          writeJson(cmdCtx.io, { ok: true, data });
          return;
        }
        writeText(cmdCtx.io, adoptCliReplyText(formatActionPreflightV1(data)), NL);
        return;
      }
      const payload = parseActionPayload(opts, {
        service: service.clientId,
        action: action.name,
        typeOf: (name) => declaredV1ParamType(action, name),
        names: declaredV1ParamNames(action),
        literalTypesOf: (name) => declaredV1LiteralTypes(action, name),
      });
      const result = await invokeResolvedV1Action({
        cmdCtx,
        agentContext,
        api,
        service,
        manifest,
        action,
        payload,
        scope: opts.scope,
        target: opts.target,
        retryInvocation: opts.retryInvocation,
        json: opts.json,
      });
      if (opts.json) {
        writeJson(cmdCtx.io, {
          ok: true,
          data: {
            service: answeredService,
            action: action.name,
            status: result.status,
            result: result.value,
            receipt: result.receipt,
            readbackReceipt: result.readbackReceipt ?? null,
          },
        });
        return;
      }
      writeText(cmdCtx.io, formatIntegrationReceiptV1({
        receipt: result.receipt,
        value: result.value,
      }), NL);
      return;
    }

    if (opts.retryInvocation) {
      throw cliError("INVALID_ARG", "--retry-invocation is available only for manifest v1 actions");
    }
    if (opts.preflight) {
      throw cliError(
        undefined,
        "--preflight requires a manifest v1 action contract",
      );
    }
    if (manifest.execution.mode !== "http_api") {
      throw cliError(undefined, "manifest execution mode is not http_api");
    }

    if (opts.listActions) {
      const listedActions = (manifest.actions ?? []).filter((action) => !actionName || action.name === actionName);
      if (actionName && listedActions.length === 0) throw cliError("INVALID_ARG", `manifest does not define action ${actionName}`);
      const data = buildIntegrationActionListData({
        service,
        answeredService,
        manifest: { ...manifest, actions: listedActions },
        observation: manifestProbe.observation,
      });
      if (opts.json) {
        writeJson(cmdCtx.io, { ok: true, data });
        return;
      }
      writeText(cmdCtx.io, adoptCliReplyText(formatActions(data)), NL);
      return;
    }

    const action = (manifest.actions ?? []).find((candidate) => candidate.name === actionName);
    if (!action) throw cliError("INVALID_ARG", `manifest does not define action ${actionName}`);
    assertActionResultFits({ command: "invoke", service, action: { kind: "v0", value: action }, opts, json: opts.json });
    if (opts.output && action.response?.type !== "file") {
      throw cliError("INVALID_ARG", "--output is only available for file-response actions");
    }

    const payload = parseActionPayload(opts, {
      service: service.clientId,
      action: action.name,
      typeOf: (name) => action.parameters?.[name]?.type,
      names: declaredV0ParamNames(action),
      othersViaDataJson: true,
    });
    const result = await invokeResolvedV0Action({
      cmdCtx,
      agentContext,
      api,
      service,
      manifest,
      action,
      payload,
      scope: opts.scope,
      target: opts.target,
      output: opts.output,
      json: opts.json,
    });
    if (opts.json) {
      const data: Record<string, unknown> = {
        service: answeredService,
        action: action.name,
        status: result.status,
      };
      if (result.kind === "file") {
        data.filePath = result.filePath;
        data.contentType = result.contentType;
        data.size = result.size;
        data.created = result.created;
        data.overwritten = result.overwritten;
        data.unknown = result.unknown;
        data.dirCreated = result.dirCreated;
        data.dirCreatedPath = result.dirCreatedPath ?? null;
        data.dirCleaned = result.dirCleaned;
        data.tempDirCreated = result.tempDirCreated;
        data.tempDirCleaned = result.tempDirCleaned;
        data.cleanupFailed = result.cleanupFailed;
        data.retainedTempArtifacts = result.retainedTempArtifacts ?? null;
      } else {
        data.result = result.value;
      }
      writeJson(cmdCtx.io, { ok: true, data });
      return;
    }
    writeText(cmdCtx.io, adoptCliReplyText(formatActionResult({ service, action, result })), NL);
  },
);

export function registerIntegrationInvokeCommand(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  registerCliCommand(parent, integrationInvokeCommand, runtimeOptions);
}
