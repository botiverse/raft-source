import assert from "node:assert/strict";
import { projectConversionState } from "@botiverse/raft-shared";
import type { ChannelConversionJobView } from "@botiverse/raft-shared";
import type { Channel } from "../src/store/channelStore";
import { isChannelConversionBlocked } from "../src/store/channelConversionState";
import type { ConversionObservationToken, PendingConversionCommand } from "../src/store/conversionObservationStore";

function channelWith(overrides: Partial<Channel> = {}): Channel {
  return {
    id: "channel-1",
    serverId: "server-1",
    name: "general",
    description: "",
    type: "channel",
    createdAt: "2026-11-20T00:00:00Z",
    ...overrides,
  };
}

function job(overrides: Partial<ChannelConversionJobView> = {}): ChannelConversionJobView {
  return {
    id: "job-1",
    status: "running",
    phase: "online_move",
    canCancel: true,
    blocksSending: false,
    progress: {},
    error: null,
    ...overrides,
  };
}

function pending(overrides: Partial<PendingConversionCommand> = {}): PendingConversionCommand {
  return {
    token: "cmd-token" as ConversionObservationToken,
    kind: "cancel",
    jobId: "job-1",
    baseline: { id: "job-1", status: "running" },
    startedAt: 1000,
    previousCommandId: null,
    ...overrides,
  };
}

test("explicit blocksSending=false unblocks online-move and post-switch cleanup phases", () => {
  for (const phase of ["online_move", "online_moved", "online_cancel", "online_switched", "residual_cleanup"]) {
    const ch = channelWith({ conversionJob: job({ phase, blocksSending: false }) });
    assert.equal(isChannelConversionBlocked(ch, null), false, `${phase} should not block`);
  }
  const failedCleanup = channelWith({
    type: "joint",
    conversionJob: job({ status: "failed", phase: "residual_cleanup", canCancel: false, blocksSending: false }),
  });
  assert.equal(isChannelConversionBlocked(failedCleanup, null), false);
});

test("explicit blocksSending=true and omitted blocksSending keep fenced phases blocked", () => {
  for (const phase of ["prepare", "move_parent_messages", "residual_cleanup"]) {
    assert.equal(
      isChannelConversionBlocked(channelWith({ conversionJob: job({ phase, blocksSending: true }) }), null),
      true,
      `${phase} with blocksSending=true must block`,
    );
    assert.equal(
      isChannelConversionBlocked(channelWith({ conversionJob: job({ phase, blocksSending: undefined }) }), null),
      true,
      `${phase} without blocksSending (old server) must block`,
    );
  }
  const restored = channelWith({
    conversionJob: job({ status: "failed", phase: "move_parent_messages", blocksSending: undefined, progress: { rollbackState: "restored" } }),
  });
  assert.equal(isChannelConversionBlocked(restored, null), false);
});

test("local pending cancel/retry stays unblocked for an active non-blocking job, while fenced/start/restored still block", () => {
  const onlineMoving = channelWith({ conversionJob: job({ phase: "online_move", blocksSending: false }) });
  assert.equal(isChannelConversionBlocked(onlineMoving, pending({ kind: "cancel", jobId: "job-1" })), false);

  const failedOnlineCleanup = channelWith({
    type: "joint",
    conversionJob: job({ status: "failed", phase: "residual_cleanup", canCancel: false, blocksSending: false }),
  });
  assert.equal(isChannelConversionBlocked(failedOnlineCleanup, pending({ kind: "retry", jobId: "job-1" })), false);

  // Server also reflecting a pending cancel command on the same non-blocking job stays unblocked.
  const serverPendingCancel = channelWith({
    conversionState: projectConversionState(
      { id: "cmd-token", kind: "cancel", status: "pending", jobId: "job-1" },
      job({ phase: "online_move", blocksSending: false }),
    ),
  });
  assert.equal(isChannelConversionBlocked(serverPendingCancel, pending({ kind: "cancel", jobId: "job-1" })), false);

  // Compensated fenced failure (rollbackState=restored) blocks while a Retry command is unconfirmed.
  const restoredFailed = channelWith({
    conversionJob: job({
      status: "failed",
      phase: "move_parent_messages",
      blocksSending: false,
      progress: { rollbackState: "restored" },
    }),
  });
  assert.equal(
    isChannelConversionBlocked(restoredFailed, pending({ kind: "retry", jobId: "job-1", baseline: { id: "job-1", status: "failed" } })),
    true,
  );

  // Unconfirmed Start blocks until a newer non-blocking job appears.
  assert.equal(isChannelConversionBlocked(channelWith(), pending({ kind: "start", jobId: null, baseline: null })), true);
  assert.equal(
    isChannelConversionBlocked(
      channelWith({ conversionJob: job({ id: "job-2", phase: "online_move", blocksSending: false }) }),
      pending({ kind: "start", jobId: null, baseline: { id: "job-1", status: "done" } }),
    ),
    false,
  );

  // Fenced job with local pending cancel remains blocked.
  const fenced = channelWith({ conversionJob: job({ phase: "prepare", blocksSending: true }) });
  assert.equal(isChannelConversionBlocked(fenced, pending({ kind: "cancel", jobId: "job-1" })), true);
});
