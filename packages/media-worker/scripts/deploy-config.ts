/**
 * Deploy-time config renderer & validator for `raft-media` (`wrangler.jsonc`),
 * mirroring `packages/content-worker/scripts/deploy-config.ts`.
 *
 * Enforces:
 * - Zero Workers Logs / Traces (`observability.enabled === false`,
 *   `observability.logs.enabled === false`, `observability.traces.enabled === false`),
 *   no `tail_consumers`, no `logpush`.
 * - No `workers_dev`, no `preview_urls`, no `routes`, no `custom_domains`,
 *   no `r2_buckets`, no D1/KV.
 * - Origin isolation: `MEDIA_WORKER_ORIGIN` never shares a site or origin with
 *   `APP_ORIGIN`, `EXTRA_APP_ORIGINS`, or `FRAMED_BY_ORIGINS`.
 * - Bucket isolation: `MEDIA_WORKER_FORBIDDEN_BUCKETS` is required and none of
 *   `R2_DIRECT_BUCKET`, `R2_LEGACY_BUCKET`, `R2_PRIVATE_THUMBS_BUCKET` may
 *   reference a forbidden (public CDN or quarantine) bucket.
 * - Exact required secrets list (`MEDIA_SIGNING_KEYS`, `R2_READ_ACCESS_KEY_ID`,
 *   `R2_READ_SECRET_ACCESS_KEY`) with `type === "secret_text"`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { extraAppOriginsOf, framedByOriginsOf, isValidHttpsOrigin } from "../src/frameAncestors";

export const REQUIRED_SECRETS = [
  "MEDIA_SIGNING_KEYS",
  "R2_READ_ACCESS_KEY_ID",
  "R2_READ_SECRET_ACCESS_KEY",
] as const;

const VARS = [
  "APP_ORIGIN",
  "EXTRA_APP_ORIGINS",
  "FRAMED_BY_ORIGINS",
  "MEDIA_ORIGIN",
  "R2_DIRECT_BUCKET",
  "R2_ENDPOINT",
  "R2_LEGACY_BUCKET",
  "R2_PRIVATE_THUMBS_BUCKET",
] as const;

const R2_ENDPOINT_RE = /^https:\/\/[0-9a-f]{32}(?:\.[a-z]+)?\.r2\.cloudflarestorage\.com$/;
const R2_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const WORKER_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const CF_GENERATED_CONFIG = "wrangler.deploy.generated.json";

export type BucketDigestsManifest = {
  schema_version: 1;
  config_commit: string;
  targets: Partial<Record<"staging" | "production", string>>;
};

export function computeBucketDigest(target: string, buckets: DerivedServerBuckets): string {
  const canonical = JSON.stringify({
    target,
    directBucket: buckets.directBucket,
    legacyBucket: buckets.legacyBucket,
    privateThumbsBucket: buckets.privateThumbsBucket,
    forbiddenBuckets: [...new Set(buckets.forbiddenBuckets)].sort(),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function parseBucketDigestsManifest(text: string): BucketDigestsManifest {
  const raw = parseJson(text, "bucket-digests.v1.json");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("bucket-digests.v1.json must be a JSON object");
  }
  const obj = raw as Json;
  if (obj.schema_version !== 1) {
    throw new Error("bucket-digests.v1.json schema_version must be 1");
  }
  if (typeof obj.config_commit !== "string" || !GIT_SHA_RE.test(obj.config_commit)) {
    throw new Error("bucket-digests.v1.json config_commit must be a 40-char lowercase git SHA");
  }
  if (obj.targets === null || typeof obj.targets !== "object" || Array.isArray(obj.targets)) {
    throw new Error("bucket-digests.v1.json targets must be an object");
  }
  const targets: BucketDigestsManifest["targets"] = {};
  for (const [key, value] of Object.entries(obj.targets as Json)) {
    if (key !== "staging" && key !== "production") {
      throw new Error(`bucket-digests.v1.json has unsupported target: ${key}`);
    }
    if (typeof value !== "string" || !SHA256_RE.test(value)) {
      throw new Error(`bucket-digests.v1.json digest for ${key} must be a 64-char lowercase hex sha256`);
    }
    targets[key] = value;
  }
  return {
    schema_version: 1,
    config_commit: obj.config_commit,
    targets,
  };
}

export function checkCfBuildTargetAndBranch(env: NodeJS.ProcessEnv): "staging" | "production" {
  const target = env.MEDIA_WORKER_TARGET?.trim() ?? "";
  if (target !== "staging" && target !== "production") {
    throw new Error(`MEDIA_WORKER_TARGET must be "staging" or "production" (got: ${target || "empty"})`);
  }
  const branch = env.WORKERS_CI_BRANCH?.trim() ?? "";
  if (branch) {
    if (target === "staging" && branch !== "staging") {
      throw new Error(`refusing Cloudflare Build for staging from non-staging branch: ${branch}`);
    }
    if (target === "production" && branch !== "staging" && !branch.startsWith("release/")) {
      throw new Error(`refusing Cloudflare Build for production from unsupported branch: ${branch}`);
    }
  }
  return target;
}

const OBSERVABILITY_OFF = {
  enabled: false,
  logs: { enabled: false },
  traces: { enabled: false },
} as const;

type Json = Record<string, unknown>;
type DeployEnv = {
  name: string;
  workers_dev: false;
  preview_urls: false;
  observability: typeof OBSERVABILITY_OFF;
  vars: Record<(typeof VARS)[number], string>;
};

export type DerivedServerBuckets = {
  directBucket: string;
  legacyBucket: string;
  privateThumbsBucket: string;
  forbiddenBuckets: string[];
};

export function parseJsonc(text: string, label: string): Json {
  const { config, error } = ts.parseConfigFileTextToJson(label, text);
  if (error || config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${label} is not a JSON object`);
  }
  return config as Json;
}

function required(env: NodeJS.ProcessEnv, name: string, pattern: RegExp | null, what: string): string {
  const value = env[name]?.trim() ?? "";
  if (!value) throw new Error(`missing ${name}`);
  if (pattern && !pattern.test(value)) throw new Error(`${name} is not ${what}`);
  return value;
}

function requiredHttpsOrigin(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name, null, "");
  if (!isValidHttpsOrigin(value)) {
    throw new Error(`${name} is not a valid https origin`);
  }
  return value;
}

const siteOf = (host: string) => host.split(".").slice(-2).join(".");

function checkBase(base: Json): void {
  for (const key of ["routes", "route", "custom_domains", "env"]) {
    if (key in base) {
      throw new Error(`wrangler.jsonc must not declare "${key}" (routes are managed Fail Closed in Terraform; deploy adds env)`);
    }
  }
  if (base.workers_dev !== false) throw new Error("wrangler.jsonc must keep workers_dev: false");
  if (base.preview_urls !== false) throw new Error("wrangler.jsonc must keep preview_urls: false");

  if (!("observability" in base)) {
    throw new Error("wrangler.jsonc must explicitly declare observability with enabled: false");
  }
  const obs = base.observability as Json | null;
  if (obs === null || typeof obs !== "object" || Array.isArray(obs)) {
    throw new Error("wrangler.jsonc observability must be an object");
  }
  if (obs.enabled !== false) {
    throw new Error("wrangler.jsonc observability.enabled must be false (signed media URLs travel in query params)");
  }
  const logs = obs.logs as Json | null | undefined;
  if (logs === null || typeof logs !== "object" || Array.isArray(logs) || logs.enabled !== false) {
    throw new Error("wrangler.jsonc observability.logs.enabled must be false (signed media URLs travel in query params)");
  }
  const traces = obs.traces as Json | null | undefined;
  if (traces === null || typeof traces !== "object" || Array.isArray(traces) || traces.enabled !== false) {
    throw new Error("wrangler.jsonc observability.traces.enabled must be false (traces record signed URLs)");
  }

  for (const forbidden of [
    "r2_buckets",
    "d1_databases",
    "durable_objects",
    "kv_namespaces",
    "services",
    "queues",
    "hyperdrive",
    "analytics_engine_datasets",
    "tail_consumers",
    "logpush",
  ]) {
    if (forbidden in base) {
      throw new Error(`wrangler.jsonc must not declare "${forbidden}"`);
    }
  }

  const vars = base.vars;
  if (vars === null || typeof vars !== "object" || Array.isArray(vars) || Object.keys(vars).sort().join(",") !== VARS.join(",")) {
    throw new Error(`wrangler.jsonc vars must be exactly ${VARS.join(", ")}`);
  }
}

export function renderDeployConfig(
  baseText: string,
  envName: string,
  env: NodeJS.ProcessEnv,
  options?: { expectedBucketDigest?: string },
): Json {
  if (!/^[a-z][a-z0-9-]*$/.test(envName)) {
    throw new Error("environment name must be lowercase letters, digits and dashes");
  }
  const base = parseJsonc(baseText, "wrangler.jsonc");
  checkBase(base);

  const name = required(env, "MEDIA_WORKER_NAME", WORKER_NAME_RE, "a Worker name");
  const mediaOrigin = requiredHttpsOrigin(env, "MEDIA_WORKER_ORIGIN");
  const appOrigin = requiredHttpsOrigin(env, "MEDIA_WORKER_APP_ORIGIN");
  const extraAppOrigins = extraAppOriginsOf(env.MEDIA_WORKER_EXTRA_APP_ORIGINS);
  const hostOrigins = [appOrigin, ...extraAppOrigins.filter((origin) => origin !== appOrigin)];
  const framedByOrigins = framedByOriginsOf(env.MEDIA_WORKER_FRAMED_BY_ORIGINS, hostOrigins);

  // Origin & site isolation: media host must never share a site with the Raft app or its framers.
  const mediaSite = siteOf(new URL(mediaOrigin).hostname);
  for (const origin of [...hostOrigins, ...framedByOrigins]) {
    if (!origin.startsWith("https://")) continue;
    const otherHost = new URL(origin).hostname;
    if (origin === mediaOrigin || siteOf(otherHost) === mediaSite) {
      throw new Error(`MEDIA_WORKER_ORIGIN (${mediaOrigin}) must be on an isolated site from ${origin}`);
    }
  }

  const r2Endpoint = required(env, "MEDIA_WORKER_R2_ENDPOINT", R2_ENDPOINT_RE, "an R2 S3 endpoint origin");
  const directBucket = required(env, "MEDIA_WORKER_R2_DIRECT_BUCKET", R2_BUCKET_RE, "an R2 bucket name");
  const legacyBucket = required(env, "MEDIA_WORKER_R2_LEGACY_BUCKET", R2_BUCKET_RE, "an R2 bucket name");
  const privateThumbsBucket = required(env, "MEDIA_WORKER_R2_PRIVATE_THUMBS_BUCKET", R2_BUCKET_RE, "an R2 bucket name");

  // Required guardrail: public CDN and quarantine bucket names MUST be listed so
  // deploy config rendering fails closed if either is accidentally wired into raft-media.
  const forbiddenRaw = required(env, "MEDIA_WORKER_FORBIDDEN_BUCKETS", null, "a comma-separated bucket list");
  const forbiddenBuckets = new Set<string>();
  for (const bucket of forbiddenRaw.split(",").map((entry) => entry.trim()).filter(Boolean)) {
    if (!R2_BUCKET_RE.test(bucket)) {
      throw new Error(`MEDIA_WORKER_FORBIDDEN_BUCKETS contains invalid bucket name: ${bucket}`);
    }
    forbiddenBuckets.add(bucket);
  }
  if (forbiddenBuckets.size === 0) {
    throw new Error("MEDIA_WORKER_FORBIDDEN_BUCKETS must list at least the public CDN and quarantine buckets");
  }

  for (const [label, bucket] of [
    ["MEDIA_WORKER_R2_DIRECT_BUCKET", directBucket],
    ["MEDIA_WORKER_R2_LEGACY_BUCKET", legacyBucket],
    ["MEDIA_WORKER_R2_PRIVATE_THUMBS_BUCKET", privateThumbsBucket],
  ] as const) {
    if (forbiddenBuckets.has(bucket)) {
      throw new Error(`${label} must not reference a forbidden (public CDN or quarantine) bucket: ${bucket}`);
    }
  }

  const expectedDigest = (options?.expectedBucketDigest ?? env.MEDIA_WORKER_EXPECTED_BUCKET_DIGEST)?.trim() ?? "";
  if (expectedDigest) {
    if (!SHA256_RE.test(expectedDigest)) {
      throw new Error("expected bucket digest must be a 64-char lowercase hex sha256");
    }
    const actualDigest = computeBucketDigest(envName, {
      directBucket,
      legacyBucket,
      privateThumbsBucket,
      forbiddenBuckets: [...forbiddenBuckets].sort(),
    });
    if (actualDigest !== expectedDigest) {
      throw new Error(
        `bucket set digest mismatch for ${envName}: computed ${actualDigest}, expected ${expectedDigest} (update Cloudflare build vars or pinned digest)`,
      );
    }
  }

  return {
    ...base,
    env: {
      [envName]: {
        name,
        workers_dev: false,
        preview_urls: false,
        observability: OBSERVABILITY_OFF,
        vars: {
          APP_ORIGIN: appOrigin,
          EXTRA_APP_ORIGINS: extraAppOrigins.join(","),
          FRAMED_BY_ORIGINS: framedByOrigins.join(","),
          MEDIA_ORIGIN: mediaOrigin,
          R2_DIRECT_BUCKET: directBucket,
          R2_ENDPOINT: r2Endpoint,
          R2_LEGACY_BUCKET: legacyBucket,
          R2_PRIVATE_THUMBS_BUCKET: privateThumbsBucket,
        },
      },
    },
  };
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function unescapeHclString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) throw new Error("unterminated escape in HCL string");
    const esc = raw[i]!;
    if (esc === "\"" || esc === "\\") out += esc;
    else if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else out += `\\${esc}`;
  }
  return out;
}

/**
 * Extracts string entries from the single top-level `extra_environment_variables = { ... }`
 * map in a Terraform `.tfvars` file (handling `#`/`//` line comments, block comments,
 * quoted or bare keys, and escaped strings).
 */
