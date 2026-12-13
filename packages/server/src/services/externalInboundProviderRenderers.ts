/**
 * How an IM provider's message body becomes a Raft body (Feishu bridge step
 * 0-A, design "飞书 bridge MVP" 4.1 and 7.2). A provider renderer only renders:
 * the body, the members the author picked in the IM (with where their labels
 * were written), the text scanned for typed `@name`, and the member ids a bot
 * mention is read from. Confirming those against Raft (who is addressable or
 * notifiable), storing, leases, ordering and thread placement stay in the
 * shared inbound worker (externalInboundWorkerService.ts).
 *
 * Static on purpose, like the outbound contract table: a queued event is
 * rendered by its own provider's row whatever runtime runs the worker. A
 * provider without a row keeps the worker's earlier treatment of a non-Slack
 * body (one Slack user-group pass, see the worker's renderInboundBody), with
 * no picked members, no typed `@name` and no bot wake.
 */
import type { DatabaseExecutor } from "../db/index";
import type { externalInboundEvents } from "../db/schema";
import type { ImMemberInboundLabeler } from "./imMemberMentionService";
import { FEISHU_INBOUND_RENDERER } from "./feishuInboundRenderer";
import { SLACK_INBOUND_RENDERER } from "./slackInboundRenderer";

/**
 * Where the bridge wrote the label of a member picked in the IM into a body:
 * JS string indices (UTF-16 code units) into that body, end exclusive.
 * `label` is the exact text written there.
 */
export type ExternalInboundMemberSpan = {
  providerUserId: string;
  label: string;
  start: number;
  end: number;
};

export interface ExternalInboundRendered {
  content: string;
  spans: ExternalInboundMemberSpan[];
  mentionScanText: string | null;
  /**
   * Whether `content`, as written, holds a native @ of the app's bot: set by
   * a renderer that writes that @ itself (Feishu), in the same pass that
   * wrote `content`, so the bot-@ wake rule reads the body Raft stores and
   * never a second render of it (peng #17974). Absent: not known here.
   */
  botMentioned?: boolean;
  /**
   * The text right after each native @ of the app's bot in `content`, from the same render (Feishu): an Agent of
   * the channel named there is the only one that @ wakes (botMentionAgentNaming.ts, #botiverse-raft-IM-bridge:#81).
   * Absent: a bot @ wakes every channel Agent (Slack).
   */
  textsAfterBotMention?: string[];
  /**
   * Where each of `textsAfterBotMention` starts in `mentionScanText` (same order): a typed `@name` written only in
   * the name the bot @ took there is not read again by the scan, so one place is read once (peng #18186).
   */
  botMentionScanStarts?: number[];
}

export interface ExternalInboundRenderContext {
  executor: DatabaseExecutor;
  event: Pick<typeof externalInboundEvents.$inferSelect, "provider" | "appRegistrationId" | "installId" | "workspaceId">;
  /** Profiles the worker fetched for members picked in the body. */
  memberProfiles: readonly { providerUserId: string; displayName: string; handle: string | null }[];
  /** Labels for provider principals the worker resolved to Raft members (Slack user groups), by provider id. */
  principalLabels: ReadonlyMap<string, string>;
  /**
   * Writes a picked member as `@名字` / `@名字（Slack|飞书）` (#82 PR2); where
   * it is absent (a caller that passes none), a picked member keeps its
   * `+slack:` / `+feishu:` label.
   */
  imMemberLabels?: ImMemberInboundLabeler | null;
}

export interface ExternalInboundProviderRenderer {
  provider: string;
  /**
   * The Raft body, where each picked member's label was written in it, and
   * the text the worker scans for typed `@name`, made in the same pass so the
   * scan knows which text came from a pick (null: scan nothing). A label the
   * renderer wrote for a pick is never scan text: a picked bot named Helper
   * and a typed `@Helper` may read the same in the body, but only the typed
   * one may notify.
   */
  render(content: string, context: ExternalInboundRenderContext): Promise<ExternalInboundRendered>;
  /** The handle a picked member's mention fact is resolved with (the member is selected by projection id). */
  memberResolverHandle(actor: { externalActorId: string; handles: string[] }): string;
  /**
   * Whether the author's message natively mentions the app's bot
   * (`botUserId`) in a way that wakes the bound channel's agents. Read from
   * the author's text (`content`), never from a rendered label, or from
   * `rendered.botMentioned`, the render that wrote the stored body (a
   * provider whose body can lose the @ to a byte cap; peng #17974); false
   * for a provider whose bot mention wakes nobody.
   */
  nativeBotMentionWakesAgents(content: string, botUserId: string | null, rendered: ExternalInboundRendered): boolean;
  /**
   * The line put first in a reply committed as a top-level message because
   * its thread root never arrived (design 4.3, 0-A2: the shared worker's
   * thread-root wait timed out). Only providers whose replies wait for their
   * root have one (Feishu).
   */
  threadRootMissingNotice?: string;
}

const EXTERNAL_INBOUND_PROVIDER_RENDERERS: Readonly<Record<string, ExternalInboundProviderRenderer>> = {
  slack: SLACK_INBOUND_RENDERER,
  feishu: FEISHU_INBOUND_RENDERER,
};

const testRenderers = new Map<string, ExternalInboundProviderRenderer>();

/** The renderer for `provider`, or null: its body is kept as written. */
export function externalInboundProviderRenderer(provider: string): ExternalInboundProviderRenderer | null {
  if (Object.hasOwn(EXTERNAL_INBOUND_PROVIDER_RENDERERS, provider)) return EXTERNAL_INBOUND_PROVIDER_RENDERERS[provider]!;
  return testRenderers.get(provider) ?? null;
}

/** Registers a renderer for a provider not in the table, for tests. */
export function __registerExternalInboundProviderRendererForTests(renderer: ExternalInboundProviderRenderer): () => void {
  testRenderers.set(renderer.provider, renderer);
  return () => {
    if (testRenderers.get(renderer.provider) === renderer) testRenderers.delete(renderer.provider);
  };
}
