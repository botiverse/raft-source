import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent, ReactNode } from "react";
import { useIntl } from "react-intl";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  CopyableCode,
  CopyableCodeAction,
  CopyableCodeRoot,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
  Input,
  Spinner,
  Text,
  TextLink,
  helperText,
} from "@botiverse/raft-ui";
import type { FeishuBridgeProvisioningResponse } from "@botiverse/raft-shared";
import FormField from "../ui/FormField";
import {
  FEISHU_BRIDGE_CREDENTIAL_LABEL_ID,
  FEISHU_BRIDGE_REQUIRED_EVENTS,
  FEISHU_BRIDGE_REQUIRED_SCOPES,
  feishuBridgeConnectErrors,
  feishuBridgeReplaceErrors,
} from "./feishuBridgeSetup";
import type { FeishuBridgeFieldErrors } from "./feishuBridgeSetup";

// The Feishu card's steps and parts (FeishuBridgeCard.tsx composes them): the checklist, the
// credential forms (write-only: emptied on submit), the callback URL, the connection's details and the
// Disconnect confirmation.

type Connection = NonNullable<FeishuBridgeProvisioningResponse["connection"]>;

function StepSection({ title, children, testId }: { title: string; children: ReactNode; testId: string }) {
  return (
    <div className="stack-y-3 border-t border-line-hairline pt-4" data-testid={testId}>
      <div className="text-subhead font-semibold text-foreground">{title}</div>
      {children}
    </div>
  );
}

function CodeList({ items, label }: { items: readonly string[]; label: string }) {
  return (
    <ul className="mt-1 flex flex-wrap gap-1.5" aria-label={label}>
      {items.map((item) => <li key={item}><InlineCode>{item}</InlineCode></li>)}
    </ul>
  );
}

/** Step 1: the checklist, the same as the one in design 8.4. */
export function BuildAppStep({ onContinue }: { onContinue: () => void }) {
  const { formatMessage } = useIntl();
  return (
    <StepSection title={formatMessage({ id: "settings.feishuBridge.build.title" })} testId="feishu-bridge-step-build">
      <ol className="stack-y-2 list-decimal ps-5 text-callout text-foreground">
        <li>{formatMessage({ id: "settings.feishuBridge.build.createApp" })}</li>
        <li>
          {formatMessage({ id: "settings.feishuBridge.build.scopes" })}
          <CodeList items={FEISHU_BRIDGE_REQUIRED_SCOPES} label={formatMessage({ id: "settings.feishuBridge.build.scopesLabel" })} />
          <p className="mt-1 text-footnote text-foreground" data-testid="feishu-bridge-read-scope">{formatMessage({ id: "settings.feishuBridge.build.readScope" })}</p>
        </li>
        <li>
          {formatMessage({ id: "settings.feishuBridge.build.events" })}
          <CodeList items={FEISHU_BRIDGE_REQUIRED_EVENTS} label={formatMessage({ id: "settings.feishuBridge.build.eventsLabel" })} />
        </li>
        <li>{formatMessage({ id: "settings.feishuBridge.build.encryption" })}</li>
        <li>{formatMessage({ id: "settings.feishuBridge.build.publish" })}</li>
      </ol>
      <div>
        <Button size="md" variant="accent" onClick={onContinue}>
          {formatMessage({ id: "settings.feishuBridge.build.continue" })}
        </Button>
      </div>
    </StepSection>
  );
}

/** A credential input: a password field that is never filled from the server. */
function SecretInput({ id, value, onChange, placeholder, invalid, disabled, required }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  invalid: boolean;
  disabled: boolean;
  required: boolean;
}) {
  const change = useCallback((event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value), [onChange]);
  return (
    <Input
      id={id}
      type="password"
      autoComplete="off"
      spellCheck={false}
      value={value}
      placeholder={placeholder}
      onChange={change}
      aria-invalid={invalid || undefined}
      aria-required={required || undefined}
      disabled={disabled}
    />
  );
}

/** What Raft keeps from Feishu (design 6.4), opened from the notice under the connect button. */
function DataFacts() {
  const { formatMessage } = useIntl();
  return (
    <ul className="stack-y-1 list-disc ps-5 text-footnote text-foreground" data-testid="feishu-bridge-data-facts">
      <li>{formatMessage({ id: "settings.feishuBridge.data.messages" })}</li>
      <li>{formatMessage({ id: "settings.feishuBridge.data.people" })}</li>
      <li>{formatMessage({ id: "settings.feishuBridge.data.credentials" })}</li>
      <li>{formatMessage({ id: "settings.feishuBridge.data.notStored" })}</li>
    </ul>
  );
}