export function parseExtraEnvironmentVariablesFromTfvars(tfvarsText: string): Record<string, string> {
  const len = tfvarsText.length;
  let i = 0;
  let depth = 0;

  const skipWsAndComments = (): void => {
    while (i < len) {
      const ch = tfvarsText[i]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i += 1;
        continue;
      }
      if (ch === "#" || (ch === "/" && tfvarsText[i + 1] === "/")) {
        while (i < len && tfvarsText[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && tfvarsText[i + 1] === "*") {
        i += 2;
        const end = tfvarsText.indexOf("*/", i);
        if (end === -1) throw new Error("unterminated block comment in tfvars");
        i = end + 2;
        continue;
      }
      break;
    }
  };

  const readQuotedString = (): string => {
    if (tfvarsText[i] !== "\"") throw new Error("expected quoted string in tfvars");
    i += 1;
    const start = i;
    while (i < len) {
      const ch = tfvarsText[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\"") {
        const value = unescapeHclString(tfvarsText.slice(start, i));
        i += 1;
        return value;
      }
      if (ch === "\n") throw new Error("unterminated string literal in tfvars");
      i += 1;
    }
    throw new Error("unterminated string literal in tfvars");
  };

  const readIdent = (): string => {
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(tfvarsText[i]!)) i += 1;
    return tfvarsText.slice(start, i);
  };

  let foundBlock: Record<string, string> | null = null;

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    const ch = tfvarsText[i]!;
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const name = readIdent();
      skipWsAndComments();
      if (name === "extra_environment_variables" && tfvarsText[i] === "=") {
        i += 1;
        skipWsAndComments();
        if (tfvarsText[i] !== "{") {
          throw new Error("extra_environment_variables must be a map literal");
        }
        if (foundBlock !== null) {
          throw new Error("duplicate extra_environment_variables block in tfvars");
        }
        i += 1;
        const map: Record<string, string> = {};
        while (i < len) {
          skipWsAndComments();
          if (i >= len) throw new Error("unterminated extra_environment_variables block in tfvars");
          if (tfvarsText[i] === "}") {
            i += 1;
            break;
          }
          const key = tfvarsText[i] === "\"" ? readQuotedString() : readIdent();
          if (!key) throw new Error("expected key inside extra_environment_variables");
          skipWsAndComments();
          if (tfvarsText[i] !== "=") throw new Error(`expected '=' after key ${key} in extra_environment_variables`);
          i += 1;
          skipWsAndComments();
          const val = readQuotedString();
          if (key in map) throw new Error(`duplicate key ${key} in extra_environment_variables`);
          map[key] = val;
          skipWsAndComments();
          if (tfvarsText[i] === ",") i += 1;
        }
        foundBlock = map;
        continue;
      }
      continue;
    }
    if (ch === "\"") {
      readQuotedString();
    } else if (ch === "{" || ch === "[") {
      depth += 1;
      i += 1;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      i += 1;
    } else {
      i += 1;
    }
  }

  if (foundBlock === null) {
    throw new Error("missing extra_environment_variables block in tfvars");
  }
  return foundBlock;
}

