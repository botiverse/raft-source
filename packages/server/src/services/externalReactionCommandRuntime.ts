import type { DatabaseTransaction } from "../db/index";

export type ExternalReactionAggregateTransition = Readonly<{
  tx: DatabaseTransaction;
  raftMessageId: string;
  canonicalEmoji: string;
  localDiscussionVersion: number;
  localAggregateCount: number;
  desiredPresent: boolean;
  now: Date;
}>;

type Handler = (input: ExternalReactionAggregateTransition) => Promise<unknown>;
/** One handler per provider (Slack, Feishu #81 ③); each queues commands for its own provider's message links only. */
const handlers = new Map<string, Handler>();

export function installExternalReactionCommandHandler(provider: string, next: Handler): () => void {
  if (handlers.has(provider)) throw new Error(`External reaction command handler for ${provider} is already installed`);
  handlers.set(provider, next);
  return () => {
    if (handlers.get(provider) === next) handlers.delete(provider);
  };
}

export async function enqueueExternalReactionAggregateTransition(
  input: ExternalReactionAggregateTransition,
): Promise<void> {
  for (const handler of [...handlers.values()]) await handler(input);
}

export function __resetExternalReactionCommandHandlerForTests(): void {
  handlers.clear();
}
