import { useCallback, useMemo, useState } from "react";
import { applyRuntimeFormV2Change, initialRuntimeFormV2Values, isRuntimeFormV2FieldVisible, runtimeFormV2Choices } from "@botiverse/raft-runtime-form";
import type { ParsedRuntimeFormV2, RuntimeFormV2Sources, RuntimeFormV2Values } from "@botiverse/raft-runtime-form";
import type { KnownReasoningEffort } from "@botiverse/raft-shared";

/** A Create Agent card's `suggestedModel` / `suggestedEffort` (#triage:#822). */
export type SuggestedRuntimeModel = { model?: string; effort?: KnownReasoningEffort };

/**
 * The runtime config keys a model and its reasoning effort are submitted
 * under (RuntimeConfig.model / reasoningEffort): every runtime form names its
 * model and effort fields so. A runtime whose model sits elsewhere (Pi on a
 * provider: providerModel) simply takes no suggestion.
 */
const MODEL_KEY = "model";
const EFFORT_KEY = "reasoningEffort";

/**
 * Whether the field, shown under `values`, lists `value` among its choices.
 * A typed value a combobox would accept does not count, nor does "" (the
 * runtime default): only what the Computer + runtime offer.
 */
function offers(form: ParsedRuntimeFormV2, sources: RuntimeFormV2Sources, values: RuntimeFormV2Values, key: string, value: string): boolean {
  const field = form.fields.find((candidate) => candidate.key === key);
  if (!field || field.advanced || !isRuntimeFormV2FieldVisible(field, values, sources)) return false;
  const choices = runtimeFormV2Choices(field, sources, values);
  return choices?.kind === "select" && value !== "" && choices.options.some((option) => option.value === value);
}

/**
 * A card's suggested model and effort laid over the form's starting values:
 * the model only where the form lists it, then the effort only where the
 * model the form now holds lists it ("that effort for that model"): a
 * suggested model the form does not list takes its effort with it, while an
 * effort suggested alone applies to the form's default model.
 * Anything not offered leaves the dialog's own default; never an error.
 * Pure: the caller decides when the suggestion still applies (not after the
 * person changed the Computer or runtime).
 */
export function applySuggestedRuntimeModel(
  form: ParsedRuntimeFormV2,
  sources: RuntimeFormV2Sources,
  values: RuntimeFormV2Values,
  suggestion: SuggestedRuntimeModel | undefined,
): RuntimeFormV2Values {
  if (!suggestion) return values;
  let next = values;
  if (suggestion.model) {
    if (!offers(form, sources, next, MODEL_KEY, suggestion.model)) return values;
    // The suggested model starts at its own default effort, as if it were the form's default
    // model: no effort carried over from the default model. Only where the effort follows the
    // model: the cascade then resets it (a null is never kept); an independent effort stays.
    const effortField = form.fields.find((field) => field.key === EFFORT_KEY);
    const effortFollowsModel = (effortField?.dependsOn ?? effortField?.derivedFrom?.key) === MODEL_KEY;
    const withoutEffort = effortFollowsModel ? { ...next, [EFFORT_KEY]: null } : next;
    next = applyRuntimeFormV2Change(form, sources, withoutEffort, MODEL_KEY, suggestion.model);
  }
  if (suggestion.effort && offers(form, sources, next, EFFORT_KEY, suggestion.effort)) {
    next = applyRuntimeFormV2Change(form, sources, next, EFFORT_KEY, suggestion.effort);
  }
  return next;
}

/**
 * The card's suggestion while it still holds: from the dialog's opening until
 * the person picks another Computer or runtime (`drop`), after which every
 * combination gets its own defaults, the first one again included.
 */
export function useCardModelSuggestion(model: string | undefined, effort: KnownReasoningEffort | undefined): { suggestion: SuggestedRuntimeModel | undefined; drop: () => void } {
  const [live, setLive] = useState(true);
  const suggestion = useMemo(() => (live && (model || effort) ? { model, effort } : undefined), [live, model, effort]);
  const drop = useCallback(() => setLive(false), []);
  return { suggestion, drop };
}

/**
 * The person's draft once the suggestion is dropped: their edits stay, but a
 * model or effort still holding what the suggestion put there goes back to the
 * form's default (through the form's own change path, so the effort follows
 * the model as usual). Otherwise coming back to this Computer + runtime would
 * bring the dropped suggestion back.
 */
export function withoutSuggestedRuntimeModel(
  form: ParsedRuntimeFormV2,
  sources: RuntimeFormV2Sources,
  values: RuntimeFormV2Values,
  suggestion: SuggestedRuntimeModel | undefined,
): RuntimeFormV2Values {
  const defaults = initialRuntimeFormV2Values(form, sources);
  const suggested = applySuggestedRuntimeModel(form, sources, defaults, suggestion);
  let next = values;
  for (const key of [MODEL_KEY, EFFORT_KEY]) {
    if (suggested[key] !== defaults[key] && next[key] === suggested[key]) {
      next = applyRuntimeFormV2Change(form, sources, next, key, defaults[key] ?? null);
    }
  }
  return next;
}

/** The saved draft when the suggestion is dropped: reset where it is the shown form's, else forgotten. */
export function draftWithoutSuggestion<D extends { key: string; values: RuntimeFormV2Values }>(
  draft: D | null,
  key: string,
  state: { status: string; form?: ParsedRuntimeFormV2; sources?: RuntimeFormV2Sources },
  suggestion: SuggestedRuntimeModel | undefined,
): D | null {
  if (!draft || !suggestion) return draft;
  if (draft.key !== key || !state.form || !state.sources) return null;
  return { ...draft, values: withoutSuggestedRuntimeModel(state.form, state.sources, draft.values, suggestion) };
}
