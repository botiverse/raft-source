// #proj-raft-computer:#151: where one OAR open (`runtime.session()`) spent its
// time, from OAR's `SessionOptions.telemetry.onOpenStep` (OAR 0.154.0), as
// bounded trace attributes on `daemon.agent.oar.started` / `.fallback`; and
// the Antigravity session-list timeout trial (`oar_antigravity_list_timeout_trial_v0`).
// Only OAR's closed fields are read: never ids, paths, cursors or error text.

import { createHash } from "node:crypto";
import type { OpenStep, SessionOptions } from "@botiverse/oar";

/** At most this many steps are spelled out in `open_steps`; the rest are counted in its `+N` suffix. */
export const OPEN_STEPS_MAX_STEPS = 24;
/** `open_steps` never exceeds this many characters, its `+N` suffix included. */
export const OPEN_STEPS_MAX_CHARS = 600;

/** The steps one `runtime.session()` call reported, in order. */
export type OpenStepCall = readonly OpenStep[];

/**
 * The open calls of one start worth tracing (`HostedAgent.openSteps`): the
 * first call (failed, when there was a later one: the start retries only
 * after a failed call) and the latest call. A start that retried as a fresh
 * session (`startAfterResumeElsewhere` and the like) begins with the failed
 * call of the start it replaces as `first`.
 */
export interface OpenStepCalls {
  first: OpenStepCall | null;
  last: OpenStepCall | null;
}

/** One step as `method[#page]:outcome:durationMs`. */
function stepToken(step: OpenStep): string {
  const page = step.method === "session/list" && typeof step.page === "number" ? `#${step.page}` : "";
  return `${step.method}${page}:${step.outcome}:${Math.round(step.durationMs)}`;
}

/**
 * The ordered steps as one string, `prepare:success:412,initialize:success:803,session/list#1:timed_out:30001`,
 * cut at `OPEN_STEPS_MAX_STEPS` steps or `OPEN_STEPS_MAX_CHARS` characters
 * with `,+N` (N steps left out).
 */
export function encodeOpenSteps(steps: OpenStepCall): string {
  const tokens = steps.map(stepToken);
  let out = "";
  let kept = 0;
  for (const token of tokens) {
    if (kept >= OPEN_STEPS_MAX_STEPS) break;
    const next = out ? `${out},${token}` : token;
    const left = tokens.length - kept - 1;
    // Room for this token plus the suffix the remaining steps would need.
    const suffix = left > 0 ? `,+${left}`.length : 0;
    if (next.length + suffix > OPEN_STEPS_MAX_CHARS) break;
    out = next;
    kept += 1;
  }
  const cut = tokens.length - kept;
  if (cut === 0) return out;
  return out ? `${out},+${cut}` : `+${cut}`;
}

/** Per-method attribute name of the summed durations. */
const METHOD_MS_ATTR: Partial<Record<OpenStep["method"], string>> = {
  prepare: "open_prepare_ms",
  initialize: "open_initialize_ms",
  "session/list": "open_list_ms",
  "session/new": "open_new_ms",
  "session/resume": "open_resume_ms",
  "session/set_config_option": "open_config_ms",
};

/**
 * One open call's steps as trace attributes (`prefix` + name), none when it
 * reported no step:
 * - `open_steps`: `encodeOpenSteps`; `open_step_count`: all its steps.
 * - `open_prepare_ms`, `open_initialize_ms`, `open_list_ms` (every page),
 *   `open_new_ms`, `open_resume_ms`, `open_config_ms`: summed per method, only
 *   for a method that ran. `open_list_pages`: list pages tried;
 *   `open_list_count`: the sessions on the last page that answered;
 *   `open_list_timeout_ms`: the last page's budget.
 * - `open_slowest_step`: the method of the longest step.
 * - `open_failed_step`: `method:outcome` of the first step that did not
 *   succeed, and `open_failed_error_class` (OAR's closed class) when it had one.
 */
