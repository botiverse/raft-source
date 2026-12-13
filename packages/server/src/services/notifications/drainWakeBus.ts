// "A large notification fan-out is pending: start draining now" (#o11y-alerts:#8).
//
// The post-commit kick claims a fan-out NOTIFICATION_CLAIM_BATCH rows at a
// time and leaves the rest pending. Without a wake, the other tasks' workers
// only join at their next 15 s tick. The kick asks for a wake here; the
// replica router publishes it to every other replica over Redis and each
// replica's router notifies its local bus, which starts that replica's
// periodic drain right away.
//
// The signal carries nothing and grants nothing: a duplicate wake runs one more
// bounded claim that finds little or nothing; a lost wake (Redis down, publish
// failed, subscriber reconnecting) leaves the rows to the 15 s tick, exactly
// as before the wake existed.
//
// Leaf module: no imports from routes/services so replicaRouter can depend on it.

type Listener = () => void;

const listeners = new Set<Listener>();
let publisher: (() => Promise<void>) | null = null;

/** The worker's wake handler; returns the unsubscribe. */
export function onNotificationDrainWake(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A wake from another replica (or a test): run every local listener. */
export function notifyLocalNotificationDrainWake(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      console.error("[NotificationDrainWake] listener failed:", err);
    }
  }
}

/** Set by the replica router at startup (null: no cross-replica publish). */
export function setNotificationDrainWakePublisher(publish: (() => Promise<void>) | null): void {
  publisher = publish;
}

/**
 * Ask the other replicas to drain now. Fire-and-forget and never throws: the
 * local replica is already draining (it is the one asking), and every failure
 * degrades to the 15 s tick.
 */
export function requestNotificationDrainWake(): void {
  const publish = publisher;
  if (!publish) return;
  void publish().catch((err) => {
    console.warn("[NotificationDrainWake] publish failed; other replicas drain on their tick:", err instanceof Error ? err.message : String(err));
  });
}
