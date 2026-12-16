// A NUL character (U+0000) can never be stored: Postgres text and jsonb both
// refuse it (SQLSTATE 22021 "invalid byte sequence for encoding UTF8: 0x00").
// Left to the query, a value with one failed as a 500 "Database query failed",
// sometimes after earlier writes of the same request had run (#triage:#633),
// or after a finished read whose audit row could not be written (#triage:#816).
//
// This is the one input check for it, mounted once in app.ts at the request
// edge (after the JSON body parsers and request observability, before any
// route or authentication): a NUL in the query string (a value or a key), an
// encoded %00 in the path (its segments become route params, which Express
// decodes per router later, so the raw path is what a global check can see),
// or any string or key of a parsed JSON body is refused with a 400
// `content_contains_nul` that names the field. Refused, not stripped: the
// sender learns the content was not what they meant to send.
//
// Not seen by it, by construction: raw bodies (webhook signatures: Stripe,
// Resend, AppSumo, Slack, Feishu, antiproton, the OTLP relay, voice dictate;
// registered before it and answered there, or a Buffer here), multipart
// uploads (parsed later in their routers, so the body is still empty here) and
// form bodies (OAuth parses them in its own mount, later).
// Left out on purpose: NUL_CHECK_EXCLUSIONS, each with its reason.
//
// The walk is iterative (no recursion depth to exhaust) and linear in the
// parsed body, which every JSON parser in app.ts bounds by its byte limit.

import type { NextFunction, Request, RequestHandler, Response } from "express";

import { refuse } from "../lib/refusal";

export const NUL_CHARACTER_REFUSAL_CODE = "content_contains_nul";

/** A path segment shown as is; any other key leaves the path at its parent. */
const SHOWN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_SHOWN_PATH_CHARS = 120;

/**
 * `field` is where a value sits in the body, every array index written `[]`
 * (`files[].content`): the form NUL_CHECK_EXCLUSIONS names fields in.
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
 * Requests left out of the check, in whole or in some fields, because a NUL
 * there works today and a 400 would break it: the value never goes to
 * Postgres, is cleaned before it is kept, or the route answers it in its own
 * contract. `path` is matched against the full path (`req.path` at the app);
 * `fields` (written as in `Step.field`, e.g. `files[].content`) leaves out just
 * those fields and everything under them, in the body and the query alike; no
 * `fields` leaves out the whole request (path, query and body). `method` null
 * matches every method.
 */
export type NulCheckExclusion = { method: string | null; path: RegExp; fields?: readonly string[] };

