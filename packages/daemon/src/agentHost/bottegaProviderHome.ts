// Bottega with the Built-in runtime's provider configuration (#oar-raft:#79,
// behind `agent_runtime_oar_bottega`): the agent's preset provider and key, or
// its gateway, reach bottega without the computer's own ~/.bottega/.env.
//
// bottega 0.3.5's contract (@botiverse/bottega dist, OAR's bottegaCredentials):
// - BOTTEGA_HOME is its whole home: `.env` (keys it loads at start, the
//   process environment winning), `settings.json` (custom endpoints, and
//   `defaults`: the context size a session opens and resumes with, among
//   bottega's own defaults),
//   `apps.json`, `apps/`, `catalog/`, `tokens.json`. Sessions live under the
//   session's cwd, not here.
// - A preset provider is one of pi-ai's own: bottega reads its key from that
//   provider's usual variable (DEEPSEEK_API_KEY, OPENROUTER_API_KEY, ...).
// - A custom endpoint is `settings.json` `endpoints[]` entry `{id, name,
//   baseUrl, api, models}`; its key is read from `BOTTEGA_KEY_<ID>` (the id
//   upper-cased, non-alphanumerics as `_`), and only when the id is not one of
//   pi-ai's providers (one that is extends that provider and keeps its key).
//
// So each agent gets its own BOTTEGA_HOME (0700, under the Raft home, never
// the workspace), a gateway is written there as endpoint `raft-gateway` with
// no key, the agent's context size (runtimeConfig.context) as
// `defaults.context` (removed again when it goes back to bottega's default;
// bottega's other defaults are kept), and the key goes only into the bottega
// child's environment
// (SessionOptions.env): the preset's variable, or BOTTEGA_KEY_RAFT_GATEWAY.
// Every other provider credential bottega reads (OAR's declared list, Raft's
// Built-in scrub list, any BOTTEGA_KEY_*) is removed from that environment
// alone; the daemon's own environment and the machine's files are untouched.
// OAR redacts what the child prints of both variable shapes (its session
// credential redactor: a `_KEY` suffix or the BOTTEGA_KEY_ prefix).

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, chmodSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  BUILTIN_RUNTIME_GATEWAY_PROVIDERS,
  BUILTIN_RUNTIME_HOST_PROVIDER_ENV_SCRUB_KEYS,
  BUILTIN_RUNTIME_PROVIDER_ENV_KEYS,
  getRuntimeProviderDisplayName,
  isBottegaContext,
  type BottegaRuntimeConfig,
  type RuntimeConfig,
} from "@botiverse/raft-shared";
import { writeAgentStateText } from "../agentStateFiles";
import type { OarLaunch } from "./oarLaunch";

/** The custom endpoint a gateway is written as: not one of pi-ai's provider ids, so its key is BOTTEGA_KEY_RAFT_GATEWAY. */
export const BOTTEGA_GATEWAY_ENDPOINT_ID = "raft-gateway";
const KEY_PREFIX = "BOTTEGA_KEY_";
/** The directory under the Raft home holding one bottega home per launch owner. */
export const BOTTEGA_HOMES_DIRECTORY = "bottega-home";

