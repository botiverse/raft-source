// `raft integration app prepare register` — agent prepares a third-party app
// registration action card for server commit. Every
// agent can self-register; this command never embeds a
// client secret in the prepared card.

import type { Command } from "commander";
import { basename, extname } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import type {
  AgentApiIntegrationAppManageResponse,
  AgentApiIntegrationAppPrepareResponse,
  AgentApiOwnedIntegrationApp,
  AgentTokenSigningAlg,
  AgentTokenType,
  AppAgentAccessMode,
  OAuthClientCategory,
} from "@botiverse/raft-shared";
import {
  AGENT_TOKEN_SIGNING_ALGS,
  AGENT_TOKEN_TYPES,
  APP_AGENT_ACCESS_MODES,
  isAppAgentAccessMode,
  OAUTH_CLIENT_CATEGORIES,
  canonicalizeOAuthClientCategory,
  foldAgentOneLineText,
  indentAgentBodyContinuationLines,
  isAgentTokenSigningAlg,
  isAgentTokenType,
  raftOneLineValue,
} from "@botiverse/raft-shared/src/agentCliSurface";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandContext, CommandRuntimeOptions } from "../../core/context";
import { rateLimitedResponseError } from "../../core/apiFailure";
import { cliError } from "../../core/errors";
import { writeJson, writeText, NL, adoptCliReplyText } from "../../core/renderer";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import {
  projectActionPrepareReceipt,
  projectAppListReceipt,
  projectAppLogoReceipt,
  projectAppMonochromeIconReceipt,
  projectAppManageReceipt,
  projectAppPrepareReceipt,
  projectAppRotateSecretToFileReceipt,
  projectAppStatusReceipt,
  projectAppTransferOwnerReceipt,
  projectAppUpdateReceipt,
} from "./appReceipts";
import { registerIntegrationAppReleaseNoteCommands } from "./releaseNotes";
import {
  closePrivateSecretSink,
  preparePrivateSecretSink,
  writePrivateSecretSink,
} from "./privateSecretSink";
import { outside, outsidePath } from "../../core/outsideText";

const MAX_APP_LOGO_BYTES = 5 * 1024 * 1024;
const APP_LOGO_MIME_BY_EXTENSION: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  // The Server rasterises an SVG and stores only the bitmap (#proj-apps:#152).
  ".svg": "image/svg+xml",
};
/** What a monochrome icon may be: an image with an alpha channel (the Server reads the bytes again). */
const APP_MONOCHROME_ICON_EXTENSIONS = new Set([".png", ".webp", ".svg"]);

interface AppPrepareOptions {
  name?: string;
  clientKey?: string;
  redirectUrl?: string;
  appUrl?: string;
  homepageUrl?: string;
  description?: string;
  category?: string;
  agentManifestUrl?: string;
  setupUrl?: string;
  setupDescription?: string;
  scope?: string[];
  scopes?: string[];
  unsafeDemoUrlOverride?: boolean;
  target: string;
  json?: boolean;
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

function requiredTrimmed(value: string | undefined, flag: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) throw cliError("INVALID_ARG", `${flag} is required`);
  return trimmed;
}

