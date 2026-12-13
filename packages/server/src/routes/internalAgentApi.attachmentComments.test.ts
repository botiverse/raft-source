import { fixturePasswordHash } from "../test/integration/credentials";
import { insertAttachmentsWithObjects } from "../test/attachmentObjectFixture";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { formatAgentAttachmentComments, type AgentAttachmentCommentRow } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { attachmentCommentRefs, messages, messageMutationStates, messageReactions, users } from "../db/schema";
import { openTestApp } from "../test/integration/app";
import { createServer } from "../services/serverService";
import { createAgent } from "../services/agentService";
import { createChannel, getOrCreateThread, addAgent, addHuman } from "../services/channelService";
import { createMessage } from "../services/messageService";
import { mintAgentCredential } from "../services/agentCredentialService";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

/**
 * Agent transport for attachment comments (attachment-comments MVP, PR3 /
 * task #5; READ-ONLY since spec v3.5 / task #17): agents list scoped
 * comments but cannot create them — the descope is gated in
 * attachmentCommentService (senderType === "agent"), so it dominates every
 * transport and every downstream state rule.
 */

function agentHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

async function seedFixture() {
  const db = getDb();
  const suffix = randomUUID();
  const [owner] = await db.insert(users).values({
    email: `agent-ac-${suffix}@slock.test`,
    name: `agent-ac-${suffix}`,
    displayName: "AC Owner",
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();

  // Slug "botiverse": used as a fixture slug for attachment comment tests.
  const server = await createServer("Agent AC Test", "botiverse", owner.id);
  const agent = await createAgent(server.id, "AcCommentBot", { runtime: "claude", model: "sonnet" });
  const channel = await createChannel(server.id, "agent-ac-room");
  await addHuman(channel.id, owner.id);
  await addAgent(channel.id, agent.id);

  const parentMessage = await createMessage(channel.id, "user", owner.id, "daily artifact", "chat");

  const mkAttachment = async (filename: string, messageId: string | null) => {
    const [row] = await insertAttachmentsWithObjects(db, {
      messageId,
      channelId: channel.id,
      uploaderId: owner.id,
      uploaderType: "user",
      filename,
      mimeType: "text/html",
      sizeBytes: 10,
      storageKey: `${server.id}/${filename}`,
    });
    return row;
  };

  const linked = await mkAttachment("report.html", parentMessage.id);
  const unlinked = await mkAttachment("draft.html", null);

  const fullKey = await mintAgentCredential({
    agentId: agent.id,
    scopes: ["send", "read"],
    name: "ac-full",
    issuedVia: "computer",
    createdByUserId: null,
  });

  // Send-only credential (no "read") for the list-capability gate.
  const sendOnlyAgent = await createAgent(server.id, "AcSendOnlyBot", { runtime: "claude", model: "sonnet" });
  await addAgent(channel.id, sendOnlyAgent.id);
  const sendOnlyKey = await mintAgentCredential({
    agentId: sendOnlyAgent.id,
    scopes: ["send"],
    name: "ac-send-only",
    issuedVia: "computer",
    createdByUserId: null,
  });

  return {
    db,
    owner,
    ownerEmail: `agent-ac-${suffix}@slock.test`,
    server,
    agent,
    channel,
    parentMessage,
    linked,
    unlinked,
    fullKey: fullKey.apiKey,
    sendOnlyKey: sendOnlyKey.apiKey,
  };
}

async function loginUser(baseUrl: string, email: string) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "password123" }),
  });
  assert.equal(res.status, 200, `login for ${email} expected 200`);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

