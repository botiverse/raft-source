import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  checkCfBuildTargetAndBranch,
  computeBucketDigest,
  deployEnvOf,
  deriveServerBucketsFromTfvars,
  parseBucketDigestsManifest,
  parseJsonc,
  renderDeployConfig,
  selectVersionId,
  verifySecretNames,
  verifyVersion,
} from "../scripts/deploy-config";

const VALID_ENV: NodeJS.ProcessEnv = {
  MEDIA_WORKER_NAME: "raft-media-staging",
  MEDIA_WORKER_ORIGIN: "https://media-staging.raftusercontent.com",
  MEDIA_WORKER_APP_ORIGIN: "https://raft-app-staging.botiverse.dev",
  MEDIA_WORKER_EXTRA_APP_ORIGINS: "app://raft",
  MEDIA_WORKER_FRAMED_BY_ORIGINS: "https://deck.example.com",
  MEDIA_WORKER_R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  MEDIA_WORKER_R2_DIRECT_BUCKET: "raft-direct-staging",
  MEDIA_WORKER_R2_LEGACY_BUCKET: "raft-legacy-staging",
  MEDIA_WORKER_R2_PRIVATE_THUMBS_BUCKET: "raft-direct-staging",
  MEDIA_WORKER_FORBIDDEN_BUCKETS: "raft-public-cdn-staging,raft-quarantine-staging",
};

test("committed wrangler.jsonc renders cleanly with observability disabled and no R2 bindings", async () => {
  const baseText = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const rendered = renderDeployConfig(baseText, "staging", VALID_ENV) as Record<string, unknown>;
  const expectedObs = {
    enabled: false,
    logs: { enabled: false },
    traces: { enabled: false },
  };
  assert.deepEqual(rendered.observability, expectedObs);
  assert.equal(rendered.workers_dev, false);
  assert.equal(rendered.preview_urls, false);
  assert.equal("r2_buckets" in rendered, false);
  assert.equal("routes" in rendered, false);
  const envStaging = (rendered.env as Record<string, Record<string, unknown>>).staging!;
  assert.deepEqual(envStaging.observability, expectedObs);
  assert.equal(envStaging.workers_dev, false);
  assert.equal(envStaging.preview_urls, false);
});

test("render refuses Workers Logs, traces, tail_consumers, logpush, R2 bindings, workers_dev, origin overlap, or forbidden/missing bucket guards", async () => {
  const baseText = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const mutateBase = (mutate: (obj: Record<string, unknown>) => void) => {
    const parsed = parseJsonc(baseText, "wrangler.jsonc");
    mutate(parsed);
    return JSON.stringify(parsed);
  };

  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.observability = { enabled: true, logs: { enabled: false }, traces: { enabled: false } }; }), "staging", VALID_ENV),
    /observability\.enabled must be false/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.observability = { enabled: false, logs: { enabled: true }, traces: { enabled: false } }; }), "staging", VALID_ENV),
    /observability\.logs\.enabled must be false/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.observability = { enabled: false, logs: { enabled: false }, traces: { enabled: true } }; }), "staging", VALID_ENV),
    /observability\.traces\.enabled must be false/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { delete o.observability; }), "staging", VALID_ENV),
    /must explicitly declare observability/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.tail_consumers = [{ service: "tail" }]; }), "staging", VALID_ENV),
    /must not declare "tail_consumers"/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.logpush = true; }), "staging", VALID_ENV),
    /must not declare "logpush"/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.custom_domains = ["media.example.com"]; }), "staging", VALID_ENV),
    /must not declare "custom_domains"/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.r2_buckets = [{ binding: "R2", bucket_name: "x" }]; }), "staging", VALID_ENV),
    /must not declare "r2_buckets"/,
  );
  assert.throws(
    () => renderDeployConfig(mutateBase((o) => { o.workers_dev = true; }), "staging", VALID_ENV),
    /workers_dev: false/,
  );
  assert.throws(
    () => renderDeployConfig(baseText, "staging", { ...VALID_ENV, MEDIA_WORKER_ORIGIN: "https://media.botiverse.dev" }),
    /isolated site/,
  );
  assert.throws(
    () => renderDeployConfig(baseText, "staging", { ...VALID_ENV, MEDIA_WORKER_FORBIDDEN_BUCKETS: "" }),
    /missing MEDIA_WORKER_FORBIDDEN_BUCKETS/,
  );
  assert.throws(
    () => renderDeployConfig(baseText, "staging", { ...VALID_ENV, MEDIA_WORKER_R2_PRIVATE_THUMBS_BUCKET: "raft-public-cdn-staging" }),
    /forbidden \(public CDN or quarantine\) bucket/,
  );
  assert.throws(
    () => renderDeployConfig(baseText, "staging", { ...VALID_ENV, MEDIA_WORKER_R2_LEGACY_BUCKET: "raft-quarantine-staging" }),
    /forbidden \(public CDN or quarantine\) bucket/,
  );
});

