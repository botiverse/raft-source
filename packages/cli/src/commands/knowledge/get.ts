// `raft manual get <topic>` — GET /internal/agent-api/knowledge?topic=...
// `slock knowledge get <topic>` remains a compatibility alias.
//
// Interim thin command (per @cindyz unblock #engineering:14d34608 msg=0a4c283c
// "slock cli 重构不 block 功能开发" + task #445). Migrates into the new
// command framework when the CLI architecture RFC v0.4 stack (task #242,
// HaoHao) lands.
//
// Server endpoint:
//   - `/internal/agent-api/knowledge?topic=<path>&intent=<text>&reason=<text>&turn_id=<id>&trace_id=<id>`
//     for managed-runner / self-hosted-runner.
//   - Requires `knowledge:read` scope on the credential; `DEFAULT_ACTIVE_CAPABILITIES`
//     in cliTransport.ts already includes `knowledge`.
//   - Success response: `{ ok: true, docId, topicOrPath, docVersion, docState, contentType, content }`.
//   - 404: the refusal envelope `{ error, code: "knowledge_not_found", errorCode,
//     suggestedNextAction }`, the step carrying candidates, suggested ids and commands
//     (docs/contracts/agent-api-refusals.md); this command reads only code,
//     error and suggestedNextAction.
//
// Byte-preserving output: per the agent payload sanitation contract agreed
// in #engineering:30f5f012 (msg=22d1eea3 + msg=f8aaf7a6), the server is the
// only place that may strip source-only editorial comment blocks. This command
// writes the server-served content to stdout unchanged. The CLI must not
// parse, render, or strip component-shaped tokens or source comments.

import type { Command } from "commander";

import { defineCommand, registerCliCommand } from "../../core/command";
import type { CommandRuntimeOptions } from "../../core/context";
import { CliError, type CliErrorCode } from "../../core/errors";
import { writeText, adoptCliReplyText } from "../../core/renderer";
import { createAgentApiSurfaceClient } from "../../agentApiPath";
import { formatAgentKnowledgeStdout } from "@botiverse/raft-shared/src/agentCliSurface";
import { withOfflineRecovery } from "./offlineRecovery";
import { formatManualIndexCommand, requireKnowledgeContexts } from "./context";

export interface KnowledgeGetOptions {
  intent?: string;
  reason?: string;
  turnId?: string;
  traceId?: string;
}

export function formatKnowledgeStdout(content: string): string {
  return formatAgentKnowledgeStdout(content);
}

function toKnowledgeErrorCode(errorCode: string | null | undefined): CliErrorCode {
  switch (errorCode) {
    case "INVALID_JSON_RESPONSE":
    case "SCOPE_DENIED":
    case "knowledge_agent_missing":
    case "knowledge_intent_invalid":
    case "knowledge_not_found":
    case "knowledge_reason_invalid":
    case "knowledge_source_invalid":
    case "knowledge_topic_invalid":
    case "knowledge_trace_id_invalid":
    case "knowledge_turn_id_invalid":
    case "unsupported_capability":
      return errorCode;
    default:
      // A 5xx never gets here: withOfflineRecovery answers it with the recovery page.
      return "KNOWLEDGE_GET_FAILED";
  }
}

export const knowledgeGetCommand = defineCommand(
  {
    name: "get",
    description: "Fetch a Raft Manual for Agents topic from the current server",
    arguments: ["<topic>"],
    options: [
      {
        flags: "--intent <text>", mayHoldLines: true,
        description: "Required: what the user ultimately wants to accomplish with Raft (12-500 chars)",
      },
      {
        flags: "--reason <text>", mayHoldLines: true,
        description: "Required: why Manual is needed at this point (12-500 chars)",
      },
      {
        flags: "--turn-id <id>",
        description: "Diagnostic: override the turn id recorded on the knowledge event",
        hidden: true,
      },
      {
        flags: "--trace-id <id>",
        description: "Diagnostic: override the trace id recorded on the knowledge event",
        hidden: true,
      },
    ],
    helpAfter:
      "\nTopics:\n"
      + "  Use this to list available manual topics:\n"
      + "  raft manual get index --intent \"Learn available Raft workflows\" --reason \"Need the topic catalog before answering\"\n",
  },
  async (ctx, topic: string, opts: KnowledgeGetOptions) => {
    const { intent, reason } = requireKnowledgeContexts(opts.intent, opts.reason);
    const agentContext = ctx.loadAgentContext();
    const client = ctx.createApiClient(agentContext);
    const res = await withOfflineRecovery(ctx, `the Manual topic "${topic}"`, () => createAgentApiSurfaceClient(client).knowledge.get({
      topic,
      intent,
      reason,
      turn_id: opts.turnId,
      trace_id: opts.traceId,
    }));
    if (!res.ok) {
      throw new CliError({
        code: toKnowledgeErrorCode(res.errorCode),
        message: res.error ?? `HTTP ${res.status}`,
        // refusal-ok: the Server's step first; the code picks a step only for an older Server that sent none.
        suggestedNextAction: res.suggestedNextAction ??
          (res.errorCode === "knowledge_not_found"
            ? `No topic matched. Retry with a close topic id, keeping your --intent/--reason. To browse all topics, run:\n${formatManualIndexCommand()}`
            : undefined),
      });
    }
    const data = res.data;
    if (!data || data.ok !== true) {
      throw new CliError({
        code: "KNOWLEDGE_GET_FAILED",
        message: "Server returned an unexpected response shape",
      });
    }
    writeText(ctx.io, adoptCliReplyText(formatKnowledgeStdout(data.content)));
  },
);

export function registerKnowledgeGetCommand(parent: Command, runtimeOptions?: CommandRuntimeOptions): void {
  registerCliCommand(parent, knowledgeGetCommand, runtimeOptions);
}