test("agent-api attachment comments: agent create is descoped (403, nothing written); scoped reads stay first-class", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const fx = await seedFixture();

    // Agent create → 403 with the stable descope code, regardless of payload.
    const createRes = await fetch(`${baseUrl}/internal/agent-api/attachments/${fx.linked.id}/comments`, {
      method: "POST",
      headers: agentHeaders(fx.fullKey),
      body: JSON.stringify({ content: "排序还有问题 > 发言明细表" }),
    });
    assert.equal(createRes.status, 403, await createRes.clone().text());
    assert.equal(((await createRes.json()) as { code: string }).code, "agent_comment_create_disabled");

    // The rejection wrote nothing: no refs for this attachment yet.
    const refs = await fx.db
      .select()
      .from(attachmentCommentRefs)
      .where(eq(attachmentCommentRefs.attachmentId, fx.linked.id));
    assert.equal(refs.length, 0, "descoped create must not write a ref");

    // A HUMAN comments through the user route (the only create path now),
    // with a structural anchor.
    const token = await loginUser(baseUrl, fx.ownerEmail);
    const humanRes = await fetch(`${baseUrl}/api/attachments/${fx.linked.id}/comments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Server-Id": fx.server.id,
      },
      body: JSON.stringify({
        content: "L3 的口径修一下",
        anchor: { type: "lines", data: { start: 3, end: 3, quote: "口径" } },
      }),
    });
    assert.equal(humanRes.status, 200, await humanRes.clone().text());
    const created = (await humanRes.json()) as { message: { id: string } };

    // Agent list: comment readable, anchor included, and the viewer block
    // names the descope so clients render no false write affordances.
    const listRes = await fetch(`${baseUrl}/internal/agent-api/attachments/${fx.linked.id}/comments`, {
      headers: agentHeaders(fx.fullKey),
    });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as {
      comments: Array<{
        id: string; senderType: string; anchor: { type: string } | null;
        resolved: boolean; resolvedBy: { reactorId: string; reactorType: string } | null; resolvedAt: string | null;
      }>;
      viewer: { canComment: boolean; reason: string; canResolve: boolean; resolveAction?: { type: string; emoji: string } };
    };
    assert.equal(list.comments.length, 1);
    assert.equal(list.comments[0].id, created.message.id);
    assert.equal(list.comments[0].senderType, "user");
    assert.equal(list.comments[0].anchor?.type, "lines");
    assert.equal(list.comments[0].resolved, false, "comment without ✅ defaults to unresolved");
    assert.equal(list.comments[0].resolvedBy, null);
    assert.equal(list.comments[0].resolvedAt, null);
    assert.equal(list.viewer.canComment, false);
    assert.equal(list.viewer.reason, "agent_descoped");
    assert.equal(list.viewer.canResolve, false, "agent is NOT the parent-message author → canResolve false");
    assert.equal("resolveAction" in list.viewer, false, "no resolveAction when canResolve is false");
  } finally {
    await close();
  }
});

test("human and agent comment lists omit storage fields and project edited and deleted quotes", async ({ app }) => {
  const fx = await seedFixture();
  const thread = await getOrCreateThread(fx.parentMessage.id, fx.owner.id, "user");
  const source = await createMessage(thread.id, "user", fx.owner.id, "original comment");
  const comment = await createMessage(thread.id, "user", fx.owner.id,
    `> ${source.content}\n> msg=${source.id}\n\nPlease review`);
  await fx.db.insert(attachmentCommentRefs).values({ attachmentId: fx.linked.id, commentMessageId: comment.id });
  const token = await loginUser(app.baseUrl, fx.ownerEmail);
  const readers = [
    { path: "/api", headers: { Authorization: `Bearer ${token}`, "X-Server-Id": fx.server.id } },
    { path: "/internal/agent-api", headers: agentHeaders(fx.fullKey) },
  ];
  const checkLists = async (excerpt: string) => {
    for (const { path, headers } of readers) {
      const response = await fetch(`${app.baseUrl}${path}/attachments/${fx.linked.id}/comments`, { headers });
      assert.equal(response.status, 200, path);
      const body = await response.json() as { comments: Array<{ id: string; content: string }> };
      assert.equal(body.comments.length, 1, path);
      const [row] = body.comments;
      assert.equal(row.id, comment.id);
      assert.equal(row.content, comment.content.replace(source.content, excerpt), path);
      for (const field of ["searchText", "searchVector", "sentByWorkerLaunchId"]) {
        assert.equal(field in row, false, `${path} returned ${field}`);
      }
      if (excerpt !== source.content) assert.equal(JSON.stringify(body).includes(source.content), false, path);
    }
  };
  await checkLists(source.content);
  await fx.db.update(messages).set({ content: "Updated artifact" }).where(eq(messages.id, source.id));
  await fx.db.insert(messageMutationStates).values({ messageId: source.id, bodyRevision: 2n, editedAt: new Date() });
  await checkLists("(quoted text was edited)");
  await fx.db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, source.id));
  await checkLists("(quoted message deleted)");
});

test("agent-api attachment comments: descope dominates state rules; read capability still gates the list", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const fx = await seedFixture();

    // The descope fires before unlinked/empty/length state checks — agents
    // get ONE stable answer, not a state-dependent mix.
    for (const [label, attachmentId, body] of [
      ["unlinked attachment", fx.unlinked.id, { content: "too early" }],
      ["empty content", fx.linked.id, { content: "  " }],
      ["oversized content", fx.linked.id, { content: "x".repeat(32_001) }],
    ] as const) {
      const res = await fetch(`${baseUrl}/internal/agent-api/attachments/${attachmentId}/comments`, {
        method: "POST",
        headers: agentHeaders(fx.fullKey),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 403, `${label}: descope gate should answer first`);
      assert.equal(((await res.json()) as { code: string }).code, "agent_comment_create_disabled", label);
    }

    // Missing "read" capability → cannot list (auth layer, unchanged).
    const noRead = await fetch(`${baseUrl}/internal/agent-api/attachments/${fx.linked.id}/comments`, {
      headers: agentHeaders(fx.sendOnlyKey),
    });
    assert.equal(noRead.status, 403);
    assert.equal(((await noRead.json()) as { code: string }).code, "capability_not_authorized");

    const malformedList = await fetch(`${baseUrl}/internal/agent-api/attachments/e66f3b51/comments`, {
      headers: agentHeaders(fx.fullKey),
    });
    assert.equal(malformedList.status, 404);
    assert.equal(((await malformedList.json()) as { error?: string }).error, "Attachment not found");

    const malformedCreate = await fetch(`${baseUrl}/internal/agent-api/attachments/e66f3b51/comments`, {
      method: "POST",
      headers: agentHeaders(fx.fullKey),
      body: JSON.stringify({ content: "should not hit attachment lookup" }),
    });
    assert.equal(malformedCreate.status, 404);
    assert.equal(((await malformedCreate.json()) as { error?: string }).error, "Attachment not found");
  } finally {
    await close();
  }
});

test("agent-api attachment comments: ✅ from valid resolver marks comment resolved", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const fx = await seedFixture();
    const db = fx.db;
    const token = await loginUser(baseUrl, fx.ownerEmail);

    // Human creates a comment on the linked attachment.
    const commentRes = await fetch(`${baseUrl}/api/attachments/${fx.linked.id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": fx.server.id },
      body: JSON.stringify({ content: "第三行有问题" }),
    });
    assert.equal(commentRes.status, 200);
    const commentMsg = ((await commentRes.json()) as { message: { id: string } }).message;

    // Before ✅: comment is unresolved.
    const listBefore = await fetch(`${baseUrl}/internal/agent-api/attachments/${fx.linked.id}/comments`, {
      headers: agentHeaders(fx.fullKey),
    });
    const before = (await listBefore.json()) as { comments: Array<{ resolved: boolean; resolvedBy: unknown; resolvedAt: unknown }> };
    assert.equal(before.comments[0].resolved, false);

    // Parent-message author (owner) reacts ✅ — satisfies §5 rule.
    await db.insert(messageReactions).values({
      messageId: commentMsg.id,
      reactorType: "user",
      reactorId: fx.owner.id,
      emoji: "✅",
    });

    const listAfter = await fetch(`${baseUrl}/internal/agent-api/attachments/${fx.linked.id}/comments`, {
      headers: agentHeaders(fx.fullKey),
    });
    const after = (await listAfter.json()) as {
      comments: Array<{ resolved: boolean; resolvedBy: { reactorId: string; reactorType: string } | null; resolvedAt: string | null }>;
    };
    assert.equal(after.comments[0].resolved, true, "✅ from parent-message author resolves the comment");
    assert.deepEqual(after.comments[0].resolvedBy, { reactorId: fx.owner.id, reactorType: "user" });
    assert.ok(after.comments[0].resolvedAt, "resolvedAt is set");
  } finally {
    await close();
  }
});

