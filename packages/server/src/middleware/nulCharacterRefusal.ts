// A NUL character (U+0000) can never be stored: Postgres text and jsonb both
// refuse it (SQLSTATE 22021 "invalid byte sequence for encoding UTF8: 0x00").
// Left to the insert, a message, task reply, edit, title or description with
// one failed as a 500 "Database query failed" after earlier writes of the
// same request had already run (#triage:#633). This is the one input check
// for the surfaces that write what people and agents say: any string in the
// JSON body (or a key) holding a NUL is refused with a 400 that names the
// field, after the caller is authenticated and before a route reads the body.
// Mounted in app.ts on /internal/agent-api (every agent write: send, task
// reply, task create/amend, thread replies, DMs), less the requests in
// AGENT_API_NUL_CHECK_EXCLUSIONS whose text never goes to Postgres (an
// external runtime's /activity frame, MCP tool arguments, Artifact file
// content, ...), and on the person's
// /api/messages, /api/v2/messages, /api/tasks and /api/channels (thread
// first replies, DMs, channel names and descriptions). Not on all of /api:
// routes there with their own NUL handling (action card forms, Artifacts
// anchors) keep their field-level answers. Refused, not stripped: the sender
// learns the content was not what they meant to send, and nothing is changed
// behind their back.
// The same mounts refuse a NUL in the query string (a search's q, a reaction's
// emoji, a sender id: each is a SQL parameter, so it failed as a 500 too) and
// an encoded one (%00) in the path, whose segments become route params. These
// take no exclusions: nothing a query or path carries is kept outside Postgres.

import type { NextFunction, Request, RequestHandler, Response } from "express";

import { refuse } from "../lib/refusal";

export const NUL_CHARACTER_REFUSAL_CODE = "content_contains_nul";

/** A path segment shown as is; any other key leaves the path at its parent. */
const SHOWN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_SHOWN_PATH_CHARS = 120;

/**
 * `field` is where a value sits in the body, every array index written `[]`
 * (`files[].content`): the form AGENT_API_NUL_CHECK_EXCLUSIONS names fields in.
 */
type Step = { value: unknown; path: string; pathShown: boolean; field: string };

function child(parent: Step, key: string | number, value: unknown): Step {
  const field = typeof key === "number" ? `${parent.field}[]` : parent.field ? `${parent.field}.${key}` : key;
  if (!parent.pathShown) return { value, path: parent.path, pathShown: false, field };
  const segment = typeof key === "number" ? `[${key}]` : SHOWN_KEY.test(key) ? (parent.path ? `.${key}` : key) : null;
  if (segment === null || parent.path.length + segment.length > MAX_SHOWN_PATH_CHARS) {
    return { value, path: parent.path, pathShown: false, field };
  }
  return { value, path: parent.path + segment, pathShown: true, field };
}

/**
 * Where the first NUL character in a parsed JSON value is: the field's path
 * (`content`, `tasks[0].title`; "" for the body itself or a field whose name
 * cannot be shown), or null when there is none.
 */
export function findNulCharacter(body: unknown, skippedFields: ReadonlySet<string> = new Set()): { path: string } | null {
  const stack: Step[] = [{ value: body, path: "", pathShown: true, field: "" }];
  while (stack.length > 0) {
    const step = stack.pop()!;
    const { value } = step;
    if (skippedFields.has(step.field)) continue;
    if (typeof value === "string") {
      if (value.includes("\u0000")) return { path: step.path };
      continue;
    }
    if (value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) stack.push(child(step, i, value[i]));
      continue;
    }
    const entries = Object.entries(value as Record<string, unknown>);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [key, entryValue] = entries[i]!;
      if (key.includes("\u0000")) return { path: step.path };
      stack.push(child(step, key, entryValue));
    }
  }
  return null;
}

export function nulCharacterRefusalSentence(path: string): string {
  return `${path || "The request"} contains a NUL character (U+0000), which cannot be stored: remove it and send again.`;
}

/**
 * Requests left out of the check, in whole or in some fields, because what
 * they carry there never goes to Postgres text or jsonb, so a NUL in it works
 * today and a 400 would break it. `path` is matched against the path under the
 * mount (`req.path`); `fields` (written as in `Step.field`, e.g. `files[].content`) leaves out just
 * those fields and everything under them; no `fields` leaves out the whole body.
 */
