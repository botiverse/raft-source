import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Fragment, useCallback, useContext, useMemo, useState } from "react";
import {
  isRuntimeFormV2FieldVisible,
  runtimeFormV2AdvancedStartsOpen,
  validateRuntimeFormV2,
} from "@botiverse/raft-runtime-form";
import type {
  ParsedRuntimeFormV2,
  RuntimeFormV2Field,
  RuntimeFormV2Sources,
  RuntimeFormV2Value,
  RuntimeFormV2Values,
} from "@botiverse/raft-runtime-form";
import type { RuntimeFormV2State } from "../../hooks/useRuntimeFormV2";
import { useIntl } from "react-intl";
import { Badge, Button, Select, SelectActionItem, SelectContent, SelectGroup, SelectGroupLabel, SelectIcon, SelectItem, SelectItemDescription, SelectItemIndicator, SelectItemText, SelectList, SelectSeparator, SelectTrigger, SelectValue, TextLink, TextSans, helperText } from "@botiverse/raft-ui";
import StableField from "./StableField";
import Banner from "../ui/Banner";
import SectionEyebrow from "../ui/SectionEyebrow";
import { KeyValueAddButton } from "../ui/KeyValueInput";
import Tooltip from "../ui/Tooltip";
import { CopyEnvVarsFromAgentMenu } from "./CopyEnvVarsFromAgentMenu";
import { RuntimeEnvVarsCopyContext } from "./runtimeEnvVarsCopyContext";
import type { RuntimeEnvVarsCopySource } from "./runtimeEnvVarsCopyContext";
import { mergeCopiedEnvVars } from "./copyAgentEnvVars";
import type { CopyableAgentEnvVars } from "./copyAgentEnvVars";
import { RuntimeEnvVarRow } from "./RuntimeEnvVarRow";
import { RuntimeFormV2FieldControl } from "./RuntimeFormV2FieldControl";
import { useRuntimeFormRescan } from "./useRuntimeFormRescan";
import { RuntimeBrandIcon } from "../icons/RuntimeBrandIcon";
import { RuntimeUpgradeTargetContext } from "../../features/computer/runtimeUpgradeTarget";
import type { RuntimeUpgradeTarget } from "../../features/computer/runtimeUpgradeTarget";

/** Stable fallbacks for optional props, so a defaulted prop keeps one identity
 *  across renders instead of a fresh `[]` each time. */
const NO_SOURCE_IDS: readonly string[] = [];

/**
 * Field-level action (rescan / retry).
 *
 * raft-ui owns the whole appearance: `icon` is the ghost 32px icon button that
 * sits in a field's label row, `link` is a TextLink inside a status sentence,
 * so `strong`. `className` is deliberately not accepted, so no callsite style
 * lands on top of either.
 */