test("agent-api attachment comments: viewer.canResolve + resolveAction present only when agent is parent-message author", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const fx = await seedFixture();
    const db = fx.db;

    // Create a message where the AGENT is the sender (simulates agent-authored artifact).
    const agentMessage = await createMessage(fx.channel.id, "agent", fx.agent.id, "agent artifact", "chat");

    // Attach a file to the agent's message.
    const [agentAttachment] = await insertAttachmentsWithObjects(db, {
      messageId: agentMessage.id,
      channelId: fx.channel.id,
      uploaderId: fx.agent.id,
      uploaderType: "agent",
      filename: "agent-report.html",
      mimeType: "text/html",
      sizeBytes: 10,
      storageKey: `${fx.server.id}/agent-report.html`,
    });

    // Human comments on the agent's attachment.
    const token = await loginUser(baseUrl, fx.ownerEmail);
    const commentRes = await fetch(`${baseUrl}/api/attachments/${agentAttachment.id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": fx.server.id },
      body: JSON.stringify({ content: "请检查一下" }),
    });
    assert.equal(commentRes.status, 200);

    // Agent lists comments — it IS the parent-message author, so canResolve should be true.
    const listRes = await fetch(`${baseUrl}/internal/agent-api/attachments/${agentAttachment.id}/comments`, {
      headers: agentHeaders(fx.fullKey),
    });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as {
      viewer: { canComment: boolean; canResolve: boolean; resolveAction?: { type: string; emoji: string } };
    };
    assert.equal(list.viewer.canResolve, true, "agent is parent-message author → canResolve");
    assert.deepEqual(list.viewer.resolveAction, { type: "reaction", emoji: "✅" }, "resolveAction tells agent how to resolve");
  } finally {
    await close();
  }
});

test("agent-api attachment comments: an author who is not a live account is marked senderNoCurrentHandle; a live one and a person's own list carry no key", async () => {
  const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    const fx = await seedFixture();
    const token = await loginUser(baseUrl, fx.ownerEmail);
    const humanHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": fx.server.id };
    const commentRes = await fetch(`${baseUrl}/api/attachments/${fx.linked.id}/comments`, { method: "POST", headers: humanHeaders, body: JSON.stringify({ content: "fix the totals" }) });
    assert.equal(commentRes.status, 200, await commentRes.clone().text());
    const list = async () => {
      const res = await fetch(`${baseUrl}/internal/agent-api/attachments/${fx.linked.id}/comments`, { headers: agentHeaders(fx.fullKey) });
      assert.equal(res.status, 200, await res.clone().text());
      const body = await res.json() as { comments: AgentAttachmentCommentRow[]; threadChannelId?: string | null };
      return { comment: body.comments[0]! as AgentAttachmentCommentRow & Record<string, unknown>, text: formatAgentAttachmentComments(fx.linked.id, body.comments, null) };
    };

    const live = await list();
    assert.equal("senderNoCurrentHandle" in live.comment, false, "a live author: the key is absent");
    assert.ok(live.text.includes(`] @${live.comment.senderName}: fix the totals`), live.text);

    // A person's own list, read before the account goes (a retired account cannot sign in): never the key.
    const web = await fetch(`${baseUrl}/api/attachments/${fx.linked.id}/comments`, { headers: humanHeaders });
    assert.equal(web.status, 200, await web.clone().text());
    assert.equal((await web.text()).includes("NoCurrentHandle"), false);

    await fx.db.update(users).set({ retiredAt: new Date(), retiredReason: "staging_self_account" }).where(eq(users.id, fx.owner.id));
    const gone = await list();
    assert.equal(gone.comment.senderNoCurrentHandle, true);
    assert.equal(gone.comment.senderName, live.comment.senderName, "the name is sent as before");
    assert.ok(gone.text.includes("] former member: fix the totals"), gone.text);
    assert.equal(gone.text.includes(`@${gone.comment.senderName}`), false, gone.text);

    await fx.db.update(users).set({ retiredAt: null, retiredReason: null }).where(eq(users.id, fx.owner.id));
    assert.equal("senderNoCurrentHandle" in (await list()).comment, false, "live again: no key");
  } finally {
    await close();
  }
});