/**
 * Derives both the allowed private attachment/thumbnail buckets and
 * `MEDIA_WORKER_FORBIDDEN_BUCKETS` directly from the Server's pinned
 * `terraform.tfvars` `extra_environment_variables` map so no bucket name is
 * hand-typed separately for the Worker.
 */
export function deriveServerBucketsFromTfvars(
  tfvarsText: string,
  expectedEndpoint?: string,
): DerivedServerBuckets {
  const vars = parseExtraEnvironmentVariablesFromTfvars(tfvarsText);
  const reqBucket = (name: string): string => {
    const value = vars[name]?.trim() ?? "";
    if (!value) throw new Error(`server tfvars extra_environment_variables is missing ${name}`);
    if (!R2_BUCKET_RE.test(value)) throw new Error(`server tfvars ${name} is not a valid R2 bucket name: ${value}`);
    return value;
  };

  const directBucket = reqBucket("S3_DIRECT_UPLOAD_BUCKET");
  const legacyBucket = reqBucket("S3_ATTACHMENTS_BUCKET");
  const privateThumbsBucket = reqBucket("S3_PRIVATE_THUMBS_BUCKET");
  const cdnBucket = reqBucket("S3_CDN_BUCKET");
  const quarantineBucket = reqBucket("S3_ATTACHMENT_QUARANTINE_BUCKET");

  const forbiddenSet = new Set<string>([cdnBucket, quarantineBucket]);
  const publicContentBucket = vars.S3_PUBLIC_CONTENT_BUCKET?.trim();
  if (publicContentBucket) {
    if (!R2_BUCKET_RE.test(publicContentBucket)) {
      throw new Error(`server tfvars S3_PUBLIC_CONTENT_BUCKET is not a valid R2 bucket name: ${publicContentBucket}`);
    }
    forbiddenSet.add(publicContentBucket);
  }

  if (expectedEndpoint) {
    const normalizedExpected = expectedEndpoint.trim();
    if (!R2_ENDPOINT_RE.test(normalizedExpected)) {
      throw new Error("expectedEndpoint is not an R2 S3 endpoint origin");
    }
    for (const epKey of ["S3_DIRECT_UPLOAD_ENDPOINT", "S3_ENDPOINT"] as const) {
      const configured = vars[epKey]?.trim();
      if (configured && configured !== normalizedExpected) {
        throw new Error(`server tfvars ${epKey} (${configured}) disagrees with MEDIA_WORKER_R2_ENDPOINT (${normalizedExpected})`);
      }
    }
  }

  const forbiddenBuckets = [...forbiddenSet].sort();
  for (const [label, bucket] of [
    ["S3_DIRECT_UPLOAD_BUCKET", directBucket],
    ["S3_ATTACHMENTS_BUCKET", legacyBucket],
    ["S3_PRIVATE_THUMBS_BUCKET", privateThumbsBucket],
  ] as const) {
    if (forbiddenSet.has(bucket)) {
      throw new Error(`server tfvars ${label} (${bucket}) overlaps forbidden buckets (${forbiddenBuckets.join(", ")})`);
    }
  }

  return {
    directBucket,
    legacyBucket,
    privateThumbsBucket,
    forbiddenBuckets,
  };
}