test("verifySecretNames requires exact secret_text Worker secret set", () => {
  verifySecretNames(JSON.stringify([
    { name: "MEDIA_SIGNING_KEYS", type: "secret_text" },
    { name: "R2_READ_ACCESS_KEY_ID", type: "secret_text" },
    { name: "R2_READ_SECRET_ACCESS_KEY", type: "secret_text" },
  ]));
  assert.throws(
    () => verifySecretNames(JSON.stringify([
      { name: "MEDIA_SIGNING_KEYS", type: "plain_text" },
      { name: "R2_READ_ACCESS_KEY_ID", type: "secret_text" },
      { name: "R2_READ_SECRET_ACCESS_KEY", type: "secret_text" },
    ])),
    /must have type "secret_text"/,
  );
  assert.throws(
    () => verifySecretNames(JSON.stringify([{ name: "MEDIA_SIGNING_KEYS", type: "secret_text" }])),
    /Worker secrets must be exactly/,
  );
  assert.throws(
    () => verifySecretNames(JSON.stringify([
      { name: "MEDIA_SIGNING_KEYS", type: "secret_text" },
      { name: "R2_READ_ACCESS_KEY_ID", type: "secret_text" },
      { name: "R2_READ_SECRET_ACCESS_KEY", type: "secret_text" },
      { name: "PORTHOLE_SECRET", type: "secret_text" },
    ])),
    /Worker secrets must be exactly/,
  );
});

const SAMPLE_TFVARS = `
# Other blocks with similar suffixes must be ignored.
trace_upload_extra_environment_variables = {
  S3_CDN_BUCKET = "wrong-bucket"
}

extra_environment_variables = {
  S3_ENDPOINT                     = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
  S3_DIRECT_UPLOAD_ENDPOINT       = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com"
  S3_DIRECT_UPLOAD_BUCKET         = "raft-staging-attachments-v1"
  S3_ATTACHMENTS_BUCKET           = "raft-staging-attachments-v1"
  S3_PRIVATE_THUMBS_BUCKET        = "raft-staging-attachments-v1"
  S3_CDN_BUCKET                   = "raft-staging-content-v1"
  # Optional legacy public content bucket:
  "S3_PUBLIC_CONTENT_BUCKET"      = "raft-staging-public-v0"
  S3_ATTACHMENT_QUARANTINE_BUCKET = "raft-attachment-quarantine-staging"
  /* Escaped JSON string value must parse cleanly */
  ANTIPROTON_KEYS                 = "{\\"k\\":\\"v\\"}"
}
`;