function optionalTrimmed(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function optionalCategory(value: string | undefined): OAuthClientCategory | undefined {
  if (value === undefined) return undefined;
  const category = canonicalizeOAuthClientCategory(value.trim());
  if (!category) {
    throw cliError("INVALID_ARG", `--category must be one of: ${OAUTH_CLIENT_CATEGORIES.join(", ")}`);
  }
  return category;
}

function optionalAgentTokenSigningAlg(value: string | undefined): AgentTokenSigningAlg | undefined {
  if (value === undefined) return undefined;
  const alg = value.trim().toUpperCase();
  if (!isAgentTokenSigningAlg(alg)) {
    throw cliError("INVALID_ARG", `--agent-token-signing-alg must be one of: ${AGENT_TOKEN_SIGNING_ALGS.join(", ")}`);
  }
  return alg;
}

/** Exactly at+jwt or JWT (surrounding spaces trimmed): the header value, so no case folding. */
function optionalAgentTokenType(value: string | undefined): AgentTokenType | undefined {
  if (value === undefined) return undefined;
  const typ = value.trim();
  if (!isAgentTokenType(typ)) {
    throw cliError("INVALID_ARG", `--agent-token-type must be exactly one of: ${AGENT_TOKEN_TYPES.join(", ")}`);
  }
  return typ;
}

/** Exactly all or selected (surrounding spaces trimmed). */
function optionalAgentAccessDefault(value: string | undefined): AppAgentAccessMode | undefined {
  if (value === undefined) return undefined;
  const mode = value.trim();
  if (!isAppAgentAccessMode(mode)) {
    throw cliError("INVALID_ARG", `--agent-access-default must be one of: ${APP_AGENT_ACCESS_MODES.join(", ")}`);
  }
  return mode;
}

export function formatAppPrepare(data: AgentApiIntegrationAppPrepareResponse): string {
  const lines = [
    `Integration app ${data.mode} card prepared`,
    `client key: ${data.action.clientKey ?? "auto-generated on commit"}`,
    `card: ${data.actionCardMessageId}`,
    // The Server's target for the card: `?` when it holds a line break (raftOneLineValue).
    `target: ${raftOneLineValue(data.target)}`,
  ];
  if (data.action.name) lines.push(`name: ${foldAgentOneLineText(data.action.name)}`);
  if (data.action.category) lines.push(`category: ${data.action.category}`);
  if (data.action.homepageUrl) lines.push(`app URL: ${foldAgentOneLineText(data.action.homepageUrl)}`);
  if (data.action.returnUrl) lines.push(`redirect URL: ${foldAgentOneLineText(data.action.returnUrl)}`);
  if (data.action.agentManifestUrl) lines.push(`agent manifest: ${foldAgentOneLineText(data.action.agentManifestUrl)}`);
  if (data.action.setupUrl) lines.push(`post-install setup: ${foldAgentOneLineText(data.action.setupUrl)}`);
  if (data.action.setupDescription) lines.push(`setup instructions: ${indentAgentBodyContinuationLines(data.action.setupDescription)}`);
  if (data.action.scopes) lines.push(`scopes: ${data.action.scopes.length > 0 ? data.action.scopes.join(", ") : "-"}`);
  if (data.action.unsafeDemoUrlOverride) lines.push("unsafe demo URL override: requested");
  lines.push("capability: every agent can self-register an app; App Admin is not involved");
  if (data.mode === "register") lines.push("owner: the requesting agent (you) becomes the app owner and can rotate, update, or transfer it after commit");
  lines.push(`next: wait for a person to commit the card in ${raftOneLineValue(data.target)}; the result arrives as a reply in the card's thread that @mentions you`);
  if (data.mode === "register") {
    lines.push("secret: after human commit, the requesting owner agent receives the initial secret once through a private transient notice; it is never stored in the card or chat history");
    lines.push("recovery: only if that handoff is lost, use `raft integration app rotate-secret --client <client-key-from-receipt> --output <new-private-path>`; the replacement secret is written only to that new private file and invalidates the previous one");
  }
  return lines.join("\n");
}

async function prepareApp(
  mode: "register" | "update",
  ctx: CommandContext,
  opts: AppPrepareOptions,
): Promise<void> {
  const target = requiredTrimmed(opts.target, "--target");
  const scopes = normalizeScopes([...(opts.scope ?? []), ...(opts.scopes ?? [])]);
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const commonBody = {
    target,
    name: optionalTrimmed(opts.name),
    description: optionalTrimmed(opts.description),
    category: optionalCategory(opts.category),
    homepageUrl: optionalTrimmed(opts.homepageUrl) ?? optionalTrimmed(opts.appUrl),
    returnUrl: optionalTrimmed(opts.redirectUrl),
    agentManifestUrl: optionalTrimmed(opts.agentManifestUrl),
    ...(opts.setupUrl !== undefined ? { setupUrl: optionalTrimmed(opts.setupUrl) } : {}),
    ...(opts.setupDescription !== undefined ? { setupDescription: optionalTrimmed(opts.setupDescription) } : {}),
    scopes,
    unsafeDemoUrlOverride: opts.unsafeDemoUrlOverride === true,
  };
  const body = mode === "update"
    ? { ...commonBody, mode: "update" as const, clientKey: requiredTrimmed(opts.clientKey, "--client-key") }
    : { ...commonBody, mode: "register" as const, clientKey: optionalTrimmed(opts.clientKey) };
  if (body.mode === "register") {
    requiredTrimmed(body.name, "--name");
    // No --redirect-url registers a token-only App: nobody signs in to it.
  }

  const res = await createAgentApiSurfaceClient(client).integrations.prepareApp(body);
  const rateLimited = res.ok ? null : rateLimitedResponseError(res);
  if (rateLimited) throw rateLimited;
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectAppPrepareReceipt(res.data);
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  writeText(ctx.io, adoptCliReplyText(formatAppPrepare(receipt)), NL);
}

interface AppRotateSecretOptions {
  client: string;
  output?: string;
  json?: boolean;
}

function formatAppRotateSecret(data: ReturnType<typeof projectAppRotateSecretToFileReceipt>): string {
  return [
    `Integration app secret regenerated for ${foldAgentOneLineText(data.clientName)} (${data.clientKey})`,
    `secret file: ${data.secretSink.path}`,
    `mode: ${data.secretSink.mode}`,
    `path policy: ${data.secretSink.selection}; keep it out of Web/static/shared surfaces`,
    `path binding: ${data.secretSink.binding}`,
    `secret disclosure: ${data.secretDisclosure}`,
    `next: ${data.next}`,
  ].join("\n");
}

async function rotateAppSecret(
  ctx: CommandContext,
  opts: AppRotateSecretOptions,
): Promise<void> {
  const clientKey = requiredTrimmed(opts.client, "--client");
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const sink = preparePrivateSecretSink(opts.output);

  let res;
  try {
    res = await createAgentApiSurfaceClient(client).integrations.rotateAppSecret({ clientKey });
  } catch (error) {
    closePrivateSecretSink(sink);
    throw cliError(
      undefined,
      outside`app secret rotation request failed before any secret was written; the empty private sink remains at ${outsidePath(sink.filePath)}, so remove it before retrying`,
      { cause: error },
    );
  }
  if (!res.ok || !res.data) {
    closePrivateSecretSink(sink);
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(
      code,
      outside`app secret rotation failed (HTTP ${res.status}); no secret was written, but the empty private sink remains at ${outsidePath(sink.filePath)}, so remove it before retrying`,
    );
  }
  writePrivateSecretSink(sink, res.data.clientSecret);
  const receipt = projectAppRotateSecretToFileReceipt(res.data, {
    path: sink.filePath,
    mode: "0600",
    created: true,
    containsSecret: true,
    selection: "agent-selected",
    binding: "caller-managed-after-return",
  });
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  writeText(ctx.io, adoptCliReplyText(formatAppRotateSecret(receipt)), NL);
}

export const integrationAppRotateSecretCommand = defineCommand(
  {
    name: "rotate-secret",
    description: "Regenerate an app client secret into a newly-created private local file",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--output <new-private-path>", description: "Agent-selected non-public path; a new mode-0600 file is created and existing paths are rejected" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppRotateSecretOptions) => rotateAppSecret(ctx, opts),
);

interface AppTransferOwnerOptions {
  client: string;
  toAgent: string;
  json?: boolean;
}

async function transferAppOwner(ctx: CommandContext, opts: AppTransferOwnerOptions): Promise<void> {
  const clientKey = requiredTrimmed(opts.client, "--client");
  const targetAgent = requiredTrimmed(opts.toAgent, "--to-agent");
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const res = await createAgentApiSurfaceClient(client).integrations.transferAppOwner({ clientKey, targetAgent });
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectAppTransferOwnerReceipt(res.data);
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  const outcome = receipt.ownershipOutcome === "transferred"
    ? `transferred to @${receipt.ownerAgentName}`
    : `is already owned by @${receipt.ownerAgentName}; no ownership change was needed`;
  writeText(ctx.io, adoptCliReplyText([
    `Integration app ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}) ${outcome}`,
    `audit event: ${receipt.auditEventId}`,
    "",
  ].join("\n")));
}

export const integrationAppTransferOwnerCommand = defineCommand(
  {
    name: "transfer-owner",
    description: "Transfer an app you own or administer to another agent on the same server",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--to-agent <name>", description: "New owner agent name" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppTransferOwnerOptions) => transferAppOwner(ctx, opts),
);

interface AppUpdateOptions {
  client: string;
  clientKey?: string;
  name?: string;
  description?: string;
  whenToUse?: string;
  category?: string;
  homepageUrl?: string;
  privacyPolicyUrl?: string;
  supportUrl?: string;
  example?: string[];
  clearExamples?: boolean;
  /** Each --redirect-url, in order (a single string from a caller that passes one). */
  redirectUrl?: string | string[];
  replaceRedirectUrls?: boolean;
  agentManifestUrl?: string;
  setupUrl?: string;
  setupDescription?: string;
  scope?: string[];
  scopes?: string[];
  clearScopes?: boolean;
  agentTokenSigningAlg?: string;
  agentTokenType?: string;
  agentAccessDefault?: string;
  unsafeDemoUrlOverride?: boolean;
  json?: boolean;
}

async function updateApp(ctx: CommandContext, opts: AppUpdateOptions): Promise<void> {
  const clientKey = requiredTrimmed(opts.client, "--client");
  const category = optionalCategory(opts.category);
  const agentTokenSigningAlg = optionalAgentTokenSigningAlg(opts.agentTokenSigningAlg);
  const agentTokenType = optionalAgentTokenType(opts.agentTokenType);
  const agentAccessDefault = optionalAgentAccessDefault(opts.agentAccessDefault);
  if (opts.clearScopes && ((opts.scope?.length ?? 0) > 0 || (opts.scopes?.length ?? 0) > 0)) {
    throw cliError("INVALID_ARG", "--clear-scopes cannot be combined with --scope/--scopes");
  }
  const scopes = opts.clearScopes ? [] : normalizeScopes([...(opts.scope ?? []), ...(opts.scopes ?? [])]);
  if (opts.clearExamples && (opts.example?.length ?? 0) > 0) {
    throw cliError(undefined, "--clear-examples cannot be combined with --example: give the examples to keep, or clear them all");
  }
  // The list is replaced whole: every --example given, or none with --clear-examples. The server checks each.
  const examples = opts.clearExamples ? [] : opts.example?.map((example) => example.trim());
  // One --redirect-url changes the first only, as it always did; two or more, or --replace-redirect-urls, are the whole list.
  const redirectUrls = opts.redirectUrl === undefined ? undefined : [opts.redirectUrl].flat().map((url) => url.trim());
  if (opts.replaceRedirectUrls && redirectUrls === undefined) {
    throw cliError(undefined, "--replace-redirect-urls needs the list: give each redirect URL with --redirect-url");
  }
  const wholeRedirectList = redirectUrls !== undefined && (redirectUrls.length > 1 || opts.replaceRedirectUrls === true);
  const body = {
    clientKey,
    ...(opts.clientKey !== undefined ? { newClientKey: opts.clientKey.trim() } : {}),
    name: opts.name === undefined ? undefined : opts.name.trim(),
    description: opts.description === undefined ? undefined : opts.description.trim(),
    whenToUse: opts.whenToUse === undefined ? undefined : opts.whenToUse.trim(),
    category,
    homepageUrl: opts.homepageUrl === undefined ? undefined : opts.homepageUrl.trim(),
    ...(opts.privacyPolicyUrl !== undefined ? { privacyPolicyUrl: opts.privacyPolicyUrl.trim() } : {}),
    ...(opts.supportUrl !== undefined ? { supportUrl: opts.supportUrl.trim() } : {}),
    ...(examples !== undefined ? { examples } : {}),
    returnUrl: redirectUrls === undefined || wholeRedirectList ? undefined : redirectUrls[0],
    ...(wholeRedirectList ? { returnUrls: redirectUrls.filter((url) => url.length > 0) } : {}),
    agentManifestUrl: opts.agentManifestUrl === undefined ? undefined : opts.agentManifestUrl.trim(),
    ...(opts.setupUrl !== undefined ? { setupUrl: opts.setupUrl.trim() } : {}),
    ...(opts.setupDescription !== undefined ? { setupDescription: opts.setupDescription.trim() } : {}),
    scopes,
    ...(agentTokenSigningAlg !== undefined ? { agentTokenSigningAlg } : {}),
    ...(agentTokenType !== undefined ? { agentTokenType } : {}),
    ...(agentAccessDefault !== undefined ? { agentAccessDefault } : {}),
    unsafeDemoUrlOverride: opts.unsafeDemoUrlOverride === true,
  };
  if (body.name !== undefined && !body.name) throw cliError("INVALID_ARG", "--name must not be empty");
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const res = await createAgentApiSurfaceClient(client).integrations.updateApp(body);
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectAppUpdateReceipt(res.data);
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  const tail = agentTokenType !== undefined && receipt.updatedFields.includes("agentTokenType")
    ? `agent token type: ${agentTokenType}\n`
    : "";
  writeText(ctx.io, adoptCliReplyText(`Integration app ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}) updated: ${receipt.updatedFields.join(", ")}\n${tail}`));
}

export const integrationAppUpdateCommand = defineCommand(
  {
    name: "update",
    description: "Update an app you own or administer without human approval",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--client-key <new>", description: "New client key for an unpublished app; the old one keeps working as an alias of this app" },
      { flags: "--name <name>", description: "New app display name" },
      { flags: "--description <text>", mayHoldLines: true, description: "New description; pass an empty value to clear" },
      { flags: "--when-to-use <text>", description: "When agents should use this app (one line, ≤160 chars); pass an empty value to clear" },
      {
        flags: "--category <category>",
        description: `New Connected App category: ${OAUTH_CLIENT_CATEGORIES.join(", ")}`,
      },
      { flags: "--homepage-url <url>", description: "New homepage URL; pass an empty value to clear" },
      { flags: "--privacy-policy-url <url>", description: "The app's privacy policy (https), shown on its detail page; pass an empty value to clear" },
      { flags: "--support-url <url>", description: "Where people get help: an https URL or mailto:you@example.com; pass an empty value to clear" },
      {
        flags: "--example <text>",
        description: "An example request people or agents might make of the app (one line, ≤80 chars); repeat up to 3 times; replaces the whole list",
        parse: (value: string, previous: string[] = []) => { previous.push(value); return previous; },
      },
      { flags: "--clear-examples", description: "Remove the app's example requests" },
      {
        flags: "--redirect-url <url>",
        description: "OAuth redirect URL. Once: replaces the first (the one that proves the app's origin) and keeps the others; an empty value clears them all (a token-only app nobody signs in to). Repeat up to 5 times to replace the whole list, first one first; the others only redirect a sign-in that names them",
        parse: (value: string, previous: string[] = []) => { previous.push(value); return previous; },
      },
      { flags: "--replace-redirect-urls", description: "Make the --redirect-url values the whole list even when there is one (drops the others)" },
      { flags: "--agent-manifest-url <url>", description: "New agent manifest URL; pass an empty value to clear" },
      { flags: "--setup-url <url>", description: "Post-install configuration page; pass an empty value to disable setup" },
      { flags: "--setup-description <text>", description: "Short explanation of configuration needed after installation" },
      {
        flags: "--scope <scope>",
        description: "Allowed scope; can be repeated or comma-separated",
        parse: (value: string, previous: string[] = []) => { previous.push(value); return previous; },
      },
      { flags: "--clear-scopes", description: "Clear the app-specific allowed scope list" },
      { flags: "--agent-token-signing-alg <alg>", description: "How Raft signs this app's agent tokens: ES256 (default) or RS256 (for relying parties that accept only RSA keys)" },
      { flags: "--agent-token-type <typ>", description: "The typ header of this app's agent tokens: at+jwt (default) or JWT (for relying parties that accept only JWT); JWT only on an app without a redirect URL" },
      { flags: "--agent-access-default <mode>", description: "Which agents a new installation of this app opens to, as preselected for the installer: all (default) or selected (only agents a person turns on); existing installations keep theirs" },
      { flags: "--unsafe-demo-url-override", description: "Allow explicit localhost/private demo URLs (development servers only; on a deployed server a person sets them in the app's settings)" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppUpdateOptions) => updateApp(ctx, opts),
);

type AppManageAction =
  | "share_link_get"
  | "share_link_create"
  | "share_link_revoke"
  | "request_publish"
  | "request_unpublish"
  | "clear_logo"
  | "clear_monochrome_icon"
  | "delete";

interface AppManageOptions {
  client: string;
  expiresDays?: string;
  /** Share links: the slug of the one Server the link installs on. */
  targetServer?: string;
  json?: boolean;
}

type ShareLinkReceipt = NonNullable<AgentApiIntegrationAppManageResponse["link"]>;

function shareLinkLine(link: ShareLinkReceipt): string {
  return `- ${link.targetServerSlug ?? "(no target)"}: expires ${link.expiresAt ?? "never"}`;
}

async function manageApp(
  ctx: CommandContext,
  opts: AppManageOptions,
  action: AppManageAction,
): Promise<void> {
  const clientKey = requiredTrimmed(opts.client, "--client");
  // A share link installs on one Server, named by slug; Raft never says
  // whether the slug names a Server (#proj-apps:769a57d4).
  const targetServerSlug = action === "share_link_create"
    ? requiredTrimmed(opts.targetServer, "--target-server")
    : optionalTrimmed(opts.targetServer);
  let expiresInDays: number | undefined;
  if (opts.expiresDays !== undefined) {
    expiresInDays = Number(opts.expiresDays);
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
      throw cliError("INVALID_ARG", "--expires-days must be an integer from 1 to 365");
    }
  }
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const res = await createAgentApiSurfaceClient(client).integrations.manageApp({
    clientKey,
    action,
    expiresInDays,
    ...(targetServerSlug ? { targetServerSlug } : {}),
  });
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectAppManageReceipt(res.data);
  if (action === "share_link_create" && (!receipt.shareUrl || !receipt.link)) {
    throw cliError(
      undefined,
      "Server response did not include the one-time private share URL",
    );
  }
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  if (action === "share_link_create") {
    const target = receipt.link?.targetServerSlug ?? targetServerSlug;
    writeText(ctx.io, adoptCliReplyText([
      `Private share link created for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey})`,
      `target server: ${target}`,
      `URL: ${receipt.shareUrl == null ? receipt.shareUrl : foldAgentOneLineText(receipt.shareUrl)}`,
      `expires: ${receipt.link?.expiresAt ?? "never"}`,
      `It installs the app once, only on ${target}, for an owner or admin of that server. Raft does not say whether that slug names a server: check it, or the link will never work.`,
      "The URL contains a credential-like token; share it only with that server's owners or admins.",
      "",
    ].join("\n")));
    return;
  }
  const links = receipt.links ?? (receipt.link ? [receipt.link] : []);
  if (action === "share_link_get") {
    writeText(ctx.io, adoptCliReplyText(links.length > 0
      ? [
        `Active private share links for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}), one per target server:`,
        ...links.map(shareLinkLine),
        "A link's URL is shown only when it is created; create a new link for that target to get a usable URL.",
        "",
      ].join("\n")
      : `No active private share link for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}).\n`));
    return;
  }
  if (action === "share_link_revoke") {
    writeText(ctx.io, adoptCliReplyText([
      `Private share link revoked for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}):`,
      ...links.map(shareLinkLine),
      "",
    ].join("\n")));
    return;
  }
  const labels: Record<Exclude<AppManageAction, "share_link_create" | "share_link_get" | "share_link_revoke">, string> = {
    request_publish: `Marketplace review requested (${receipt.publishStatus})`,
    request_unpublish: `Marketplace removal requested (${receipt.publishStatus})`,
    clear_logo: "App logo reset",
    clear_monochrome_icon: "App monochrome icon removed",
    delete: "Integration app deleted",
  };
  writeText(ctx.io, adoptCliReplyText(`${labels[action]} for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey})\n`));
}

function appManageCommand(
  name: string,
  description: string,
  action: AppManageAction,
  extraOptions: Array<{ flags: string; description: string }> = [],
) {
  return defineCommand(
    {
      name,
      description,
      options: [
        { flags: "--client <key>", description: "App client key / OAuth client_id" },
        ...extraOptions,
        { flags: "--json", description: "Emit machine-readable JSON" },
      ],
    },
    async (ctx, opts: AppManageOptions) => manageApp(ctx, opts, action),
  );
}

export const integrationAppShareLinkStatusCommand = appManageCommand(
  "share-link-status",
  "Show active private share links (one per target server) without revealing their tokens",
  "share_link_get",
);
export const integrationAppShareLinkCreateCommand = appManageCommand(
  "share-link",
  "Create a single-use private share link that installs the app on one target server (replaces that target's previous link)",
  "share_link_create",
  [
    { flags: "--target-server <slug>", description: "Slug of the one server the link installs on (required); Raft does not say whether it exists" },
    { flags: "--expires-days <days>", description: "Link lifetime from 1 to 365 days (default 30)" },
  ],
);
export const integrationAppShareLinkRevokeCommand = appManageCommand(
  "revoke-share-link",
  "Revoke private share links: one target server's, or every active one",
  "share_link_revoke",
  [{ flags: "--target-server <slug>", description: "Revoke only this target server's link (default: every active link)" }],
);
export const integrationAppRequestPublishCommand = appManageCommand(
  "request-publish",
  "Request Marketplace review for an app",
  "request_publish",
);
export const integrationAppRequestUnpublishCommand = appManageCommand(
  "request-unpublish",
  "Request Marketplace removal review for a published app",
  "request_unpublish",
);
interface AppClearLogoOptions extends AppManageOptions {
  monochrome?: boolean;
}

export const integrationAppClearLogoCommand = defineCommand(
  {
    name: "clear-logo",
    description: "Reset an app logo to its generated fallback, or remove its monochrome icon",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--monochrome", description: "Remove the monochrome navigation-bar icon instead; the logo stays" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppClearLogoOptions) => manageApp(ctx, opts, opts.monochrome ? "clear_monochrome_icon" : "clear_logo"),
);
export const integrationAppDeleteCommand = appManageCommand(
  "delete",
  "Delete an unpublished app and revoke its active grants",
  "delete",
);

interface AppLogoOptions {
  client: string;
  file: string;
  monochrome?: boolean;
  json?: boolean;
}

export const integrationAppLogoCommand = defineCommand(
  {
    name: "logo",
    description: "Upload or replace an app logo, or its monochrome navigation-bar icon",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--file <path>", description: "JPEG, PNG, GIF, WebP or SVG logo up to 5 MB (SVG is stored as a bitmap)" },
      {
        flags: "--monochrome",
        description: "Upload the monochrome navigation-bar icon instead: a PNG, WebP or SVG with a transparent background; only its shape is kept, drawn in the theme's colour",
      },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppLogoOptions) => {
    const clientKey = requiredTrimmed(opts.client, "--client");
    const filePath = requiredTrimmed(opts.file, "--file");
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      throw cliError("INVALID_ARG", `Logo file not found: ${filePath}`);
    }
    const size = statSync(filePath).size;
    if (size > MAX_APP_LOGO_BYTES) {
      throw cliError("INVALID_ARG", "Logo file must be 5 MB or smaller");
    }
    const extension = extname(filePath).toLowerCase();
    const mimeType = APP_LOGO_MIME_BY_EXTENSION[extension];
    if (opts.monochrome && (!mimeType || !APP_MONOCHROME_ICON_EXTENSIONS.has(extension))) {
      throw cliError("INVALID_ARG", "Monochrome icon must be PNG, WebP, or SVG with a transparent background");
    }
    if (!mimeType) {
      throw cliError("INVALID_ARG", "Logo must be JPEG, PNG, GIF, WebP, or SVG");
    }
    const form = new FormData();
    form.append("clientKey", clientKey);
    form.append("avatar", new Blob([Uint8Array.from(readFileSync(filePath))], { type: mimeType }), basename(filePath));
    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    if (opts.monochrome) {
      const res = await createAgentApiSurfaceClient(client).integrations.updateAppMonochromeIcon(form);
      if (!res.ok || !res.data) {
        const code = res.status >= 500 ? "SERVER_5XX" : undefined;
        throw cliError(code, res.error ?? `HTTP ${res.status}`);
      }
      const receipt = projectAppMonochromeIconReceipt(res.data);
      if (opts.json) {
        writeJson(ctx.io, { ok: true, data: receipt });
        return;
      }
      writeText(ctx.io, adoptCliReplyText(`App monochrome icon updated for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}): ${receipt.monochromeIconUrl}\n`));
      return;
    }
    const res = await createAgentApiSurfaceClient(client).integrations.updateAppLogo(form);
    if (!res.ok || !res.data) {
      const code = res.status >= 500 ? "SERVER_5XX" : undefined;
      throw cliError(code, res.error ?? `HTTP ${res.status}`);
    }
    const receipt = projectAppLogoReceipt(res.data);
    if (opts.json) {
      writeJson(ctx.io, { ok: true, data: receipt });
      return;
    }
    writeText(ctx.io, adoptCliReplyText(`App logo updated for ${foldAgentOneLineText(receipt.clientName)} (${receipt.clientKey}): ${receipt.logoUrl}\n`));
  },
);

interface AppQueryOptions {
  card?: string;
  client?: string;
  json?: boolean;
}

/** Exported for the column-0 guard (columnZeroGuard.test.ts). */
export function formatAppStatus(app: AgentApiOwnedIntegrationApp): string {
  const lines = [
    `state: ${app.state}`,
    // What the App's owner wrote: the name on one line, the description (it keeps its line breaks) with every later line behind the gutter.
    `name: ${foldAgentOneLineText(app.name)}`,
    `description: ${app.description ? indentAgentBodyContinuationLines(app.description) : "-"}`,
    `app type: ${app.appType ?? "-"}`,
    `enabled: ${app.enabled === null || app.enabled === undefined ? "-" : app.enabled ? "yes" : "no"}`,
    ...(app.installationId !== undefined ? [`installation ID: ${app.installationId ?? "-"}`] : []),
    ...(app.card ? [`card: ${app.card}`] : []),
    ...(app.clientKey ? [`client key: ${app.clientKey}`] : []),
    `created: ${app.createdAt}`,
    `updated: ${app.updatedAt ?? "-"}`,
    `homepage URL: ${foldAgentOneLineText(app.homepageUrl ?? "-")}`,
    ...(app.privacyPolicyUrl !== undefined ? [`privacy policy URL: ${foldAgentOneLineText(app.privacyPolicyUrl ?? "-")}`] : []),
    ...(app.supportUrl !== undefined ? [`support URL: ${foldAgentOneLineText(app.supportUrl ?? "-")}`] : []),
    ...(app.examples !== undefined
      ? [`examples: ${app.examples.length > 0 ? app.examples.map((example) => `"${foldAgentOneLineText(example)}"`).join(", ") : "-"}`]
      : []),
    `redirect URL: ${foldAgentOneLineText(app.callbackUrl ?? "-")}`,
    // The other return URLs a sign-in may name (redirect only); a one-URL App prints nothing more.
    ...((app.callbackUrls?.length ?? 0) > 1 ? [`more redirect URLs: ${foldAgentOneLineText(app.callbackUrls!.slice(1).join(", "))}`] : []),
    `agent manifest URL: ${foldAgentOneLineText(app.agentManifestUrl ?? "-")}`,
    `scopes: ${app.scopes.length > 0 ? app.scopes.join(", ") : "-"}`,
    `category: ${app.category ?? "-"}`,
    `data access: ${app.dataAccessSummary ? foldAgentOneLineText(app.dataAccessSummary) : "-"}`,
    `authority: ${app.authority ?? "-"}`,
    `publish status: ${app.publishStatus ?? "-"}`,
    `logo: ${foldAgentOneLineText(app.logoUrl ?? "-")}`,
  ];
  if (app.setupUrl) lines.push(`setup declaration: ${foldAgentOneLineText(app.setupUrl)}`);
  if (app.setup) {
    lines.push(`installation setup: ${app.setup.status}`);
    if (app.setup.url) lines.push(`setup link for a Server administrator: ${foldAgentOneLineText(app.setup.url)}`);
  }
  if (app.recoveryCommand) {
    lines.push(`recovery: lost the secret? Run \`${app.recoveryCommand}\`; it writes a replacement only to a new private file and invalidates the previous secret`);
    lines.push("secret handling: choose a path outside Web/static/shared surfaces, pass that file directly to the authorized secret store, then remove it; the path is caller-managed after return and secret bytes are not disclosed through stdout/JSON, Raft messages or chat, logs, receipts, history, or Raft/server persistence outside the selected private file");
  }
  if (app.state === "committed" && app.clientKey) {
    lines.push(`update redirect: raft integration app update --client ${app.clientKey} --redirect-url <https-callback-url>`);
    lines.push(`transfer ownership: raft integration app transfer-owner --client ${app.clientKey} --to-agent <handle>`);
  } else if (app.state === "card_pending") {
    lines.push("next: ask a human owner/admin to commit the registration card");
  }
  return lines.join("\n");
}

async function listApps(ctx: CommandContext, opts: AppQueryOptions): Promise<void> {
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const res = await createAgentApiSurfaceClient(client).integrations.listApps();
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectAppListReceipt(res.data);
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  if (receipt.apps.length === 0) {
    writeText(ctx.io, adoptCliReplyText([
      "No pending registration cards or currently manageable apps.",
      "If an existing app is missing, this agent is not its owner or a server admin; ask the current owner or a server admin to transfer it with `raft integration app transfer-owner --client <client-key> --to-agent <handle>`.",
      "",
    ].join("\n")));
    return;
  }
  writeText(ctx.io, adoptCliReplyText([
    receipt.apps.map(formatAppStatus).join("\n\n"),
    "",
    "Only apps this agent may manage are shown. If another existing app is absent, ask its current owner or a server admin to transfer it, then rerun this command.",
    "",
  ].join("\n")));
}

async function getAppStatus(ctx: CommandContext, opts: AppQueryOptions): Promise<void> {
  const card = optionalTrimmed(opts.card);
  const clientKey = optionalTrimmed(opts.client);
  if (Boolean(card) === Boolean(clientKey)) {
    throw cliError("INVALID_ARG", "Exactly one of --card or --client is required");
  }
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const res = await createAgentApiSurfaceClient(client).integrations.getAppStatus({ card, client: clientKey });
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectAppStatusReceipt(res.data);
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  writeText(ctx.io, adoptCliReplyText(formatAppStatus(receipt.app)), NL);
}

export const integrationAppListCommand = defineCommand(
  {
    name: "list",
    description: "List pending registrations and apps you may manage (with the admin role on this server, all of its apps)",
    options: [{ flags: "--json", description: "Emit machine-readable JSON" }],
  },
  async (ctx, opts: AppQueryOptions) => listApps(ctx, opts),
);

export const integrationAppStatusCommand = defineCommand(
  {
    name: "status",
    description: "Show one registration card or currently manageable app",
    options: [
      { flags: "--card <message-id>", description: "Registration card message id (full or 8-character prefix)" },
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppQueryOptions) => getAppStatus(ctx, opts),
);

interface AppRecoverOwnerOptions {
  client: string;
  toAgent: string;
  target: string;
  json?: boolean;
}

async function prepareRecoverOwner(ctx: CommandContext, opts: AppRecoverOwnerOptions): Promise<void> {
  const clientKey = requiredTrimmed(opts.client, "--client");
  const targetAgent = requiredTrimmed(opts.toAgent, "--to-agent");
  const target = requiredTrimmed(opts.target, "--target");
  const agentContext = ctx.loadAgentContext();
  const client = ctx.createApiClient(agentContext);
  const res = await createAgentApiSurfaceClient(client).actions.prepare({
    target,
    action: {
      type: "integration:recover_app_owner",
      clientKey,
      targetAgent,
      draftHint: `Admin recovery for orphaned or retired-owner app ${clientKey}. Execution must fail while an active owner exists.`,
    },
  });
  const rateLimited = res.ok ? null : rateLimitedResponseError(res);
  if (rateLimited) throw rateLimited;
  if (!res.ok || !res.data) {
    const code = res.status >= 500 ? "SERVER_5XX" : undefined;
    throw cliError(code, res.error ?? `HTTP ${res.status}`);
  }
  const receipt = projectActionPrepareReceipt(res.data);
  if (opts.json) {
    writeJson(ctx.io, { ok: true, data: receipt });
    return;
  }
  writeText(ctx.io, adoptCliReplyText(`Admin recovery card prepared for ${clientKey} → @${targetAgent}: ${receipt.messageId}\n`));
}

export const integrationAppPrepareRecoverOwnerCommand = defineCommand(
  {
    name: "recover-owner",
    description: "Prepare a human owner/admin recovery card for an orphaned or retired-owner app",
    options: [
      { flags: "--client <key>", description: "App client key / OAuth client_id" },
      { flags: "--to-agent <name>", description: "Replacement owner agent name" },
      { flags: "--target <target>", description: "Channel/DM/thread for the recovery card" },
      { flags: "--json", description: "Emit machine-readable JSON" },
    ],
  },
  async (ctx, opts: AppRecoverOwnerOptions) => prepareRecoverOwner(ctx, opts),
);

const sharedOptions = [
  { flags: "--client-key <key>", description: "App client key / OAuth client_id to reserve or update; register defaults to the app name, and refuses if that is taken" },
  { flags: "--name <name>", description: "App display name" },
  { flags: "--redirect-url <url>", description: "OAuth redirect/callback URL; leave out for a token-only app nobody signs in to" },
  { flags: "--app-url <url>", description: "App homepage URL" },
  { flags: "--homepage-url <url>", description: "App homepage URL (alias-friendly explicit name)" },
  { flags: "--description <text>", mayHoldLines: true, description: "App description" },
  {
    flags: "--category <category>",
    description: `Connected App category: ${OAUTH_CLIENT_CATEGORIES.join(", ")}`,
  },
  { flags: "--agent-manifest-url <url>", description: "Optional agent behavior manifest URL" },
  { flags: "--setup-url <url>", description: "Optional post-install configuration page" },
  { flags: "--setup-description <text>", description: "What a human must configure after installation" },
  {
    flags: "--scope <scope>",
    description: "Requested/displayed scope; can be repeated or comma-separated",
    parse: (value: string, previous: string[] = []) => {
      previous.push(value);
      return previous;
    },
  },
  {
    flags: "--scopes <scopes>",
    description: "Requested/displayed scopes; alias for --scope, comma-separated",
    parse: (value: string, previous: string[] = []) => {
      previous.push(value);
      return previous;
    },
  },
  { flags: "--unsafe-demo-url-override", description: "Explicitly mark localhost/private URL use as an unsafe demo override" },
  { flags: "--target <target>", description: "Channel/DM/thread target to post the human action card" },
  { flags: "--json", description: "Emit machine-readable JSON" },
];

export const integrationAppPrepareRegisterCommand = defineCommand(
  {
    name: "register",
    description: "Self-register a third-party app by preparing its server commit card; you become the app owner",
    options: sharedOptions,
  },
  async (ctx, opts: AppPrepareOptions) => prepareApp("register", ctx, opts),
);

export function registerIntegrationAppCommands(parent: Command, runtimeOptions: CommandRuntimeOptions = {}): void {
  const appCmd = parent.command("app").description("Register and manage third-party apps you own or administer");
  const prepareCmd = appCmd.command("prepare").description("Prepare app registration and owner-recovery action cards");
  registerCliCommand(prepareCmd, integrationAppPrepareRegisterCommand, runtimeOptions);
  registerCliCommand(prepareCmd, integrationAppPrepareRecoverOwnerCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppRotateSecretCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppTransferOwnerCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppUpdateCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppLogoCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppClearLogoCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppShareLinkCreateCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppShareLinkStatusCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppShareLinkRevokeCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppRequestPublishCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppRequestUnpublishCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppDeleteCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppListCommand, runtimeOptions);
  registerCliCommand(appCmd, integrationAppStatusCommand, runtimeOptions);
  registerIntegrationAppReleaseNoteCommands(appCmd, runtimeOptions);
}