/** bottega's own `keyVar` (core/src/store.ts): the variable an endpoint's key is read from. */
export function bottegaKeyVar(endpointId: string): string {
  return `${KEY_PREFIX}${endpointId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

/** The agent's (or Worker's) own bottega home: `<raft home>/bottega-home/<owner>`. */
export function bottegaHomeDir(raftHome: string, ownerKey: string): string {
  const part = ownerKey.replace(/[^a-zA-Z0-9_.-]/g, "_");
  if (part === "" || part === "." || part === "..") throw new Error("not a launch owner key");
  return path.join(raftHome, BOTTEGA_HOMES_DIRECTORY, part);
}

/** A Bottega config that carries a provider: the launches this module configures. */
export function bottegaProviderConfig(config: RuntimeConfig): (BottegaRuntimeConfig & { provider: NonNullable<BottegaRuntimeConfig["provider"]> }) | null {
  return config.runtime === "bottega" && config.provider ? config as BottegaRuntimeConfig & { provider: NonNullable<BottegaRuntimeConfig["provider"]> } : null;
}

interface BottegaEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  api: "openai-completions" | "anthropic-messages";
  models: Array<{ id: string; reasoning: boolean; images?: true; context?: number; maxTokens?: number }>;
}

/** What the launch is given: the route `open` takes, the endpoints and context size for settings.json, and the one key variable. */
export interface BottegaProviderPlan {
  model: string;
  endpoints: BottegaEndpoint[];
  /** `defaults.context`; absent leaves the size to bottega. */
  context?: number;
  keyVar: string;
  apiKey: string;
}

function gatewayBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Bottega gateway base URL is not a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Bottega gateway base URL must use http:// or https://");
  // A key never rides in the URL: the endpoint file holds the URL, and a URL with credentials is refused rather than written.
  if (parsed.username || parsed.password) throw new Error("Bottega gateway base URL must not contain credentials");
  // Nor a query or fragment (`?api_key=...`): the key goes only in the child's environment, never in the file.
  if (parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")) throw new Error("Bottega gateway base URL must not contain a query or fragment");
  return raw.replace(/\/+$/, "");
}

export function planBottegaProvider(config: NonNullable<ReturnType<typeof bottegaProviderConfig>>): BottegaProviderPlan {
  const plan = planBottegaRoute(config);
  // A size is a preset model's only: a gateway model keeps its endpoint's own context, even when a
  // config switched from a preset to a gateway (through the API) without clearing it.
  return config.provider.kind === "preset" && isBottegaContext(config.context) ? { ...plan, context: config.context } : plan;
}

function planBottegaRoute(config: NonNullable<ReturnType<typeof bottegaProviderConfig>>): BottegaProviderPlan {
  const { provider, model } = config;
  if (!provider.apiKey) throw new Error("Bottega provider has no API key");
  if (provider.kind === "preset") {
    const keyVar = BUILTIN_RUNTIME_PROVIDER_ENV_KEYS[provider.providerId];
    if (!keyVar) throw new Error(`Bottega has no key variable for provider ${provider.providerId}`);
    // A preset model is the catalog's `<provider>/<model>`, the route bottega opens on.
    if (model.kind !== "preset" || !model.id.startsWith(`${provider.providerId}/`) || model.id.length <= provider.providerId.length + 1) {
      throw new Error(`Bottega selects a ${provider.providerId} model from its catalog, as ${provider.providerId}/<model>`);
    }
    return { model: model.id, endpoints: [], keyVar, apiKey: provider.apiKey };
  }
  if (model.kind !== "custom" || !model.name) throw new Error("A Bottega gateway runs a model named by the gateway");
  const gateway = BUILTIN_RUNTIME_GATEWAY_PROVIDERS.find((entry) => entry.id === provider.providerId);
  if (!gateway) throw new Error(`Bottega has no gateway ${provider.providerId}`);
  return {
    model: `${BOTTEGA_GATEWAY_ENDPOINT_ID}/${model.name}`,
    endpoints: [{
      id: BOTTEGA_GATEWAY_ENDPOINT_ID,
      name: getRuntimeProviderDisplayName(provider.providerId),
      baseUrl: gatewayBaseUrl(provider.baseUrl),
      api: provider.providerId === "anthropic-compatible" ? "anthropic-messages" : "openai-completions",
      models: [{
        id: model.name,
        // As Built-in registers a gateway model it does not know (configureBuiltInGatewayCustomModel).
        reasoning: true,
        ...(provider.supportsImageInput === true ? { images: true as const } : {}),
        ...(model.contextWindow !== undefined ? { context: model.contextWindow } : {}),
        ...(model.maxOutputTokens !== undefined ? { maxTokens: model.maxOutputTokens } : {}),
      }],
    }],
    keyVar: bottegaKeyVar(BOTTEGA_GATEWAY_ENDPOINT_ID),
    apiKey: provider.apiKey,
  };
}

/** A directory with owner-only rights that is the directory itself, not a link to one elsewhere. */
function ownerOnlyDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Bottega home is not a directory");
  chmodSync(dir, 0o700);
}

const SETTINGS_READ_MAX_BYTES = 1024 * 1024;

/**
 * The `defaults` of the settings.json already in the home, or none: a missing,
 * unreadable or oversized file, or anything but a regular file (a planted
 * link is not followed).
 */
function existingDefaults(file: string): Record<string, unknown> {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return {};
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > SETTINGS_READ_MAX_BYTES) return {};
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    const defaults = parsed && typeof parsed === "object" ? (parsed as { defaults?: unknown }).defaults : undefined;
    return defaults && typeof defaults === "object" && !Array.isArray(defaults) ? { ...defaults as Record<string, unknown> } : {};
  } catch {
    return {};
  } finally {
    closeSync(fd);
  }
}

/**
 * Write the agent's bottega home: the directory (0700) and `settings.json`
 * (0600, through a fresh temp file, so a link planted at its name is replaced,
 * never followed) with the endpoints and no key. Rewritten on every launch,
 * so a provider change leaves no endpoint behind. `defaults` other than the
 * context size are kept as they are; `defaults.context` is the plan's, or
 * removed when it has none (bottega's own default). It applies from the
 * launch it is written for: bottega reads it when a session opens or resumes.
 */
export function writeBottegaHome(home: string, plan: BottegaProviderPlan): void {
  ownerOnlyDirectory(path.dirname(home));
  ownerOnlyDirectory(home);
  const file = path.join(home, "settings.json");
  const { context: _previous, ...kept } = existingDefaults(file);
  const defaults = plan.context !== undefined ? { ...kept, context: plan.context } : kept;
  const settings = { endpoints: plan.endpoints, ...(Object.keys(defaults).length > 0 ? { defaults } : {}) };
  writeAgentStateText(file, `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * The child's environment for this provider, from the launch's overlay (as
 * OAR applies it over the daemon's environment: a string sets, null removes):
 * BOTTEGA_HOME is the agent's, every provider credential bottega would read
 * is removed, then the one key is set. `credentialEnvNames` is OAR's list of
 * the variables bottega reads (bottegaRuntime.credentials.env).
 */
export function bottegaProviderEnv(
  overlay: Record<string, string | null>,
  inherited: NodeJS.ProcessEnv,
  home: string,
  plan: BottegaProviderPlan,
  credentialEnvNames: readonly string[],
): Record<string, string | null> {
  const env: Record<string, string | null> = { ...overlay };
  const cleared = new Set([...credentialEnvNames, ...BUILTIN_RUNTIME_HOST_PROVIDER_ENV_SCRUB_KEYS]);
  for (const name of [...Object.keys(inherited), ...Object.keys(overlay)]) {
    if (name.toUpperCase().startsWith(KEY_PREFIX)) cleared.add(name);
  }
  for (const name of cleared) env[name] = null;
  env.BOTTEGA_HOME = home;
  env[plan.keyVar] = plan.apiKey;
  return env;
}

/**
 * The launch with the agent's provider: its own home written, the key in the
 * child's environment, and the route bottega opens on. Null config provider:
 * the launch as it was (bottega reads the computer's own configuration).
 */
export function withBottegaProvider(
  launch: OarLaunch,
  config: RuntimeConfig,
  home: string,
  credentialEnvNames: readonly string[],
  inherited: NodeJS.ProcessEnv = process.env,
): OarLaunch {
  const configured = bottegaProviderConfig(config);
  if (!configured) return launch;
  const plan = planBottegaProvider(configured);
  writeBottegaHome(home, plan);
  return {
    ...launch,
    options: {
      ...launch.options,
      env: bottegaProviderEnv(launch.options.env ?? {}, inherited, home, plan, credentialEnvNames),
      model: plan.model,
    },
  };
}