test("deriveServerBucketsFromTfvars extracts allowed and forbidden buckets from extra_environment_variables", () => {
  const derived = deriveServerBucketsFromTfvars(
    SAMPLE_TFVARS,
    "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  );
  assert.deepEqual(derived, {
    directBucket: "raft-staging-attachments-v1",
    legacyBucket: "raft-staging-attachments-v1",
    privateThumbsBucket: "raft-staging-attachments-v1",
    forbiddenBuckets: [
      "raft-attachment-quarantine-staging",
      "raft-staging-content-v1",
      "raft-staging-public-v0",
    ],
  });

  // Optional S3_PUBLIC_CONTENT_BUCKET may be omitted.
  const withoutPublicContent = SAMPLE_TFVARS.replace(/"S3_PUBLIC_CONTENT_BUCKET".*\n/, "");
  assert.deepEqual(deriveServerBucketsFromTfvars(withoutPublicContent).forbiddenBuckets, [
    "raft-attachment-quarantine-staging",
    "raft-staging-content-v1",
  ]);
});

test("deriveServerBucketsFromTfvars fails closed on missing buckets, endpoint mismatch, or overlap", () => {
  assert.throws(
    () => deriveServerBucketsFromTfvars(SAMPLE_TFVARS.replace(/S3_ATTACHMENT_QUARANTINE_BUCKET.*\n/, "")),
    /missing S3_ATTACHMENT_QUARANTINE_BUCKET/,
  );
  assert.throws(
    () => deriveServerBucketsFromTfvars(SAMPLE_TFVARS.replace(/S3_PRIVATE_THUMBS_BUCKET.*\n/, "")),
    /missing S3_PRIVATE_THUMBS_BUCKET/,
  );
  assert.throws(
    () => deriveServerBucketsFromTfvars(
      SAMPLE_TFVARS,
      "https://fedcba9876543210fedcba9876543210.r2.cloudflarestorage.com",
    ),
    /disagrees with MEDIA_WORKER_R2_ENDPOINT/,
  );
  assert.throws(
    () => deriveServerBucketsFromTfvars(
      SAMPLE_TFVARS.replace(
        'S3_PRIVATE_THUMBS_BUCKET        = "raft-staging-attachments-v1"',
        'S3_PRIVATE_THUMBS_BUCKET        = "raft-staging-content-v1"',
      ),
    ),
    /overlaps forbidden buckets/,
  );
});

test("selectVersionId and verifyVersion validate 100% deployment message, exact text bindings, and zero observability", async () => {
  const baseText = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const rendered = renderDeployConfig(baseText, "staging", VALID_ENV);
  const env = deployEnvOf(rendered, "staging");
  const versionId = "11111111-2222-3333-4444-555555555555";
  const message = "source_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa;github_run=123:1";

  const selected = selectVersionId(
    JSON.stringify([
      {
        created_on: "2026-12-06T10:00:00Z",
        annotations: { "workers/message": "older" },
        versions: [{ version_id: "00000000-0000-0000-0000-000000000000", percentage: 100 }],
      },
      {
        created_on: "2026-12-06T11:00:00Z",
        annotations: { "workers/message": message },
        versions: [{ version_id: versionId, percentage: 100 }],
      },
    ]),
    message,
  );
  assert.equal(selected, versionId);

  const plainBindings = Object.entries(env.vars).map(([name, text]) => ({ name, type: "plain_text", text }));
  const secretBindings = [
    { name: "MEDIA_SIGNING_KEYS", type: "secret_text" },
    { name: "R2_READ_ACCESS_KEY_ID", type: "secret_text" },
    { name: "R2_READ_SECRET_ACCESS_KEY", type: "secret_text" },
  ];

  verifyVersion(
    JSON.stringify({
      id: versionId,
      annotations: { "workers/message": message },
      resources: {
        bindings: [...plainBindings, ...secretBindings],
        observability: { enabled: false, logs: { enabled: false }, traces: { enabled: false } },
      },
    }),
    { env, versionId, message, secrets: true },
  );

  // First deploy with --no-secrets passes when no secrets are bound yet.
  verifyVersion(
    JSON.stringify({
      id: versionId,
      annotations: { "workers/message": message },
      resources: { bindings: plainBindings },
    }),
    { env, versionId, message, secrets: false },
  );

  // Non-text bindings (e.g. R2 bucket binding) are refused.
  assert.throws(
    () => verifyVersion(
      JSON.stringify({
        id: versionId,
        annotations: { "workers/message": message },
        resources: { bindings: [...plainBindings, ...secretBindings, { name: "BLOBS", type: "r2_bucket" }] },
      }),
      { env, versionId, message, secrets: true },
    ),
    /unexpected non-text binding/,
  );

  // Enabled observability in readback is refused.
  assert.throws(
    () => verifyVersion(
      JSON.stringify({
        id: versionId,
        annotations: { "workers/message": message },
        resources: {
          bindings: [...plainBindings, ...secretBindings],
          observability: { enabled: true },
        },
      }),
      { env, versionId, message, secrets: true },
    ),
    /observability, logs, and traces disabled/,
  );
});

test("computeBucketDigest is canonical and renderDeployConfig enforces expectedBucketDigest", async () => {
  const baseText = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const digestA = computeBucketDigest("staging", {
    directBucket: "raft-direct-staging",
    legacyBucket: "raft-legacy-staging",
    privateThumbsBucket: "raft-direct-staging",
    forbiddenBuckets: ["raft-quarantine-staging", "raft-public-cdn-staging"],
  });
  const digestB = computeBucketDigest("staging", {
    directBucket: "raft-direct-staging",
    legacyBucket: "raft-legacy-staging",
    privateThumbsBucket: "raft-direct-staging",
    forbiddenBuckets: ["raft-public-cdn-staging", "raft-quarantine-staging", "raft-public-cdn-staging"],
  });
  assert.equal(digestA, digestB);
  assert.match(digestA, /^[0-9a-f]{64}$/);
  assert.notEqual(
    digestA,
    computeBucketDigest("production", {
      directBucket: "raft-direct-staging",
      legacyBucket: "raft-legacy-staging",
      privateThumbsBucket: "raft-direct-staging",
      forbiddenBuckets: ["raft-public-cdn-staging", "raft-quarantine-staging"],
    }),
  );

  // Matching expectedBucketDigest renders cleanly.
  renderDeployConfig(baseText, "staging", VALID_ENV, { expectedBucketDigest: digestA });

  // Any single-bucket drift fails closed.
  assert.throws(
    () => renderDeployConfig(
      baseText,
      "staging",
      { ...VALID_ENV, MEDIA_WORKER_R2_PRIVATE_THUMBS_BUCKET: "raft-other-staging" },
      { expectedBucketDigest: digestA },
    ),
    /bucket set digest mismatch for staging/,
  );

  // Invalid expected digest format fails closed.
  assert.throws(
    () => renderDeployConfig(baseText, "staging", VALID_ENV, { expectedBucketDigest: "not-a-sha256" }),
    /expected bucket digest must be a 64-char lowercase hex sha256/,
  );
});

test("checkCfBuildTargetAndBranch enforces target allowlist and branch guardrails", () => {
  assert.equal(checkCfBuildTargetAndBranch({ MEDIA_WORKER_TARGET: "staging" }), "staging");
  assert.equal(
    checkCfBuildTargetAndBranch({ MEDIA_WORKER_TARGET: "staging", WORKERS_CI_BRANCH: "staging" }),
    "staging",
  );
  assert.equal(
    checkCfBuildTargetAndBranch({ MEDIA_WORKER_TARGET: "production", WORKERS_CI_BRANCH: "release/v1.59" }),
    "production",
  );
  assert.throws(
    () => checkCfBuildTargetAndBranch({ MEDIA_WORKER_TARGET: "staging", WORKERS_CI_BRANCH: "feat/pr-preview" }),
    /refusing Cloudflare Build for staging from non-staging branch/,
  );
  assert.throws(
    () => checkCfBuildTargetAndBranch({ MEDIA_WORKER_TARGET: "production", WORKERS_CI_BRANCH: "feat/foo" }),
    /refusing Cloudflare Build for production from unsupported branch/,
  );
  assert.throws(
    () => checkCfBuildTargetAndBranch({ MEDIA_WORKER_TARGET: "dev" }),
    /MEDIA_WORKER_TARGET must be "staging" or "production"/,
  );
});

test("committed bucket-digests.v1.json parses cleanly with a valid staging sha256 digest", async () => {
  const manifest = parseBucketDigestsManifest(
    await readFile(new URL("../bucket-digests.v1.json", import.meta.url), "utf8"),
  );
  assert.equal(manifest.schema_version, 1);
  assert.match(manifest.config_commit, /^[0-9a-f]{40}$/);
  assert.match(manifest.targets.staging ?? "", /^[0-9a-f]{64}$/);
});