/** Step 2: the four credentials, then POST provisioning/credentials. */
export function ConnectStep({ busy, blocked, onBack, onConnect }: {
  busy: boolean;
  /** Waiting out a 429: the button stays off until then. */
  blocked: boolean;
  onBack: () => void;
  onConnect: (fields: { appId: string; appSecret: string; encryptKey: string; verificationToken: string }) => Promise<boolean>;
}) {
  const { formatMessage } = useIntl();
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [encryptKey, setEncryptKey] = useState("");
  const [verificationToken, setVerificationToken] = useState("");
  const [errors, setErrors] = useState<FeishuBridgeFieldErrors>({});
  const [factsOpen, setFactsOpen] = useState(false);
  const changeAppId = useCallback((event: ChangeEvent<HTMLInputElement>) => setAppId(event.target.value), []);
  const toggleFacts = useCallback(() => setFactsOpen((open) => !open), []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    const fields = { appId: appId.trim(), appSecret, encryptKey, verificationToken };
    const found = feishuBridgeConnectErrors(fields);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    // Write-only: the secrets leave the inputs the moment they are sent, whatever the answer.
    setAppSecret("");
    setEncryptKey("");
    setVerificationToken("");
    void onConnect(fields);
  };

  const fieldError = (key: keyof FeishuBridgeFieldErrors) => errors[key] ? formatMessage({ id: errors[key] }) : undefined;

  return (
    <StepSection title={formatMessage({ id: "settings.feishuBridge.connect.title" })} testId="feishu-bridge-step-credentials">
      <form className="stack-y-3" onSubmit={submit} noValidate>
        <FormField label={formatMessage({ id: "settings.feishuBridge.field.appId" })} htmlFor="feishu-bridge-app-id" size="compact" error={fieldError("appId")}>
          <Input
            id="feishu-bridge-app-id"
            autoComplete="off"
            spellCheck={false}
            value={appId}
            placeholder="cli_…"
            onChange={changeAppId}
            aria-invalid={errors.appId ? true : undefined}
            aria-required
            disabled={busy}
          />
        </FormField>
        <FormField label={formatMessage({ id: "settings.feishuBridge.field.appSecret" })} htmlFor="feishu-bridge-app-secret" size="compact" error={fieldError("appSecret")}>
          <SecretInput id="feishu-bridge-app-secret" value={appSecret} onChange={setAppSecret} invalid={Boolean(errors.appSecret)} disabled={busy} required />
        </FormField>
        <FormField label={formatMessage({ id: "settings.feishuBridge.field.encryptKey" })} htmlFor="feishu-bridge-encrypt-key" size="compact" error={fieldError("encryptKey")}>
          <SecretInput id="feishu-bridge-encrypt-key" value={encryptKey} onChange={setEncryptKey} invalid={Boolean(errors.encryptKey)} disabled={busy} required />
        </FormField>
        <FormField label={formatMessage({ id: "settings.feishuBridge.field.verificationToken" })} htmlFor="feishu-bridge-verification-token" size="compact" error={fieldError("verificationToken")}>
          <SecretInput id="feishu-bridge-verification-token" value={verificationToken} onChange={setVerificationToken} invalid={Boolean(errors.verificationToken)} disabled={busy} required />
        </FormField>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="md" variant="accent" disabled={blocked} loading={busy} loadingLabel={formatMessage({ id: "settings.feishuBridge.connect.submitting" })}>
            {formatMessage({ id: "settings.feishuBridge.connect.submit" })}
          </Button>
          <Button type="button" size="md" variant="ghost" disabled={busy} onClick={onBack}>
            {formatMessage({ id: "settings.feishuBridge.connect.back" })}
          </Button>
        </div>
        <Text.Sans size="caption" variant="muted" className="block" data-testid="feishu-bridge-data-notice">
          {helperText(
            <>
              {formatMessage({ id: "settings.feishuBridge.connect.dataNotice" })}{" "}
              <TextLink variant="strong" nativeButton={false} aria-expanded={factsOpen} onClick={toggleFacts}>
                {formatMessage({ id: "settings.feishuBridge.connect.dataLink" })}
              </TextLink>
            </>,
            { why: "audience", about: "Feishu messages" },
          )}
        </Text.Sans>
        {factsOpen && <DataFacts />}
      </form>
    </StepSection>
  );
}