export function deployEnvOf(rendered: Json, envName: string): DeployEnv {
  const envs = rendered.env as Record<string, DeployEnv> | undefined;
  if (!envs || Object.keys(envs).join(",") !== envName) {
    throw new Error(`rendered config must have exactly the environment ${envName}`);
  }
  return envs[envName]!;
}

export function verifySecretNames(secretListJson: string): void {
  const parsed = parseJson(secretListJson, "secret list");
  if (!Array.isArray(parsed)) throw new Error("secret list must be an array");
  const names: string[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("secret list entry must be an object");
    }
    const { name, type } = entry as { name?: unknown; type?: unknown };
    if (typeof name !== "string" || !name) {
      throw new Error("secret list entry is missing string name");
    }
    if (type !== "secret_text") {
      throw new Error(`secret ${name} must have type "secret_text"`);
    }
    names.push(name);
  }
  names.sort();
  const expected = [...REQUIRED_SECRETS].sort();
  if (names.join(",") !== expected.join(",")) {
    throw new Error(`Worker secrets must be exactly ${expected.join(", ")}; got ${names.join(", ") || "(none)"}`);
  }
}

export function selectVersionId(deploymentsJson: string, message: string): string {
  const deployments = parseJson(deploymentsJson, "deployment list");
  if (!Array.isArray(deployments)) throw new Error("deployment list must be an array");
  if (deployments.length === 0) throw new Error("no deployments");
  const named = deployments.filter((each) => each?.annotations?.["workers/message"] === message);
  if (named.length > 1) {
    throw new Error(`expected at most one deployment with message ${message}, found ${named.length}`);
  }
  const newest = () =>
    [...deployments].sort((a, b) => String(b?.created_on ?? "").localeCompare(String(a?.created_on ?? "")))[0];
  const versions = (named[0] ?? newest()).versions;
  if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100) {
    throw new Error("the deployment must have exactly one version at 100 percent");
  }
  const id = versions[0]?.version_id;
  if (typeof id !== "string" || !UUID_RE.test(id)) throw new Error("deployment version id missing");
  return id;
}