export const NUL_CHECK_EXCLUSIONS: readonly NulCheckExclusion[] = [
  // Agent API.
  // An external runtime's tool output, status and turn end. A 400 here would
  // drop the whole frame: the turn end is lost, the read backlog is not
  // settled and the agent looks stuck working.
  { method: "POST", path: /^\/internal\/agent-api\/activity\/?$/ },
  // A managed MCP tool's arguments go to the MCP server, not to Postgres.
  { method: "POST", path: /^\/internal\/agent-api\/mcp\/call\/?$/, fields: ["arguments"] },
  // An Artifact's inline file content is stored as bytes in R2 (Postgres
  // holds its sha256, size and key). Its path, title and the rest are checked.
  { method: "POST", path: /^\/internal\/agent-api\/artifacts\/push\/?$/, fields: ["files[].content"] },
  { method: "POST", path: /^\/internal\/agent-api\/assistant\/owner-artifact(\/as-owner)?\/?$/, fields: ["files[].content"] },
  // An annotation anchor's context is cleaned of control characters, or left
  // out, before it is kept; the comment's own text is checked.
  { method: "POST", path: /^\/internal\/agent-api\/artifacts\/[^/]+\/comments\/?$/, fields: ["anchor.data.context"] },
  { method: "POST", path: /^\/internal\/agent-api\/artifacts\/[^/]+\/reviews\/?$/, fields: ["comments[].anchor.data.context"] },
  // Ids and refs that do not parse are dropped in memory, never looked up.
  { method: "POST", path: /^\/internal\/agent-api\/assistant\/told\/?$/, fields: ["messageIds", "refs"] },
  // Its body is never read.
  { method: "POST", path: /^\/internal\/agent-api\/credentials\/self\/revoke\/?$/ },
  // The URL is kept as `new URL(url).toString()`, which writes a NUL as %00.
  { method: "PUT", path: /^\/internal\/agent-api\/push-webhook\/?$/, fields: ["url"] },
  { method: "PUT", path: /^\/internal\/runtime-provider\/[^/]+\/agents\/[^/]+\/push-webhook\/?$/, fields: ["url"] },

  // Answers in their own contract.
  // OAuth/OIDC endpoints answer errors in the RFC 6749 shape ({ error,
  // error_description }) or as a redirect; authorize passes state/nonce through.
  { method: null, path: /^(\/oidc\/[^/]+)?\/api\/oauth(\/|$)/ },
  // Provider redirect landings: a browser navigation, answered with a redirect
  // (unknown provider params are ignored), never JSON.
  { method: "GET", path: /^\/api\/(connections\/callback|mcp\/oauth)(\/|$)/ },
  { method: "GET", path: /^\/api\/(slack-bridge\/oauth|auth\/sso\/oidc|appsumo\/oauth|auth\/[^/]+)\/callback\/?$/ },
  // A return path that is not app-local (a NUL included) is dropped or falls
  // back to "/"; on the GET starts the browser is redirected, never sent JSON.
  { method: "GET", path: /^\/api\/auth\/([^/]+|sso(\/servers\/[^/]+)?)\/start\/?$/, fields: ["returnTo"] },
  { method: "POST", path: /^\/api\/auth\/(register|verify-email|[^/]+\/link\/start)\/?$/, fields: ["returnTo"] },
  // Upload sessions answer every bad request with the contract's
  // UPLOAD_INVALID_REQUEST body, which readers parse strictly.
  { method: null, path: /^\/api\/attachments\/upload-sessions(\/|$)/ },
  // Revoking an App login answers 204 for any key, so nobody learns which Apps exist.
  { method: "DELETE", path: /^\/api\/me\/app-logins\/[^/]+\/?$/ },
  // A public visit beacon always answers 204; a bad source field is dropped.
  { method: "POST", path: /^\/api\/public-visits\/[^/]+\/?$/ },
  // An action card form answers each field's problem (FORM_INVALID, invalid_format).
  { method: "POST", path: /^\/api\/actions\/[^/]+\/execute\/?$/, fields: ["form.values"] },
  // An agent's environment variables answer their own "must not contain null bytes".
  { method: null, path: /^\/api\/agents(\/[^/]+)?\/?$/, fields: ["envVars"] },
  // A promotion code that cannot exist is promotion_code_unavailable (after the owner check).
  { method: "POST", path: /^\/api\/billing\/checkout\/?$/, fields: ["promotionCode"] },

  // Never stored, or cleaned before it is kept.
  // An Artifact anchor's context is cleaned or dropped; a page anchor's data
  // is checked by the anchor schema (INVALID_REQUEST).
  { method: "POST", path: /^\/api\/artifacts\/[^/]+\/comments\/?$/, fields: ["target.anchor.data"] },
  { method: "POST", path: /^\/api\/artifacts\/[^/]+\/review\/drafts\/?$/, fields: ["target.anchor.data.context"] },
  // A link card action's inputs are forwarded to the App, never stored.
  { method: "POST", path: /^\/api\/link-cards\/execute\/?$/, fields: ["inputs"] },
  // Dictation context is cleaned of control characters and sent to the speech
  // service; feedback goes to it too, never to Postgres.
  { method: "POST", path: /^\/api\/voice\/dictation\/permits\/?$/, fields: ["draftBefore", "draftAfter", "contactHints"] },
  { method: "POST", path: /^\/api\/voice\/dictation\/feedback\/?$/, fields: ["note", "sample"] },
  // Event properties go to the analytics store; a bad event is dropped on its own, not the batch.
  { method: "POST", path: /^\/api\/product-events\/batch\/?$/, fields: ["events[].properties"] },
  // The CLI's device login names are cleaned of hidden characters; a 400 would block login.
  { method: "POST", path: /^\/api\/auth\/device\/authorize\/?$/, fields: ["clientName", "grant"] },
];

/** null: check everything; "skip": check nothing; else the fields to leave out. */
function exclusionFor(method: string, path: string): ReadonlySet<string> | "skip" | null {
  for (const exclusion of NUL_CHECK_EXCLUSIONS) {
    if ((exclusion.method !== null && exclusion.method !== method) || !exclusion.path.test(path)) continue;
    return exclusion.fields ? new Set(exclusion.fields) : "skip";
  }
  return null;
}

/** An encoded NUL in the raw path: Express decodes `%00` into a route param. */
const ENCODED_NUL_IN_PATH = /%00/;

function refuseNul(res: Response, where: string): void {
  refuse(res, 400, { code: NUL_CHARACTER_REFUSAL_CODE, error: nulCharacterRefusalSentence(where) });
}

/** Mounted once in app.ts at the request edge; see the top of this file. */
export function refuseNulCharacters(req: Request, res: Response, next: NextFunction): void {
  const excluded = exclusionFor(req.method, req.path);
  if (excluded === "skip") {
    next();
    return;
  }
  if (ENCODED_NUL_IN_PATH.test(req.path)) {
    refuseNul(res, "The request path");
    return;
  }
  const inQuery = findNulCharacter(req.query, excluded ?? undefined);
  if (inQuery) {
    refuseNul(res, inQuery.path ? `Query parameter ${inQuery.path}` : "The query string");
    return;
  }
  const body: unknown = req.body;
  if (body !== null && typeof body === "object" && !Buffer.isBuffer(body)) {
    const found = findNulCharacter(body, excluded ?? undefined);
    if (found) {
      refuseNul(res, found.path);
      return;
    }
  }
  next();
}