export type NulCheckExclusion = { method: string; path: RegExp; fields?: readonly string[] };

export const AGENT_API_NUL_CHECK_EXCLUSIONS: readonly NulCheckExclusion[] = [
  // An external runtime's tool output, status and turn end. A 400 here would
  // drop the whole frame: the turn end is lost, the read backlog is not
  // settled and the agent looks stuck working.
  { method: "POST", path: /^\/activity\/?$/ },
  // A managed MCP tool's arguments go to the MCP server, not to Postgres.
  { method: "POST", path: /^\/mcp\/call\/?$/, fields: ["arguments"] },
  // An Artifact's inline file content is stored as bytes in R2 (Postgres
  // holds its sha256, size and key). Its path, title and the rest are checked.
  { method: "POST", path: /^\/artifacts\/push\/?$/, fields: ["files[].content"] },
  { method: "POST", path: /^\/assistant\/owner-artifact(\/as-owner)?\/?$/, fields: ["files[].content"] },
  // An annotation anchor's context is cleaned of control characters, or left
  // out, before it is kept; the comment's own text is checked.
  { method: "POST", path: /^\/artifacts\/[^/]+\/comments\/?$/, fields: ["anchor.data.context"] },
  { method: "POST", path: /^\/artifacts\/[^/]+\/reviews\/?$/, fields: ["comments[].anchor.data.context"] },
  // Ids and refs that do not parse are dropped in memory, never looked up.
  { method: "POST", path: /^\/assistant\/told\/?$/, fields: ["messageIds", "refs"] },
  // Its body is never read.
  { method: "POST", path: /^\/credentials\/self\/revoke\/?$/ },
  // The URL is kept as `new URL(url).toString()`, which writes a NUL as %00.
  { method: "PUT", path: /^\/push-webhook\/?$/, fields: ["url"] },
];

/** null: check the whole body; "skip": check nothing; else the fields to leave out. */
function exclusionFor(exclusions: readonly NulCheckExclusion[], method: string, path: string): ReadonlySet<string> | "skip" | null {
  for (const exclusion of exclusions) {
    if (exclusion.method !== method || !exclusion.path.test(path)) continue;
    return exclusion.fields ? new Set(exclusion.fields) : "skip";
  }
  return null;
}

/** An encoded NUL in the raw path: Express decodes `%00` into a route param. */
const ENCODED_NUL_IN_PATH = /%00/;

/** The query string's first NUL (in a value or a key) as the field to name, or null. */
function findNulCharacterInQuery(query: unknown): string | null {
  const found = findNulCharacter(query);
  if (!found) return null;
  return found.path ? `Query parameter ${found.path}` : "The query string";
}

function refuseNulCharacterInBodyExcept(exclusions: readonly NulCheckExclusion[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (ENCODED_NUL_IN_PATH.test(req.path)) {
      refuse(res, 400, { code: NUL_CHARACTER_REFUSAL_CODE, error: nulCharacterRefusalSentence("The request path") });
      return;
    }
    const inQuery = findNulCharacterInQuery(req.query);
    if (inQuery) {
      refuse(res, 400, { code: NUL_CHARACTER_REFUSAL_CODE, error: nulCharacterRefusalSentence(inQuery) });
      return;
    }
    const body: unknown = req.body;
    if (body !== null && typeof body === "object" && !Buffer.isBuffer(body)) {
      const excluded = exclusionFor(exclusions, req.method, req.path);
      const found = excluded === "skip" ? null : findNulCharacter(body, excluded ?? undefined);
      if (found) {
        refuse(res, 400, { code: NUL_CHARACTER_REFUSAL_CODE, error: nulCharacterRefusalSentence(found.path) });
        return;
      }
    }
    next();
  };
}

/** Mounted after authentication on the person's message-writing surfaces (see the top of this file); also checks the query and path. */
export const refuseNulCharacterInBody: RequestHandler = refuseNulCharacterInBodyExcept([]);

/** Mounted after authentication on /internal/agent-api, less AGENT_API_NUL_CHECK_EXCLUSIONS (body only); also checks the query and path. */
export const refuseNulCharacterInAgentApiBody: RequestHandler = refuseNulCharacterInBodyExcept(AGENT_API_NUL_CHECK_EXCLUSIONS);