type Binding = { name?: unknown; type?: unknown; [key: string]: unknown };

function oneBinding(bindings: Binding[], name: string, type: string): Binding {
  const found = bindings.filter((each) => each.name === name && each.type === type);
  if (found.length !== 1) throw new Error(`expected one ${type} binding named ${name}`);
  return found[0]!;
}

export function verifyVersion(
  versionJson: string,
  expected: { env: DeployEnv; versionId: string; message: string; secrets: boolean },
): void {
  const version = parseJson(versionJson, "version readback") as Json | null;
  if (!version || typeof version !== "object" || Array.isArray(version)) {
    throw new Error("version readback must be an object");
  }
  if (version.id !== expected.versionId) throw new Error("version id readback mismatch");
  if ((version.annotations as Json | undefined)?.["workers/message"] !== expected.message) {
    throw new Error("deploy message readback mismatch");
  }
  const resources = version.resources as Json | undefined;
  const bindings = resources?.bindings;
  if (!Array.isArray(bindings)) throw new Error("version bindings missing");

  // Only plain_text vars and secret_text secrets are permitted: no R2/D1/KV/service/browser bindings.
  for (const binding of bindings as Binding[]) {
    if (binding.type !== "plain_text" && binding.type !== "secret_text") {
      throw new Error(`unexpected non-text binding ${String(binding.name)} of type ${String(binding.type)}`);
    }
  }

  const plain = (bindings as Binding[]).filter((each) => each.type === "plain_text");
  const wantVars = [...VARS].sort();
  const haveVars = plain.map((each) => String(each.name)).sort();
  if (haveVars.join(",") !== wantVars.join(",")) {
    throw new Error(`plain_text var set mismatch: expected ${wantVars.join(", ")}; found ${haveVars.join(", ")}`);
  }
  for (const name of VARS) {
    if (oneBinding(bindings as Binding[], name, "plain_text").text !== expected.env.vars[name]) {
      throw new Error(`${name} readback mismatch`);
    }
  }

  const secrets = (bindings as Binding[])
    .filter((each) => each.type === "secret_text")
    .map((each) => String(each.name))
    .sort();
  const wantSecrets = expected.secrets ? [...REQUIRED_SECRETS].sort() : [];
  if (secrets.join(",") !== wantSecrets.join(",")) {
    throw new Error(`secret names mismatch: expected ${wantSecrets.join(", ") || "none"}; found ${secrets.join(", ") || "none"}`);
  }

  const obs = (resources?.observability ?? version.observability) as Json | undefined;
  if (obs && typeof obs === "object" && !Array.isArray(obs)) {
    const logs = obs.logs as Json | undefined;
    const traces = obs.traces as Json | undefined;
    if (obs.enabled === true || logs?.enabled === true || traces?.enabled === true) {
      throw new Error("deployed version must keep observability, logs, and traces disabled");
    }
  }
}