/** Step 3: the callback URL to paste into Feishu, checked until Feishu has verified it. */
export function CallbackStep({ connection, checking, onRecheck }: {
  connection: Connection;
  checking: boolean;
  onRecheck: () => void;
}) {
  const { formatMessage } = useIntl();
  const [copyFailed, setCopyFailed] = useState(false);
  const copied = useCallback(() => setCopyFailed(false), []);
  const copyFailedNow = useCallback(() => setCopyFailed(true), []);
  return (
    <StepSection title={formatMessage({ id: "settings.feishuBridge.callback.title" })} testId="feishu-bridge-step-callback">
      <p className="text-callout text-foreground">{formatMessage({ id: "settings.feishuBridge.callback.instructions" })}</p>
      {connection.callbackUrl && (
        <div className="stack-y-1">
          <CopyableCodeRoot size="sm" onCopy={copied} onError={copyFailedNow}>
            <CopyableCode truncate data-testid="feishu-bridge-callback-url">{connection.callbackUrl}</CopyableCode>
            <CopyableCodeAction aria-label={formatMessage({ id: "settings.feishuBridge.callback.copy" })} />
          </CopyableCodeRoot>
          {copyFailed && (
            <Text.Sans size="caption" variant="muted" role="status" className="block">
              {helperText(formatMessage({ id: "settings.feishuBridge.callback.copyFailed" }), { why: "recovery", about: "callback URL" })}
            </Text.Sans>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3" role="status">
        <Spinner size="sm" aria-hidden />
        <span className="text-callout text-foreground">{formatMessage({ id: "settings.feishuBridge.callback.waiting" })}</span>
        <Button size="md" variant="outline" loading={checking} loadingLabel={formatMessage({ id: "settings.feishuBridge.callback.checking" })} onClick={onRecheck}>
          {formatMessage({ id: "settings.feishuBridge.callback.recheck" })}
        </Button>
      </div>
    </StepSection>
  );
}

/** The connection: company, App ID, each credential's state (managers), the callback's verification. */
export function ConnectionDetails({ connection, managing }: { connection: Connection; managing: boolean }) {
  const { formatMessage, formatDate } = useIntl();
  return (
    <div className="border-t border-line-hairline pt-4" data-testid="feishu-bridge-connection">
      <DescriptionList direction="horizontal" className="w-full">
        <DescriptionItem>
          <DescriptionTerm>{formatMessage({ id: "settings.feishuBridge.details.company" })}</DescriptionTerm>
          <DescriptionDetails>{connection.tenantName ?? formatMessage({ id: "settings.feishuBridge.details.companyUnknown" })}</DescriptionDetails>
        </DescriptionItem>
        <DescriptionItem>
          <DescriptionTerm>{formatMessage({ id: "settings.feishuBridge.field.appId" })}</DescriptionTerm>
          <DescriptionDetails>{connection.appId}</DescriptionDetails>
        </DescriptionItem>
        {managing && connection.credentials.map((credential) => (
          <DescriptionItem key={credential.purpose}>
            <DescriptionTerm>{formatMessage({ id: FEISHU_BRIDGE_CREDENTIAL_LABEL_ID[credential.purpose] })}</DescriptionTerm>
            <DescriptionDetails data-testid={`feishu-bridge-credential-${credential.purpose}`}>
              <div className="stack-y-0.5">
                <div>
                  {!credential.set
                    ? formatMessage({ id: "settings.feishuBridge.details.notSet" })
                    : credential.updatedAt
                      ? formatMessage({ id: "settings.feishuBridge.details.setUpdated" }, { date: formatDate(credential.updatedAt, { month: "short", day: "numeric" }) })
                      : formatMessage({ id: "settings.feishuBridge.details.set" })}
                </div>
                {credential.awaitingVerification && (
                  <div className="text-footnote text-foreground">{formatMessage({ id: "settings.feishuBridge.details.awaitingVerification" })}</div>
                )}
              </div>
            </DescriptionDetails>
          </DescriptionItem>
        ))}
        {managing && connection.callbackVerifiedAt && (
          <DescriptionItem>
            <DescriptionTerm>{formatMessage({ id: "settings.feishuBridge.details.callback" })}</DescriptionTerm>
            <DescriptionDetails>{formatMessage({ id: "settings.feishuBridge.details.callbackVerified" })}</DescriptionDetails>
          </DescriptionItem>
        )}
      </DescriptionList>
    </div>
  );
}

/** Replace any of the three credentials; an empty field keeps the stored one (design 1.2). */
export function ReplaceCredentials({ busy, blocked, onCancel, onReplace }: {
  busy: boolean;
  blocked: boolean;
  onCancel: () => void;
  onReplace: (replacement: { appSecret?: string; encryptKey?: string; verificationToken?: string }) => Promise<boolean>;
}) {
  const { formatMessage } = useIntl();
  const [appSecret, setAppSecret] = useState("");
  const [encryptKey, setEncryptKey] = useState("");
  const [verificationToken, setVerificationToken] = useState("");
  const [errors, setErrors] = useState<FeishuBridgeFieldErrors & { none?: true }>({});
  const firstField = useRef<HTMLDivElement>(null);
  useEffect(() => { firstField.current?.querySelector("input")?.focus(); }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    const found = feishuBridgeReplaceErrors({ appSecret, encryptKey, verificationToken });
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const replacement = { appSecret, encryptKey, verificationToken };
    setAppSecret("");
    setEncryptKey("");
    setVerificationToken("");
    void onReplace(replacement);
  };

  const keep = formatMessage({ id: "settings.feishuBridge.replace.keepPlaceholder" });
  const fieldError = (key: "appSecret" | "encryptKey" | "verificationToken") => errors[key] ? formatMessage({ id: errors[key] }) : undefined;

  return (
    <StepSection title={formatMessage({ id: "settings.feishuBridge.replace.title" })} testId="feishu-bridge-replace">
      <form className="stack-y-3" onSubmit={submit} noValidate>
        <div ref={firstField}>
          <FormField label={formatMessage({ id: "settings.feishuBridge.field.appSecret" })} htmlFor="feishu-bridge-replace-app-secret" size="compact" error={fieldError("appSecret")}>
            <SecretInput id="feishu-bridge-replace-app-secret" value={appSecret} onChange={setAppSecret} placeholder={keep} invalid={Boolean(errors.appSecret)} disabled={busy} required={false} />
          </FormField>
        </div>
        <FormField label={formatMessage({ id: "settings.feishuBridge.field.encryptKey" })} htmlFor="feishu-bridge-replace-encrypt-key" size="compact" error={fieldError("encryptKey")}>
          <SecretInput id="feishu-bridge-replace-encrypt-key" value={encryptKey} onChange={setEncryptKey} placeholder={keep} invalid={Boolean(errors.encryptKey)} disabled={busy} required={false} />
        </FormField>
        <FormField label={formatMessage({ id: "settings.feishuBridge.field.verificationToken" })} htmlFor="feishu-bridge-replace-verification-token" size="compact" error={fieldError("verificationToken")}>
          <SecretInput id="feishu-bridge-replace-verification-token" value={verificationToken} onChange={setVerificationToken} placeholder={keep} invalid={Boolean(errors.verificationToken)} disabled={busy} required={false} />
        </FormField>
        {errors.none && (
          <p role="alert" className="text-footnote text-foreground-danger">{formatMessage({ id: "settings.feishuBridge.replace.none" })}</p>
        )}
        <Text.Sans size="caption" variant="muted" className="block">
          {helperText(formatMessage({ id: "settings.feishuBridge.replace.timing" }), { why: "consequence", about: "Feishu credentials" })}
        </Text.Sans>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="md" variant="accent" disabled={blocked} loading={busy} loadingLabel={formatMessage({ id: "settings.feishuBridge.replace.submitting" })}>
            {formatMessage({ id: "settings.feishuBridge.replace.submit" })}
          </Button>
          <Button type="button" size="md" variant="ghost" disabled={busy} onClick={onCancel}>
            {formatMessage({ id: "settings.common.cancel" })}
          </Button>
        </div>
      </form>
    </StepSection>
  );
}

/**
 * Disconnect, confirmed in an AlertDialog that says what happens (design 1.3). Open only while the
 * connection it was opened for is still the connection (the card closes it otherwise).
 */
export function DisconnectButton({ busy, open, onOpen, onOpenChange, onConfirm }: {
  busy: boolean;
  open: boolean;
  onOpen: () => void;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const { formatMessage } = useIntl();
  const confirm = useCallback(() => { void onConfirm(); }, [onConfirm]);
  return (
    <>
      {/* Outline on the card: the danger color belongs to the confirmation's own button (Kirby #74, button.md). */}
      <Button size="md" variant="outline" disabled={busy} onClick={onOpen} data-testid="feishu-bridge-disconnect">
        {formatMessage({ id: "settings.feishuBridge.disconnect.open" })}
      </Button>
      <AlertDialog open={open} onOpenChange={onOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{formatMessage({ id: "settings.feishuBridge.disconnect.title" })}</AlertDialogTitle>
            <AlertDialogClose />
          </AlertDialogHeader>
          <AlertDialogBody>
            <AlertDialogDescription>
              {helperText(formatMessage({ id: "settings.feishuBridge.disconnect.description" }), { why: "consequence", about: "Feishu connection" })}
            </AlertDialogDescription>
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel size="md">{formatMessage({ id: "settings.common.cancel" })}</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              size="md"
              disabled={busy}
              onClick={confirm}
            >
              {formatMessage({ id: "settings.feishuBridge.disconnect.confirm" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