export function openStepAttrs(steps: OpenStepCall | null, prefix = ""): Record<string, string | number> {
  if (!steps || steps.length === 0) return {};
  const attrs: Record<string, string | number> = {
    [`${prefix}open_steps`]: encodeOpenSteps(steps),
    [`${prefix}open_step_count`]: steps.length,
  };
  const sums = new Map<string, number>();
  let listPages = 0;
  let listCount: number | undefined;
  let listTimeoutMs: number | undefined;
  let slowest: OpenStep | undefined;
  let failed: OpenStep | undefined;
  for (const step of steps) {
    const name = METHOD_MS_ATTR[step.method];
    if (name) sums.set(name, (sums.get(name) ?? 0) + step.durationMs);
    if (step.method === "session/list") {
      listPages += 1;
      if (typeof step.count === "number") listCount = step.count;
      if (typeof step.timeoutMs === "number") listTimeoutMs = step.timeoutMs;
    }
    if (!slowest || step.durationMs > slowest.durationMs) slowest = step;
    if (!failed && step.outcome !== "success") failed = step;
  }
  for (const [name, ms] of sums) attrs[`${prefix}${name}`] = Math.round(ms);
  if (listPages > 0) attrs[`${prefix}open_list_pages`] = listPages;
  if (listCount !== undefined) attrs[`${prefix}open_list_count`] = listCount;
  if (listTimeoutMs !== undefined) attrs[`${prefix}open_list_timeout_ms`] = listTimeoutMs;
  if (slowest) attrs[`${prefix}open_slowest_step`] = slowest.method;
  if (failed) {
    attrs[`${prefix}open_failed_step`] = `${failed.method}:${failed.outcome}`;
    if (failed.errorClass) attrs[`${prefix}open_failed_error_class`] = failed.errorClass;
  }
  return attrs;
}

/**
 * `daemon.agent.oar.started` and `.fallback`: the latest call (the one that
 * opened, or the last that failed) under the plain names; when an earlier,
 * failed call ran (a retry in place, or the start this one retried as a
 * fresh session), that first failed call under `first_` too. A start that
 * carried a failed call but made none of its own (it failed before its open)
 * has only the `first_` names, so a carried resume never reads as this
 * start's own open.
 */
export function openStepTraceAttrs(calls: OpenStepCalls): Record<string, string | number> {
  if (calls.first && calls.first !== calls.last) {
    return { ...openStepAttrs(calls.first, "first_"), ...openStepAttrs(calls.last) };
  }
  return openStepAttrs(calls.last);
}

/** The per-page `session/list` budget the trial's treatment gives an Antigravity resume. */
export const ANTIGRAVITY_TRIAL_LIST_PAGE_TIMEOUT_MS = 60_000;

export type ListTimeoutCohort = "treatment" | "control";

/** A stable 50/50 split by agent id: sha256(agentId)'s first byte even is the treatment. */
export function listTimeoutCohort(agentId: string): ListTimeoutCohort {
  return createHash("sha256").update(agentId).digest()[0]! % 2 === 0 ? "treatment" : "control";
}

/**
 * The options of one open: `onOpenStep` (every runtime) and, only for an
 * Antigravity resume in the trial's treatment, the 60 s list page budget.
 * Any `resumeCwdPageTimeoutMs` already on the options is dropped first, so a
 * fresh open (a retry as a fresh session included), another runtime, the
 * control or the flag off never pass it.
 */
export function openSessionOptions(
  options: SessionOptions,
  open: { runtimeId: string; cohort: ListTimeoutCohort | null; onOpenStep: (step: OpenStep) => void },
): SessionOptions {
  const { resumeCwdPageTimeoutMs: _dropped, ...rest } = options;
  const trial = open.runtimeId === "antigravity" && Boolean(options.resume) && open.cohort === "treatment";
  return {
    ...rest,
    telemetry: { ...options.telemetry, onOpenStep: open.onOpenStep },
    ...(trial ? { resumeCwdPageTimeoutMs: ANTIGRAVITY_TRIAL_LIST_PAGE_TIMEOUT_MS } : {}),
  };
}
