import { isTypedCustomValue } from "./runtimeChoiceOptionId";
import { Card, CardDescription, CardHeader, CardLeading, CardTitle, Checkbox, Input, helperText } from "@botiverse/raft-ui";
import { lazy, Suspense, useCallback, useContext, useId, useMemo } from "react";
import type { ChangeEvent } from "react";
import {
  isRuntimeFormV2FieldRequired,
  runtimeFormV2Choices,
  runtimeFormV2EffortUnavailable,
  runtimeFormV2SourceStatus,
} from "@botiverse/raft-runtime-form";
import type { RuntimeFormV2ChoiceOption, RuntimeFormV2Field, RuntimeFormV2Sources, RuntimeFormV2Value, RuntimeFormV2Values } from "@botiverse/raft-runtime-form";
import {
  PI_BUILTIN_PROVIDER_MODELS,
  getRuntimeDisplayName,
  normalizeComputerReleaseVersion,
  staticComputerFeatureRequirementForAgent,
  staticComputerModelOptionMinVersion,
} from "@botiverse/raft-shared";
import { useIntl } from "react-intl";
import { Field, RuntimeFormV2StringMapField, RuntimeSelectControl } from "./RuntimeConfigFields";
import { RuntimeFormV2ChoiceCombobox } from "./RuntimeChoiceCombobox";
import type { RuntimeOption } from "./RuntimeConfigFields";
import { RuntimeFormV2SourceStatusLine } from "./RuntimeFormV2SourceStatusLine";
import { RuntimeFormV2HintText } from "./RuntimeFormV2HintText";
import { ModelVendorIcon } from "../icons/RuntimeBrandIcon";
import { modelVendorIconId } from "../icons/aiBrandIconIds";
import { runtimeModelHintId } from "../../utils/runtimeCapabilityHint";
import { RuntimeUpgradeTargetContext } from "../../features/computer/runtimeUpgradeTarget";
import { classifyUnavailableModelReason, resolveModelUpgradeHint } from "../../features/computer/runtimeModelUpgradeHint";
import { useServedSuggestedVersions } from "../../features/computer/servedSuggestedVersions";
import { formatComputerFeaturePickerSentence } from "../../features/agent/computerFeatureUpgradeState";
import type { ModelPickerComputerFeatureGap } from "./RuntimeFormV2ComputerUpgradeLine";

// Lazy-loaded so plain-node form tests do not import machineStore / useComputerUpgradeCard.
const RuntimeFormV2ComputerUpgradeLine = lazy(() => import("./RuntimeFormV2ComputerUpgradeLine").then((m) => ({ default: m.RuntimeFormV2ComputerUpgradeLine })));

function serverListedBuiltInModelId(providerId: unknown, modelText: string): string | null {
  const trimmed = modelText.trim();
  if (!trimmed) return null;
  if (typeof providerId === "string" && providerId.trim().length > 0) {
    const providerKey = providerId.trim();
    if (!(providerKey in PI_BUILTIN_PROVIDER_MODELS)) return null;
    const models = PI_BUILTIN_PROVIDER_MODELS[providerKey] ?? [];
    if (models.some((candidate) => candidate.id === trimmed)) return trimmed;
    const prefixed = `${providerKey}/${trimmed}`;
    if (models.some((candidate) => candidate.id === prefixed)) return prefixed;
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const inferredProvider = trimmed.slice(0, slash);
    const models = PI_BUILTIN_PROVIDER_MODELS[inferredProvider] ?? [];
    if (models.some((candidate) => candidate.id === trimmed)) return trimmed;
  }
  return null;
}

function sourceHasLiveBuiltInModels(source: RuntimeFormV2Sources[string] | undefined): boolean {
  if (!source || source.status !== "live") return false;
  if (Array.isArray(source.options) && source.options.length > 0) return true;
  if (source.optionsByParent && typeof source.optionsByParent === "object") {
    return Object.values(source.optionsByParent).some((list) => Array.isArray(list) && list.length > 0);
  }
  return false;
}

const RUNTIME_FORM_V2_EMPTY_CHOICE = "__runtime_form_v2_default__";

const NO_RUNTIME_OPTIONS: RuntimeOption[] = [];

const EMPTY_STRING_MAP: Record<string, string> = {};

