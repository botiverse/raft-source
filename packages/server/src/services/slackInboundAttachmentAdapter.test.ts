import assert from "node:assert/strict";

import {
  type ExternalAttachmentAuthority,
  INBOUND_ATTACHMENT_MIN_ATTEMPTS,
  INBOUND_ATTACHMENT_RETRY_WINDOW_MS,
} from "./externalAttachmentProviderAdapter";
import {
  createSlackInboundAttachmentAdapter,
  SlackInboundAttachmentError,
  type SlackInboundAttachmentTransport,
} from "./slackInboundAttachmentAdapter";

const AUTHORITY: ExternalAttachmentAuthority = {
  provider: "slack",
  appRegistrationId: "registration-1",
  installId: "install-1",
  workspaceId: "workspace-1",
  providerAuthorityId: "workspace-1",
  providerConversationId: "conversation-1",
  connectionEpoch: 2,
  bindingId: "binding-1",
  bindingEpoch: 3,
};

function transport(overrides: Partial<SlackInboundAttachmentTransport> = {}): SlackInboundAttachmentTransport {
  return {
    async inspect({ providerFileId }) {
      return {
        id: providerFileId,
        user: "U_OWNER",
        name: "design.pdf",
        mimetype: "application/pdf",
        size: 6,
        timestamp: 1_788_541_200,
        urlPrivateDownload: "https://files.slack.com/files-pri/T1-F1/design.pdf",
      };
    },
    async *download() {
      yield Buffer.from("abc");
      yield Buffer.from("def");
    },
    ...overrides,
  };
}

test("Slack file inspection exposes only bounded metadata and an adapter-private download handle", async () => {
  const adapter = createSlackInboundAttachmentAdapter(transport());
  const controller = new AbortController();
  const inspected = await adapter.inspectInboundAsset({
    authority: AUTHORITY,
    providerFileId: "F1",
    signal: controller.signal,
  });
  assert.deepEqual(inspected.metadata, {
    providerFileId: "F1",
    sourceExternalActorId: "U_OWNER",
    filename: "design.pdf",
    declaredSizeBytes: 6,
    mimeType: "application/pdf",
    providerCreatedAt: new Date(1_788_541_200_000),
  });
  const chunks: Uint8Array[] = [];
  for await (const chunk of adapter.downloadInboundAsset({
    authority: AUTHORITY,
    handle: inspected.downloadHandle,
    maximumBytes: 100,
    signal: controller.signal,
  })) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString("utf8"), "abcdef");
  assert.doesNotMatch(JSON.stringify(inspected.metadata), /files\.slack\.com|files-pri/);
});

test("Slack file identity and private-host mismatches fail deterministically before download", async () => {
  const wrongIdentity = createSlackInboundAttachmentAdapter(transport({
    async inspect() {
      return {
        id: "F_OTHER",
        user: "U_OWNER",
        name: "design.pdf",
        mimetype: "application/pdf",
        size: 6,
        timestamp: null,
        urlPrivateDownload: "https://files.slack.com/files-pri/T1-F1/design.pdf",
      };
    },
  }));
  await assert.rejects(wrongIdentity.inspectInboundAsset({
    authority: AUTHORITY,
    providerFileId: "F1",
    signal: new AbortController().signal,
  }), (error: unknown) => wrongIdentity.classifyFailure(error).reason === "provider_file_identity_mismatch");

  const wrongHost = createSlackInboundAttachmentAdapter(transport({
    async inspect({ providerFileId }) {
      return {
        id: providerFileId,
        user: "U_OWNER",
        name: "design.pdf",
        mimetype: "application/pdf",
        size: 6,
        timestamp: null,
        urlPrivateDownload: "https://attacker.example.test/files-pri/T1-F1/design.pdf",
      };
    },
  }));
  await assert.rejects(wrongHost.inspectInboundAsset({
    authority: AUTHORITY,
    providerFileId: "F1",
    signal: new AbortController().signal,
  }), (error: unknown) => wrongHost.classifyFailure(error).reason === "provider_file_download_locator_invalid");
});

test("Slack file stream enforces declared and plan byte ceilings", async () => {
  const adapter = createSlackInboundAttachmentAdapter(transport());
  const inspected = await adapter.inspectInboundAsset({
    authority: AUTHORITY,
    providerFileId: "F1",
    signal: new AbortController().signal,
  });
  await assert.rejects(async () => {
    for await (const _chunk of adapter.downloadInboundAsset({
      authority: AUTHORITY,
      handle: inspected.downloadHandle,
      maximumBytes: 5,
      signal: new AbortController().signal,
    })) {
      // consume
    }
  }, (error: unknown) => adapter.classifyFailure(error).reason === "provider_file_size_exceeds_plan");

  const oversized = createSlackInboundAttachmentAdapter(transport({
    async *download() {
      yield Buffer.from("abcdefg");
    },
  }));
  const oversizedHandle = await oversized.inspectInboundAsset({
    authority: AUTHORITY,
    providerFileId: "F1",
    signal: new AbortController().signal,
  });
  await assert.rejects(async () => {
    for await (const _chunk of oversized.downloadInboundAsset({
      authority: AUTHORITY,
      handle: oversizedHandle.downloadHandle,
      maximumBytes: 100,
      signal: new AbortController().signal,
    })) {
      // consume
    }
  }, (error: unknown) => oversized.classifyFailure(error).reason === "provider_file_stream_exceeded_bound");
});

test("a Slack file that keeps failing retryably ends after its tries and the retry window, so its message lands", () => {
  // #botiverse-raft-IM-bridge:#92: a file Slack keeps answering with an unlisted error, a 5xx or a timeout used to be
  // retried forever, holding every later message of its conversation behind it.
  const adapter = createSlackInboundAttachmentAdapter(transport());
  const created = new Date("2026-12-13T00:00:00.000Z");
  const at = (ms: number, attempts = INBOUND_ATTACHMENT_MIN_ATTEMPTS) =>
    ({ jobCreatedAt: created, firstAttemptAt: created, attempts, now: new Date(created.getTime() + ms) });
  const unavailable = new SlackInboundAttachmentError({ class: "transient", reason: "provider_file_metadata_unavailable",
    retryAfterMs: null, scope: "asset_global" });
  const notFound = new SlackInboundAttachmentError({ class: "deterministic", reason: "provider_file_not_found",
    retryAfterMs: null, scope: "asset_global" });
  const exhausted = { class: "deterministic", reason: "provider_attachment_retry_exhausted", retryAfterMs: null, scope: "occurrence_local" };
  // Within the window it is retried, with or without its context.
  assert.deepEqual(adapter.classifyFailure(unavailable, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS - 1)), unavailable.failure);
  assert.deepEqual(adapter.classifyFailure(unavailable), unavailable.failure);
  // Past the window, but a file always gets its tries.
  assert.deepEqual(adapter.classifyFailure(unavailable, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS, INBOUND_ATTACHMENT_MIN_ATTEMPTS - 1)),
    unavailable.failure);
  assert.deepEqual(adapter.classifyFailure(unavailable, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), exhausted);
  assert.deepEqual(adapter.classifyFailure(new Error("socket hang up"), at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), exhausted);
  // A final refusal keeps its own reason.
  assert.deepEqual(adapter.classifyFailure(notFound, at(INBOUND_ATTACHMENT_RETRY_WINDOW_MS)), notFound.failure);
});