function runWrangler(args: string[]): void {
  const result = spawnSync("wrangler", args, { stdio: "inherit" });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`wrangler ${args.join(" ")} failed with exit code ${String(result.status)}`);
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "derive-server-buckets" && (args.length === 1 || args.length === 2)) {
    const [tfvarsPath, expectedEndpoint] = args as [string, string | undefined];
    const derived = deriveServerBucketsFromTfvars(await readFile(tfvarsPath, "utf8"), expectedEndpoint);
    process.stdout.write(
      [
        `MEDIA_WORKER_R2_DIRECT_BUCKET=${derived.directBucket}`,
        `MEDIA_WORKER_R2_LEGACY_BUCKET=${derived.legacyBucket}`,
        `MEDIA_WORKER_R2_PRIVATE_THUMBS_BUCKET=${derived.privateThumbsBucket}`,
        `MEDIA_WORKER_FORBIDDEN_BUCKETS=${derived.forbiddenBuckets.join(",")}`,
      ].join("\n") + "\n",
    );
    return;
  }
  if (command === "bucket-digest" && (args.length === 2 || args.length === 3)) {
    const [target, tfvarsPath, expectedEndpoint] = args as [string, string, string | undefined];
    if (target !== "staging" && target !== "production") {
      throw new Error(`bucket-digest target must be "staging" or "production" (got: ${target})`);
    }
    const derived = deriveServerBucketsFromTfvars(await readFile(tfvarsPath, "utf8"), expectedEndpoint);
    process.stdout.write(`${computeBucketDigest(target, derived)}\n`);
    return;
  }
  if (command === "render" && args.length === 2) {
    const [envName, outputPath] = args as [string, string];
    const baseText = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    const rendered = renderDeployConfig(baseText, envName, process.env);
    await writeFile(outputPath, `${JSON.stringify(rendered, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return;
  }
  if (command === "cf-build" && args.length === 0) {
    const target = checkCfBuildTargetAndBranch(process.env);
    const manifest = parseBucketDigestsManifest(
      await readFile(new URL("../bucket-digests.v1.json", import.meta.url), "utf8"),
    );
    const expectedBucketDigest = manifest.targets[target];
    if (!expectedBucketDigest) {
      throw new Error(`bucket-digests.v1.json has no pinned digest for target "${target}"`);
    }
    const baseText = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
    const rendered = renderDeployConfig(baseText, target, process.env, { expectedBucketDigest });
    const outUrl = new URL(`../${CF_GENERATED_CONFIG}`, import.meta.url);
    await rm(outUrl, { force: true });
    await writeFile(outUrl, `${JSON.stringify(rendered, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    runWrangler(["deploy", "--config", CF_GENERATED_CONFIG, "--env", target, "--dry-run", "--outdir", "dist"]);
    return;
  }
  if (command === "cf-deploy" && args.length === 0) {
    const target = checkCfBuildTargetAndBranch(process.env);
    const outUrl = new URL(`../${CF_GENERATED_CONFIG}`, import.meta.url);
    const rendered = parseJson(await readFile(outUrl, "utf8"), CF_GENERATED_CONFIG) as Json;
    deployEnvOf(rendered, target);
    const sha = process.env.WORKERS_CI_COMMIT_SHA?.trim() || "unknown";
    const buildId = process.env.WORKERS_CI_BUILD_UUID?.trim() || "manual";
    const message = `source_sha=${sha};cf_build=${buildId}`;
    runWrangler(["deploy", "--config", CF_GENERATED_CONFIG, "--env", target, "--message", message]);
    return;
  }
  if (command === "secrets" && args.length === 1) {
    const text = await readFile(args[0]!, "utf8");
    verifySecretNames(text);
    return;
  }
  if (command === "select-version" && args.length === 2) {
    process.stdout.write(`${selectVersionId(await readFile(args[0]!, "utf8"), args[1]!)}\n`);
    return;
  }
  if (command === "verify-version" && (args.length === 5 || (args.length === 6 && args[5] === "--no-secrets"))) {
    const [versionPath, configPath, envName, versionId, message] = args as [string, string, string, string, string];
    const rendered = parseJson(await readFile(configPath, "utf8"), configPath) as Json;
    const env = deployEnvOf(rendered, envName);
    verifyVersion(await readFile(versionPath, "utf8"), {
      env,
      versionId,
      message,
      secrets: args[5] !== "--no-secrets",
    });
    process.stdout.write(`version ${versionId}: bindings and secret names verified\n`);
    return;
  }
  throw new Error(
    "usage: deploy-config.ts derive-server-buckets <tfvars> [expected-endpoint] | bucket-digest <target> <tfvars> [expected-endpoint] | render <env> <output> | cf-build | cf-deploy | secrets <secret-list-file> | select-version <deployments-json> <message> | verify-version <version-json> <config> <env> <version-id> <message> [--no-secrets]",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