/** One protocol v2 field, rendered by its kind. */
export function RuntimeFormV2FieldControl({
  runtimeId,
  field,
  sources,
  values,
  onChange,
  error,
  editing,
  onRetrySource,
  retryingSourceIds,
}: {
  runtimeId?: string;
  field: RuntimeFormV2Field;
  sources: RuntimeFormV2Sources;
  values: RuntimeFormV2Values;
  onChange: (key: string, value: RuntimeFormV2Value) => void;
  error: string | undefined;
  editing: boolean;
  onRetrySource?: (sourceId: string, options?: { force?: boolean }) => void;
  retryingSourceIds: readonly string[];
}) {
  const { formatMessage } = useIntl();
  const upgradeTarget = useContext(RuntimeUpgradeTargetContext);
  const fieldKey = field.key;
  const choices = useMemo(() => runtimeFormV2Choices(field, sources, values), [field, sources, values]);
  const value = values[fieldKey];
  const text = typeof value === "string" ? value : "";
  const secretKept = editing && field.kind === "secret";
  const isModelField = fieldKey === "model";
  const effectiveRuntimeId = runtimeId ?? upgradeTarget?.runtimeId;
  const computerVersion = upgradeTarget?.computerVersion ?? null;
  const toRuntimeOptionV2 = useCallback((option: RuntimeFormV2ChoiceOption): RuntimeOption => {
    const icon = isModelField && modelVendorIconId(option.value, { label: option.label })
      ? <ModelVendorIcon modelId={option.value} label={option.label} className="size-4 text-foreground-muted" />
      : undefined;
    const minComputerVersion = isModelField && effectiveRuntimeId
      ? staticComputerModelOptionMinVersion({
          runtime: effectiveRuntimeId,
          model: option.value,
          computerVersion,
        })
      : null;
    const minRequirement = minComputerVersion
      ? formatMessage({ id: "agent.runtimeFormV2.computerVersion.needsVersion" }, { min: minComputerVersion })
      : null;
    const description = option.description && minRequirement
      ? formatMessage(
          { id: "agent.runtimeFormV2.computerVersion.optionMetaJoin" },
          { description: option.description, requirement: minRequirement },
        )
      : (option.description ?? minRequirement ?? undefined);
    return {
      value: option.value,
      label: option.label,
      ...(description ? { description } : {}),
      ...(option.unavailable === true ? { disabled: true } : {}),
      ...(icon ? { icon } : {}),
    };
  }, [computerVersion, effectiveRuntimeId, formatMessage, isModelField]);
  // Every field bound to an option source (the Computer's models) gets a
  // bottom-of-list "Refresh list" action inside the dropdown (v5 unified
  // refresh UX): it re-requests the source with `?refresh=1`, bypassing cache.
  const sourceId = field.kind !== "derived_select" ? field.optionSourceId : undefined;
  const sourceStatus = runtimeFormV2SourceStatus(field, sources);
  const refreshing = sourceId !== undefined && retryingSourceIds.includes(sourceId);
  const handleRefreshSource = useCallback(() => {
    if (sourceId) onRetrySource?.(sourceId);
  }, [onRetrySource, sourceId]);
  const refreshAction = useMemo(
    () => (sourceId && onRetrySource
      ? {
          label: formatMessage({ id: "agent.runtimeFormV2.refreshList" }),
          runningLabel: formatMessage({ id: "agent.runtimeFormV2.refreshingList" }),
          refreshing,
          onRefresh: handleRefreshSource,
          testId: `runtime-form-v2-refresh-source-${fieldKey}`,
        }
      : undefined),
    [fieldKey, formatMessage, handleRefreshSource, onRetrySource, refreshing, sourceId],
  );
  // `OptionSource.unavailableOptions`: models this Computer's runtime listed as
  // disabled, a disabled group after the list ("Not available on this
  // computer"). The reason is plain text.
  const unavailableSource = field.kind !== "derived_select" && field.optionSourceId ? sources[field.optionSourceId]?.unavailableOptions : undefined;
  const servedSuggestedVersions = useServedSuggestedVersions((s) => s.manifest);
  const modelUpgradeHint = useMemo(
    () => (fieldKey === "model"
      ? resolveModelUpgradeHint({
          runtimeId: effectiveRuntimeId,
          installedVersion: upgradeTarget?.runtimeVersion,
          sourceStatus,
          unavailableOptions: unavailableSource,
          servedSuggestedVersions,
        })
      : null),
    [effectiveRuntimeId, fieldKey, servedSuggestedVersions, sourceStatus, unavailableSource, upgradeTarget?.runtimeVersion],
  );
  // #proj-runtime:#150: Computer-version notice for the selected model:
  // - Advisory: Antigravity explicit model on Computer < 1.25.8 (warns, saving stays allowed).
  // - Blocked (editing only): Built-in server-listed model absent from this Computer's live catalog.
  const computerFeatureGap = useMemo<ModelPickerComputerFeatureGap | null>(() => {
    if (!isModelField || !effectiveRuntimeId || !text.trim()) return null;
    const staticGap = staticComputerFeatureRequirementForAgent({
      runtime: effectiveRuntimeId,
      model: text,
      computerVersion,
    });
    if (staticGap) {
      return {
        behaviour: "advisory",
        runtime: effectiveRuntimeId,
        model: text.trim(),
        minVersion: staticGap.minVersion,
        currentVersion: staticGap.currentVersion,
      };
    }
    if (
      editing
      && effectiveRuntimeId === "builtin"
      && sourceId
      && sourceHasLiveBuiltInModels(sources[sourceId])
      && choices?.kind === "select"
    ) {
      const listedId = serverListedBuiltInModelId(values.providerId, text);
      if (listedId && !choices.options.some((option) => option.value === text || option.value === listedId)) {
        return {
          behaviour: "blocked",
          runtime: "builtin",
          model: listedId,
          minVersion: null,
          currentVersion: normalizeComputerReleaseVersion(computerVersion),
        };
      }
    }
    return null;
  }, [choices, computerVersion, editing, effectiveRuntimeId, isModelField, sourceId, sources, text, values.providerId]);
  const hasBelowStatusLine = Boolean(
    ((sourceStatus || modelUpgradeHint) && field.kind !== "derived_select" && field.optionSourceId)
    || computerFeatureGap,
  );
  // Server hint copy may carry inline Markdown links (https only). When a
  // source status or upgrade hint is shown directly below the control, it takes
  // the single message slot instead of stacking the generic server field hint.
  const fieldHint = useMemo(() => (field.hint ? <RuntimeFormV2HintText hint={field.hint} /> : undefined), [field.hint]);
  const modelHintId = fieldKey === "model" ? runtimeModelHintId(runtimeId, text) : null;
  const modelHint = modelHintId ? formatMessage({ id: modelHintId }) : undefined;
  const hint = secretKept
    ? formatMessage({ id: "agent.runtimeFormV2.secretKept" })
    : (modelHint ?? (hasBelowStatusLine ? undefined : fieldHint));
  const required = isRuntimeFormV2FieldRequired(field, values) && !secretKept;
  const common = useMemo(
    () => ({
      label: field.label,
      hint,
      required,
      error,
      ...(hasBelowStatusLine ? { reserveMessage: false } : {}),
    }),
    [field.label, hint, required, error, hasBelowStatusLine],
  );
  const unavailableOptions = useMemo((): RuntimeOption[] => {
    if (!Array.isArray(unavailableSource)) return NO_RUNTIME_OPTIONS;
    const group = formatMessage({ id: "agent.runtimeModels.unavailableGroup" });
    const runtimeName = effectiveRuntimeId ? getRuntimeDisplayName(effectiveRuntimeId) : "";
    return unavailableSource
      .filter((option) => typeof option?.value === "string" && option.value !== "")
      .map((option) => {
        const classified = classifyUnavailableModelReason(option.reason);
        const description = classified === null
          ? undefined
          : classified.kind === "upgrade_version" && runtimeName
            ? formatMessage(
                { id: "agent.runtimeFormV2.upgradeHint.unavailableReasonVersion" },
                { runtime: runtimeName, version: classified.version },
              )
            : classified.kind === "upgrade_generic" && runtimeName
              ? formatMessage(
                  { id: "agent.runtimeFormV2.upgradeHint.unavailableReason" },
                  { runtime: runtimeName },
                )
              : option.reason;
        const label = typeof option.label === "string" && option.label ? option.label : option.value;
        const icon = isModelField && modelVendorIconId(option.value, { label })
          ? <ModelVendorIcon modelId={option.value} label={label} className="size-4 text-foreground-muted" />
          : undefined;
        return {
          value: option.value,
          label,
          disabled: true,
          group,
          ...(description ? { description } : {}),
          ...(icon ? { icon } : {}),
        };
      });
  }, [effectiveRuntimeId, unavailableSource, formatMessage, isModelField]);
  const listedOptions = useMemo(
    () => (choices?.kind === "select" ? choices.options.map(toRuntimeOptionV2) : NO_RUNTIME_OPTIONS),
    [choices, toRuntimeOptionV2],
  );
  const selectOptions = useMemo((): RuntimeOption[] => (choices?.kind === "select"
    ? [
        ...(choices.allowEmpty ? [{ value: RUNTIME_FORM_V2_EMPTY_CHOICE, label: formatMessage({ id: "agent.runtimeConfig.default" }) }] : []),
        ...listedOptions,
        ...(text && !choices.options.some((option) => option.value === text) ? [{ value: text, label: text, disabled: true }] : []),
      ]
    : NO_RUNTIME_OPTIONS), [choices, listedOptions, text, formatMessage]);
  const emptyOption = useMemo(
    (): RuntimeOption => ({ value: RUNTIME_FORM_V2_EMPTY_CHOICE, label: formatMessage({ id: "agent.runtimeConfig.default" }) }),
    [formatMessage],
  );
  const handleValueChange = useCallback(
    (next: RuntimeFormV2Value) => onChange(fieldKey, next),
    [onChange, fieldKey],
  );
  const handleCheckedChange = useCallback(
    (checked: boolean) => onChange(fieldKey, checked === true),
    [onChange, fieldKey],
  );
  const handleSelectChange = useCallback(
    (next: string) => onChange(fieldKey, next === RUNTIME_FORM_V2_EMPTY_CHOICE ? "" : next),
    [onChange, fieldKey],
  );
  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => onChange(fieldKey, event.target.value),
    [onChange, fieldKey],
  );
  const testId = `runtime-form-v2-${fieldKey}`;
  // A boolean's field has no label of its own: point the checkbox at the
  // option card's title so it is announced by the option's name
  // (runtimeChoiceCards.behavior.test.tsx (removed in the 2026-11 web DOM test prune)).
  const optionTitleId = useId();
  switch (field.kind) {
    case "unsupported":
      return required ? (
        <Field {...common} adopt={false}>
          <p className="text-callout text-foreground-muted" data-testid={testId}>
            {formatMessage({ id: "agent.runtimeFormV2.updateToEdit" })}
          </p>
        </Field>
      ) : null;
    case "boolean":
      // The option card carries the field's hint as its description, so the
      // field below does not repeat it.
      return (
        <Field {...common} label={undefined} hint={undefined} adopt={false}>
          <Card variant="option" render={<label />}>
            <CardHeader>
              <CardLeading>
                <Checkbox checked={value === true} onCheckedChange={handleCheckedChange} aria-labelledby={optionTitleId} data-testid={testId} />
              </CardLeading>
              <CardTitle id={optionTitleId}>{field.label}</CardTitle>
              {fieldHint && <CardDescription>{helperText(fieldHint, { why: "consequence", about: "runtime setting" })}</CardDescription>}
            </CardHeader>
          </Card>
        </Field>
      );
    case "string_map":
      return (
        <RuntimeFormV2StringMapField
          value={value && typeof value === "object" ? value : EMPTY_STRING_MAP}
          label={field.label}
          hint={fieldHint}
          onChange={handleValueChange}
          allowCopyFromAgent={field.key === "envVars"}
        />
      );
    default: {
      const status = sourceStatus;
      const sourceLine = (status || modelUpgradeHint) && field.optionSourceId ? (
        <RuntimeFormV2SourceStatusLine
          status={status}
          upgradeHint={modelUpgradeHint}
          runtimeId={effectiveRuntimeId}
          sourceId={field.optionSourceId}
          testId={testId}
          onRetrySource={onRetrySource}
          retrying={retryingSourceIds.includes(field.optionSourceId)}
        />
      ) : null;
      const computerVersionLine = computerFeatureGap ? (() => {
        const fallbackSentence = formatComputerFeaturePickerSentence(formatMessage, {
          behaviour: computerFeatureGap.behaviour,
          runtime: computerFeatureGap.runtime,
          model: computerFeatureGap.model,
          minVersion: computerFeatureGap.minVersion,
          currentVersion: computerFeatureGap.currentVersion,
          computerName: null,
          resolution: { kind: "reading" },
        });
        const fallbackNode = (
          <div
            className={`mt-1.5 text-caption ${computerFeatureGap.behaviour === "blocked" ? "text-danger-strong" : "text-foreground-secondary"}`}
            data-testid={`${testId}-computer-version-notice`}
            data-computer-feature-behaviour={computerFeatureGap.behaviour}
          >
            <p>{fallbackSentence}</p>
          </div>
        );
        return upgradeTarget?.machineId ? (
          <Suspense fallback={fallbackNode}>
            <RuntimeFormV2ComputerUpgradeLine
              machineId={upgradeTarget.machineId}
              gap={computerFeatureGap}
              testId={testId}
            />
          </Suspense>
        ) : fallbackNode;
      })() : null;
      const statusLine = sourceLine && computerVersionLine
        ? <>{sourceLine}{computerVersionLine}</>
        : (computerVersionLine ?? sourceLine);
      if (choices?.kind === "select") {
        if (field.kind === "derived_select" && choices.options.length === 0) {
          // An effort list with nothing to offer stays visible when the
          // Computer says why: the model takes no effort, or its levels could
          // not be read (the runtime's reason, plain text). The control shows
          // the value in effect (Default) and cannot change; the hint, in
          // readable ink, says why. Unexplained (an older Computer): hidden.
          const effortUnavailable = runtimeFormV2EffortUnavailable(field, sources, values);
          if (!effortUnavailable) return null;
          const effortHint = effortUnavailable.kind === "unreadable"
            ? formatMessage({ id: "agent.runtimeFormV2.effortUnreadable" }, { reason: effortUnavailable.reason })
            : formatMessage({ id: "agent.runtimeFormV2.effortNotSupported" });
          return (
            <Field {...common} hint={effortHint}>
              <RuntimeSelectControl
                value={RUNTIME_FORM_V2_EMPTY_CHOICE}
                onValueChange={handleSelectChange}
                options={selectOptions}
                placeholder={field.placeholder ?? field.label}
                testId={testId}
                disabled
              />
            </Field>
          );
        }
        // A list the Computer reports (models) can be long: search it. A custom
        // value field types into the same box. Short fixed lists stay a select.
        if (choices.allowCustom || (field.optionSourceId && field.kind !== "derived_select")) {
          return (
            <RuntimeFormV2ChoiceCombobox
              common={common}
              options={listedOptions}
              value={text}
              onValueChange={handleValueChange}
              emptyOption={choices.allowEmpty ? emptyOption : undefined}
              unavailableOptions={unavailableOptions}
              refreshAction={refreshAction}
              allowCustom={choices.allowCustom}
              // A value not in the list of a field that takes a typed one is
              // the person's own model id: shown as custom, not as a saved
              // value the list lost.
              customValue={isTypedCustomValue(choices.allowCustom, text, listedOptions)}
              placeholder={field.placeholder ?? field.label}
              testId={testId}
              belowControl={statusLine}
            />
          );
        }
        return (
          <Field {...common} belowControl={statusLine}>
            <RuntimeSelectControl
              value={text || (choices.allowEmpty ? RUNTIME_FORM_V2_EMPTY_CHOICE : "")}
              onValueChange={handleSelectChange}
              options={selectOptions}
              placeholder={field.placeholder ?? field.label}
              testId={testId}
            />
          </Field>
        );
      }
      return (
        <Field {...common}>
          <Input
            type={field.kind === "secret" ? "password" : field.kind === "url" ? "url" : "text"}
            value={text}
            onChange={handleInputChange}
            placeholder={field.placeholder}
            autoComplete={field.kind === "secret" ? "off" : undefined}
            data-testid={testId}
          />
        </Field>
      );
    }
  }
}