export function FieldAction({ tone, children, ...props }: {
  tone: "icon" | "link";
  children: React.ReactNode;
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "className">) {
  return tone === "icon"
    ? <Button variant="ghost" size="icon-md" className="ml-auto" {...props}>{children}</Button>
    : <TextLink variant="strong" {...props}>{children}</TextLink>;
}

/** Every field in this form is a reserved-row field (StableField). */
export const Field = StableField;

export interface RuntimeOption {
  value: string;
  label: string;
  disabled?: boolean;
  /** Optional visible group label. Contiguous groups preserve caller order. */
  group?: string;
  /** Optional secondary line (e.g. per-effort reasoning-level description). */
  description?: string;
  /** A Recommended badge after the label, in the list only: it helps pick, and the
   *  closed field has already been picked. */
  recommended?: boolean;
  /** A Limited badge in the same place and style: the runtime can't take new
   *  messages while it is working (isLimitedRuntime). Never with `recommended`. */
  limited?: boolean;
  /** What the runtime lacks in Raft (runtimeCapabilityHint.ts): the field's
   *  description once it is the chosen value, never in the list, which shows
   *  the names alone (cindyz, #triage:#524). */
  hint?: string;
  /** What this computer lacks for it (" (not installed)"), after the label and
   *  any badge. Always in the closed field; in the list unless
   *  `availabilitySuffixInList` is false (its group heading says it). */
  availabilitySuffix?: string;
  availabilitySuffixInList?: boolean;
  /** Optional leading decorative brand icon (runtime or AI model vendor). */
  icon?: ReactNode;
}

function commitRuntimeSelectValue(
  options: readonly RuntimeOption[],
  nextValue: string | null,
  onValueChange: (value: string) => void,
) {
  if (nextValue == null) return;
  const nextOption = options.find((option) => option.value === nextValue);
  if (!nextOption || nextOption.disabled) return;
  onValueChange(nextValue);
}

/** Test-only alias for the guard used by the real Select callback. A disabled
 *  item is normally unreachable through pointer/keyboard input, but the write
 *  boundary must also reject a value injected below that visual layer. */
export { commitRuntimeSelectValue as commitRuntimeSelectValueForTest };

/** A second line that only repeats the label in another case (GPT-6-Astra /
 *  gpt-6-astra) adds nothing but height: show it only when it says more. */
function addsToLabel(label: string, description: string | undefined): description is string {
  return Boolean(description) && description!.toLowerCase() !== label.toLowerCase();
}

/** An option's label: the name, in the list the Recommended or Limited badge
 *  when it has one, then what this computer lacks for it. The space keeps
 *  "Codex Recommended" two words in the accessible name and is the gap you
 *  see. `inList` drops a suffix the group heading already says; the closed
 *  field has no heading, so it keeps it. */
function runtimeOptionLabel(option: RuntimeOption, inList: boolean): ReactNode {
  const suffix = inList && option.availabilitySuffixInList === false ? "" : option.availabilitySuffix ?? "";
  const badge = !inList ? null : option.recommended ? <RecommendedBadge /> : option.limited ? <LimitedBadge /> : null;
  if (!badge && !option.icon) return option.label + suffix;
  if (!option.icon) return <span data-slot="runtime-option-label">{option.label}{" "}{badge}{suffix}</span>;
  return (
    <span className="flex min-w-0 max-w-full items-center gap-2" data-slot="runtime-option-label">
      {option.icon}
      <span className="min-w-0 truncate">
        {option.label}
        {badge ? <>{" "}{badge}</> : null}
        {suffix}
      </span>
    </span>
  );
}

/** Raft DS Badge: "Recommended" after an option's name, a hairline label in the default color. */
function RecommendedBadge() {
  const { formatMessage } = useIntl();
  return <Badge appearance="outline">{formatMessage({ id: "onboarding.computerRuntime.recommended" })}</Badge>;
}

/** Raft DS Badge: "Limited" in Recommended's place, the same hairline label (cindyz: one badge style for both). */
function LimitedBadge() {
  const { formatMessage } = useIntl();
  return <Badge appearance="outline">{formatMessage({ id: "runtime.picker.limited" })}</Badge>;
}

function renderSelectOption(option: RuntimeOption) {
  return (
    <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
      <SelectItemText>{runtimeOptionLabel(option, true)}</SelectItemText>
      {addsToLabel(option.label, option.description) ? (
        // The runtime's own words for what choosing it changes (an effort's reasoning depth, why a model can't be chosen).
        <SelectItemDescription>{helperText(option.description, { why: "consequence", about: "runtime option" })}</SelectItemDescription>
      ) : null}
      <SelectItemIndicator />
    </SelectItem>
  );
}

function renderSelectItems(options: readonly RuntimeOption[]) {
  if (!options.some((option) => option.group)) {
    return options.map(renderSelectOption);
  }
  const groups: Array<{ label: string; options: RuntimeOption[] }> = [];
  for (const option of options) {
    const label = option.group ?? "";
    const tail = groups.at(-1);
    if (!tail || tail.label !== label) groups.push({ label, options: [option] });
    else tail.options.push(option);
  }
  // A separator goes between groups, not under a heading (Raft DS Select).
  return groups.map((group, index) => (
    <Fragment key={group.label || `ungrouped-${index}`}>
      {index > 0 ? <SelectSeparator /> : null}
      {group.label ? (
        <SelectGroup>
          <SelectGroupLabel>{group.label}</SelectGroupLabel>
          {group.options.map(renderSelectOption)}
        </SelectGroup>
      ) : group.options.map(renderSelectOption)}
    </Fragment>
  ));
}

/** A row at the end of a runtime select's list that changes what the list
 *  shows (Show All Supported / Show Installed Only). It is not a value. */
export interface RuntimeSelectListAction {
  /** Says what pressing it does: Show All Supported, or Show Installed Only. */
  label: string;
  onToggle: () => void;
}

/**
 * The list action row: raft-ui's SelectActionItem, last in the list after a
 * separator. Arrow keys and typeahead reach it like an option; pressing it runs
 * the toggle, never becomes the value, and leaves the list open.
 */
function RuntimeSelectListActionRow({ action }: { action: RuntimeSelectListAction }) {
  return (
    <>
      <SelectSeparator />
      <SelectActionItem
        data-testid="runtime-picker-show-all"
        onAction={action.onToggle}
      >
        {action.label}
      </SelectActionItem>
    </>
  );
}

/** Test-only alias. Exported so a tooth can drive the select-only field shape
 *  directly: the invalid mark crosses StableField → this component →
 *  SelectTrigger, and a component silently swallows props it does not declare,
 *  so the end of that chain needs asserting somewhere. */
export { RuntimeSelectControl as RuntimeSelectControlForTest };

export function RuntimeSelectControl({
  value,
  onValueChange,
  options,
  placeholder,
  testId,
  listAction,
  disabled = false,
  "data-invalid": dataInvalid,
  "aria-describedby": ariaDescribedBy,
  "aria-required": ariaRequired,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly RuntimeOption[];
  placeholder: string;
  testId?: string;
  /** A row after the options that changes what the list shows; see RuntimeSelectListActionRow. */
  listAction?: RuntimeSelectListAction;
  /** Shown but not changeable (Raft DS States: disabled); the field's hint says why. */
  disabled?: boolean;
  /** Set by StableField when this select is the field's adopted control and the
   *  field is in error. Accepted EXPLICITLY and forwarded to the trigger: a
   *  component silently swallows unknown props, so without this the mark reached
   *  `RuntimeSelectControl` and stopped there — a select-only field would show
   *  its error while announcing itself perfectly valid. The trigger is the
   *  focusable element, carries the `data-invalid:` styling variants, and derives
   *  `aria-invalid` from this same prop. */
  "data-invalid"?: string;
  /** Likewise, and for the same swallowing reason. Now that the message row is
   *  associated with the ADOPTED control by hand rather than broadcast through
   *  Field context, a select that is its field's control gets its description
   *  only if this component passes it along. Caught by the visual suite's
   *  "every field's control is wired" check, not by the unit teeth. */
  "aria-describedby"?: string;
  /** Likewise: a required field's label carries no mark, so the trigger says it. */
  "aria-required"?: "true";
}) {
  const handleValueChange = useCallback(
    (nextValue: string | null) => commitRuntimeSelectValue(options, nextValue, onValueChange),
    [options, onValueChange],
  );
  // The trigger says what the computer lacks too (and draws any leading brand
  // icon); `items` labels stay the plain name for type-to-search.
  const hasDecoratedLabel = options.some((option) => option.availabilitySuffix || option.icon);
  const renderValue = useCallback((selected: unknown) => {
    const option = options.find((candidate) => candidate.value === selected);
    return option ? runtimeOptionLabel(option, false) : placeholder;
  }, [options, placeholder]);
  return (
    <Select
      // `chrome` lives on the Select ROOT and reaches the portal popup through
      // context, so the trigger and its options share the field type contract.
      // Never restate field metrics as classes on the trigger or the popup.
      chrome="field"
      value={value}
      onValueChange={handleValueChange}
      items={options}
      disabled={disabled}
    >
      <SelectTrigger className="w-full" data-testid={testId} data-invalid={dataInvalid} aria-describedby={ariaDescribedBy} aria-required={ariaRequired}>
        <SelectValue placeholder={placeholder}>{hasDecoratedLabel ? renderValue : undefined}</SelectValue>
        <SelectIcon />
      </SelectTrigger>
      {/* With a list action the popup is a column and the list may shrink: in a
          short window the list scrolls inside the popup instead of being cut
          off below it, so its last row, the action, stays reachable. */}
      <SelectContent className={listAction ? "flex flex-col" : undefined}>
        <SelectList className={listAction ? "min-h-0" : undefined}>
          {renderSelectItems(options)}
          {listAction ? <RuntimeSelectListActionRow action={listAction} /> : null}
        </SelectList>
      </SelectContent>
    </Select>
  );
}

export interface EnvVarEntry {
  key: string;
  value: string;
}

function runtimeFormUnavailableMessageId(
  loading: boolean,
  error: boolean,
) {
  if (loading) return "agent.runtimeConfig.schemaLoading";
  return error
    ? "agent.runtimeConfig.schemaErrorRefresh"
    : "agent.runtimeConfig.schemaUnavailable";
}

/** Why the runtime's form is not shown yet. Loading is information (cyan);
 *  an error or a missing form is a recoverable problem (orange). */
function RuntimeFormUnavailableNotice({ loading, error, onRetry }: {
  loading: boolean;
  error: boolean;
  /** Load the whole form again; offered only for a failed load. */
  onRetry?: () => void;
}) {
  const { formatMessage } = useIntl();
  return (
    <Banner
      intent={loading ? "info" : "warning"}
      data-testid="schema-runtime-unavailable"
      actions={!loading && error && onRetry ? (
        <Button type="button" variant="outline" size="md" onClick={onRetry} data-testid="runtime-form-v2-reload">
          {formatMessage({ id: "agent.runtimeFormV2.retry" })}
        </Button>
      ) : undefined}
    >
      {formatMessage({ id: runtimeFormUnavailableMessageId(loading, error) })}
    </Banner>
  );
}

/**
 * The "More" / "Advanced" disclosure: a collapsible section title
 * (DS `button.rf-section__title`) — 13/18 700 ink-3, sentence case, a 14px
 * chevron, and `aria-expanded` saying whether the group below is open.
 */
export function RuntimeDisclosureToggle({ open, onOpenChange, children }: {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const handleClick = useCallback(() => onOpenChange?.(!open), [onOpenChange, open]);
  return (
    <SectionEyebrow
      as="button"
      onClick={handleClick}
      aria-expanded={open}
      className="flex items-center gap-2 rounded-control outline-none hover:text-foreground focus-visible:shadow-focus"
    >
      {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      {children}
    </SectionEyebrow>
  );
}

export function RuntimeEnvVarsField({
  entries,
  onChange,
  optional,
  hint,
  label,
  copySource = null,
}: {
  entries: EnvVarEntry[];
  onChange: (entries: EnvVarEntry[]) => void;
  optional?: boolean;
  hint?: ReactNode;
  /** The form's title for the field. */
  label: string;
  /** #proj-runtime:#99: same-Computer agents whose env vars can be appended into this field. */
  copySource?: RuntimeEnvVarsCopySource | null;
}) {
  const { formatMessage } = useIntl();
  const currentResetKey = copySource?.resetKey ?? null;
  const [prevResetKey, setPrevResetKey] = useState<string | null>(currentResetKey);
  const [copyFeedback, setCopyFeedback] = useState<{
    agentName: string;
    addedCount: number;
    keptKeys: string[];
  } | null>(null);
  if (prevResetKey !== currentResetKey) {
    setPrevResetKey(currentResetKey);
    if (copyFeedback !== null) setCopyFeedback(null);
  }
  const activeFeedback = currentResetKey === prevResetKey ? copyFeedback : null;
  const handleKeyChange = useCallback((index: number, key: string) => {
    const updated = [...entries];
    updated[index] = { ...updated[index], key };
    onChange(updated);
  }, [entries, onChange]);
  const handleValueChange = useCallback((index: number, value: string) => {
    const updated = [...entries];
    updated[index] = { ...updated[index], value };
    onChange(updated);
  }, [entries, onChange]);
  const handleRemove = useCallback((index: number) => {
    onChange(entries.filter((_, i) => i !== index));
  }, [entries, onChange]);
  const handleAdd = useCallback(() => {
    onChange([...entries, { key: "", value: "" }]);
  }, [entries, onChange]);
  const handleCopyFromAgent = useCallback((candidate: CopyableAgentEnvVars) => {
    const merged = mergeCopiedEnvVars(entries, candidate.entries);
    if (merged.addedCount > 0) onChange(merged.next);
    if (copySource) {
      setCopyFeedback({
        agentName: candidate.name,
        addedCount: merged.addedCount,
        keptKeys: merged.keptKeys,
      });
    }
  }, [copySource, entries, onChange]);
  const hasCopyCandidates = Boolean(copySource && copySource.candidates.length > 0);
  const feedbackContent = activeFeedback
    ? (() => {
        const namesNode = <span key="names" className="font-mono">{activeFeedback.keptKeys.join(", ")}</span>;
        if (activeFeedback.addedCount > 0) {
          return activeFeedback.keptKeys.length > 0
            ? formatMessage(
                { id: "agent.runtimeConfig.copyFromAgentCopiedKept" },
                { count: activeFeedback.addedCount, agent: activeFeedback.agentName, names: namesNode },
              )
            : formatMessage(
                { id: "agent.runtimeConfig.copyFromAgentCopied" },
                { count: activeFeedback.addedCount, agent: activeFeedback.agentName },
              );
        }
        return activeFeedback.keptKeys.length > 0
          ? formatMessage(
              { id: "agent.runtimeConfig.copyFromAgentNothingNewKept" },
              { agent: activeFeedback.agentName, names: namesNode },
            )
          : formatMessage(
              { id: "agent.runtimeConfig.copyFromAgentNothingNew" },
              { agent: activeFeedback.agentName },
            );
      })()
    : null;
  return (
    <Field label={label} optional={optional} adopt={false}>
      {hint && <p className="mb-2 -mt-1 text-caption text-foreground-hint">{hint}</p>}
      <div className="stack-y-2">
        {entries.map((entry, index) => (
          <RuntimeEnvVarRow
            key={index}
            index={index}
            entry={entry}
            onKeyChange={handleKeyChange}
            onValueChange={handleValueChange}
            onRemove={handleRemove}
          />
        ))}
        {hasCopyCandidates && copySource ? (
          <div className="flex flex-wrap items-center gap-2">
            <KeyValueAddButton
              label={formatMessage({ id: "agent.runtimeConfig.addVariable" })}
              onClick={handleAdd}
            />
            <CopyEnvVarsFromAgentMenu
              candidates={copySource.candidates}
              computerName={copySource.computerName}
              onPick={handleCopyFromAgent}
            />
          </div>
        ) : (
          <KeyValueAddButton
            label={formatMessage({ id: "agent.runtimeConfig.addVariable" })}
            onClick={handleAdd}
          />
        )}
        {feedbackContent ? (
          <TextSans size="caption" variant="muted" role="status" data-testid="env-vars-copy-status">
            {helperText(feedbackContent, { why: "consequence", about: "copied environment variables" })}
          </TextSans>
        ) : null}
      </div>
    </Field>
  );
}
interface RuntimeConfigFieldsProps {
  runtime: string;
  onRuntimeChange: (runtime: string) => void;
  runtimeOptions: RuntimeOption[];
  runtimeLabel?: string;
  /** The runtime field has no error or hint of its own, so its message row is
   *  only reserved space. Pass `false` where no neighbouring field's height has to
   *  match (Cindy's setup screen, where it read as a missing line). */
  reserveRuntimeMessage?: boolean;
  /** Inside the runtime field, under its description line: the runtime's
   *  sign-in notice (RuntimeSignInNotice). */
  runtimeBelowDescription?: ReactNode;
  /** Inside the runtime select's list, after the options: Show All Supported. */
  runtimeListAction?: RuntimeSelectListAction;
  /**
   * The selected runtime's protocol v2 form. Anything but a ready form (loading,
   * a failed load, a form this build cannot render, a runtime without a v2 form)
   * shows the form-unavailable notice in its place. Omit to render only the
   * runtime picker (no runtime selected yet, or the DEV-only preview).
   */
  runtimeFormV2?: {
    state: RuntimeFormV2State;
    values: RuntimeFormV2Values | null;
    onChange: (key: string, value: RuntimeFormV2Value) => void;
    serverErrors?: Record<string, string>;
    /** Edit: blank writeOnly fields keep the stored value. */
    editing?: boolean;
  };
  /**
   * Whether field-level validation errors are allowed to be VISIBLE yet.
   *
   * The errors themselves are always computed — submit still depends on them, so
   * gating this does not let an invalid form through. It only controls whether the
   * field has anything to say out loud, because a form that greets you in red
   * before you have typed a character is reporting your inaction as a mistake
   * (Cindy, acceptance on the onboarding Create Agent).
   *
   * Defaults to `true`: Agent Details and every other existing caller keeps the
   * behaviour it has today, and only a caller that owns a submit moment opts into
   * deferring. A default of `false` would silently hide errors on surfaces that
   * have no way to turn them back on.
   */
  showValidationErrors?: boolean;
  /**
   * The chosen Computer, required so every form decides it. The runtime
   * field's ↻ (re-detect its runtimes, useRuntimeFormRescan) comes from it,
   * shown while it is online to a viewer the rescan route lets ask, and it is
   * the Upgrade hints' target. `null` where no Computer is chosen (no ↻, no
   * Upgrade hints).
   */
  machineId: string | null;
  /**
   * The server, installed CLI version, and viewer permission for Upgrade hints
   * on the model field (with `machineId`).
   */
  upgradeServerId?: string | null;
  upgradeRuntimeVersion?: string | null;
  upgradeComputerVersion?: string | null;
  upgradeCanManage?: boolean;
  /**
   * #proj-runtime:#99: same-Computer copy source for "Copy from an agent" in
   * Advanced → Environment Variables. Omit where no Computer is chosen.
   */
  envVarsCopy?: RuntimeEnvVarsCopySource | null;
}

export default function RuntimeConfigFields({
  runtime,
  onRuntimeChange,
  runtimeOptions,
  runtimeLabel,
  reserveRuntimeMessage = true,
  runtimeBelowDescription,
  runtimeListAction,
  runtimeFormV2,
  showValidationErrors = true,
  machineId,
  upgradeServerId = null,
  upgradeRuntimeVersion = null,
  upgradeComputerVersion = null,
  upgradeCanManage,
  envVarsCopy = null,
}: RuntimeConfigFieldsProps) {
  const { rescan: rescanRuntimes, rescanning: runtimesRescanning } = useRuntimeFormRescan(machineId, runtimeFormV2?.state);
  const upgradeContext = useMemo<RuntimeUpgradeTarget | null>(() => (upgradeServerId && machineId && runtime
    ? {
        serverId: upgradeServerId,
        machineId,
        runtimeId: runtime,
        runtimeVersion: upgradeRuntimeVersion,
        computerVersion: upgradeComputerVersion,
        canManage: upgradeCanManage,
      }
    : null), [machineId, runtime, upgradeCanManage, upgradeComputerVersion, upgradeRuntimeVersion, upgradeServerId]);
  const { formatMessage } = useIntl();
  const effectiveRuntimeLabel = runtimeLabel ?? formatMessage({ id: "agent.runtimeConfig.runtime" });
  // The chosen runtime's hint is the field's description, which the trigger's
  // aria-describedby already names (StableField).
  const runtimeHint = runtimeOptions.find((option) => option.value === runtime)?.hint;
  const runtimeSelectOptions = useMemo(
    () => runtimeOptions.map((option) => (
      option.icon !== undefined
        ? option
        : { ...option, icon: <RuntimeBrandIcon runtimeId={option.value} className="size-4 text-foreground-muted" /> }
    )),
    [runtimeOptions],
  );

  return (
    <>
      <Field
        label={effectiveRuntimeLabel}
        required
        hint={runtimeHint}
        reserveMessage={reserveRuntimeMessage}
        belowDescription={runtimeBelowDescription}
        labelAccessory={rescanRuntimes ? (
          <Tooltip content={formatMessage({ id: "agent.runtimeConfig.rescanRuntimesTitle" })}>
            <FieldAction
              tone="icon"
              type="button"
              onClick={rescanRuntimes}
              disabled={runtimesRescanning}
              aria-label={formatMessage({ id: "agent.runtimeConfig.rescanRuntimesAria" })}
            >
              <RefreshCw size={14} className={runtimesRescanning ? "animate-spin" : ""} aria-hidden="true" />
            </FieldAction>
          </Tooltip>
        ) : undefined}
      >
        <RuntimeSelectControl
          value={runtime}
          onValueChange={onRuntimeChange}
          options={runtimeSelectOptions}
          listAction={runtimeListAction}
          placeholder={formatMessage({ id: "common.select.placeholder" })}
        />
      </Field>

      {runtimeFormV2 && (
        runtimeFormV2.state.status === "ready" && runtimeFormV2.values ? (
          <RuntimeUpgradeTargetContext.Provider value={upgradeContext}>
          <RuntimeEnvVarsCopyContext.Provider value={envVarsCopy}>
          <RuntimeFormV2Fields
            form={runtimeFormV2.state.form}
            sources={runtimeFormV2.state.sources}
            values={runtimeFormV2.values}
            onChange={runtimeFormV2.onChange}
            showValidationErrors={showValidationErrors}
            serverErrors={runtimeFormV2.serverErrors}
            editing={runtimeFormV2.editing}
            onRetrySource={runtimeFormV2.state.retrySource}
            retryingSourceIds={runtimeFormV2.state.retryingSourceIds}
          />
          </RuntimeEnvVarsCopyContext.Provider>
          </RuntimeUpgradeTargetContext.Provider>
        ) : (
          // "unsupported" (a form this build cannot render, or a runtime with no
          // v2 form) is neither loading nor a failed load: the plain
          // unavailable copy, without a retry that could not help.
          <RuntimeFormUnavailableNotice
            loading={runtimeFormV2.state.status === "loading" || runtimeFormV2.state.status === "idle"}
            error={runtimeFormV2.state.status === "error"}
            onRetry={runtimeFormV2.state.status === "error" ? runtimeFormV2.state.reload : undefined}
          />
        )
      )}
    </>
  );
}


/**
 * Protocol v2 form: rendered by field kind from the server's description, with
 * no field or runtime names in this component. State rules (defaults, cascade,
 * visibility, validation) live in @botiverse/raft-runtime-form so mobile follows
 * the same ones.
 */
export function RuntimeFormV2Fields({
  form,
  sources,
  values,
  onChange,
  showValidationErrors,
  serverErrors,
  editing = false,
  onRetrySource,
  retryingSourceIds = NO_SOURCE_IDS,
}: {
  form: ParsedRuntimeFormV2;
  sources: RuntimeFormV2Sources;
  values: RuntimeFormV2Values;
  onChange: (key: string, value: RuntimeFormV2Value) => void;
  showValidationErrors: boolean;
  /** Field key → message returned by the server for this submission. */
  serverErrors?: Record<string, string>;
  /** Edit: blank writeOnly (secret) fields keep the stored value. */
  editing?: boolean;
  /** `option_source.status`: re-request a source (`?refresh=1` unless `force: false`). */
  onRetrySource?: (sourceId: string, options?: { force?: boolean }) => void;
  retryingSourceIds?: readonly string[];
}) {
  const { formatMessage } = useIntl();
  // Renderer convention: Advanced opens whenever a visible field in it has a
  // value (on edit, or once one is set), so a value in effect is never
  // collapsed out of sight. Opened once per appearance; the user may collapse it.
  const advancedHasValue = runtimeFormV2AdvancedStartsOpen(form, values, sources);
  const [advancedOpen, setAdvancedOpen] = useState(advancedHasValue);
  const [sawAdvancedValue, setSawAdvancedValue] = useState(advancedHasValue);
  if (advancedHasValue !== sawAdvancedValue) {
    setSawAdvancedValue(advancedHasValue);
    if (advancedHasValue) setAdvancedOpen(true);
  }
  const errors = validateRuntimeFormV2(form, sources, values, { editing });
  const errorText = (key: string): string | undefined => {
    if (serverErrors?.[key]) return serverErrors[key];
    // Save is disabled while this holds, so it shows without a submit attempt.
    if (errors[key] === "secret_reentry_required") return formatMessage({ id: "agent.runtimeFormV2.secretReentryRequired" });
    if (!showValidationErrors || !errors[key]) return undefined;
    switch (errors[key]) {
      case "invalid_url": return formatMessage({ id: "agent.runtimeConfig.baseUrlInvalid" });
      case "not_a_choice": return formatMessage({ id: "agent.runtimeFormV2.notAChoice" });
      // The field itself says "Update Raft to edit this setting." and Save stays off (v2MissingRequired, v2EditBlocked): not twice.
      case "unsupported_required": return undefined;
      // The field's source status line already says why, with its retry.
      case "source_unavailable": return undefined;
      // v3: the value is an unavailable entry (a model on a list-only
      // source): shown selected, pick another to save. Saved provider
      // connections are gone from this client (useRuntimeFormV2 drops them),
      // so a connection code never reaches here; it reads as not a choice.
      case "connection_unavailable":
      case "option_unavailable": return formatMessage({ id: "agent.runtimeFormV2.notAChoice" });
      default: return formatMessage({ id: "agent.runtimeFormV2.required" });
    }
  };

  const renderField = (field: RuntimeFormV2Field) => (
    // An optional field whose source is unavailable is hidden (option_source.status).
    isRuntimeFormV2FieldVisible(field, values, sources) ? (
      <RuntimeFormV2FieldControl
        key={field.key}
        runtimeId={form.runtimeId}
        field={field}
        sources={sources}
        values={values}
        onChange={onChange}
        error={errorText(field.key)}
        // A secret that cannot keep the stored value is edited like on create:
        // required, without the "leave blank to keep" hint.
        editing={editing && errors[field.key] !== "secret_reentry_required"}
        onRetrySource={onRetrySource}
        retryingSourceIds={retryingSourceIds}
      />
    ) : null
  );

  const main = form.fields.filter((field) => !field.advanced);
  const advanced = form.fields.filter((field) => field.advanced);
  return (
    <>
      {main.map(renderField)}
      {advanced.length > 0 && (
        <div>
          <RuntimeDisclosureToggle open={advancedOpen} onOpenChange={setAdvancedOpen}>
            {formatMessage({ id: "agent.runtimeConfig.advanced" })}
          </RuntimeDisclosureToggle>
          {advancedOpen && (
            <div className="mt-3 stack-y-3 border-l border-line-hairline pl-3">
              {advanced.map(renderField)}
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** Key/value editor over a string map; keeps half-typed rows locally until they have a key. */
export function RuntimeFormV2StringMapField({
  value,
  label,
  hint,
  onChange,
  allowCopyFromAgent = false,
}: {
  value: Record<string, string>;
  /** The form's title for the field. */
  label: string;
  hint?: ReactNode;
  onChange: (next: Record<string, string>) => void;
  allowCopyFromAgent?: boolean;
}) {
  const copySource = useContext(RuntimeEnvVarsCopyContext);
  const [entries, setEntries] = useState<EnvVarEntry[]>(() => Object.entries(value).map(([key, item]) => ({ key, value: item })));
  const handleChange = useCallback((next: EnvVarEntry[]) => {
    setEntries(next);
    const map: Record<string, string> = {};
    for (const entry of next) if (entry.key.trim()) map[entry.key.trim()] = entry.value;
    onChange(map);
  }, [onChange]);
  return (
    <RuntimeEnvVarsField
      entries={entries}
      label={label}
      hint={hint}
      onChange={handleChange}
      copySource={allowCopyFromAgent ? copySource : null}
    />
  );
}
