/**
 * The Computer asks the Server to authorize a due occurrence before creating
 * any user-visible Inbox item. This protocol makes the Server's clock and
 * durable transition the only due authority. Every supported Computer
 * (>= 1.0.53) advertises it; the v1 `reminder.fire_receipt` and daemon
 * 1.0.14/1.0.15 `reminder.fire_attempt` frames are no longer part of the
 * contract, and the Server ignores them as unknown frame types. Nor is the v1
 * `reminder.fire_receipt.ack` the Server answered them with: a daemon ignores
 * it as an unknown frame type when an older Server still sends it.
 */
export const REMINDER_FIRE_REQUEST_CAPABILITY = "reminder:fire-request-v2" as const;

export type ComputerBoundDueReceiptMessage =
  | {
      type: "reminder.fire_request.result";
      agentId: string;
      reminderId: string;
      version: number;
      requestId: string;
      outcome: "accepted";
      fired: boolean;
      catchup: boolean;
    }
  | {
      type: "reminder.fire_request.result";
      agentId: string;
      reminderId: string;
      version: number;
      requestId: string;
      outcome: "premature";
      reason: "premature_fire";
      serverNow: string;
      dueAt: string;
      retryAfterMs: number;
    }
  | {
      type: "reminder.fire_request.result";
      agentId: string;
      reminderId: string;
      version: number;
      requestId: string;
      outcome: "obsolete";
      reason: "not_scheduled" | "version_mismatch" | "owner_mismatch" | "server_mismatch_or_missing";
    };

export type ServerBoundDueReceiptMessage =
  | {
      type: "reminder.armed";
      agentId: string;
      reminderId: string;
      version: number;
      armedAtClient: string;
    }
  | {
      type: "reminder.fire_request";
      agentId: string;
      reminderId: string;
      version: number;
      requestId: string;
      firedAtClient: string;
      /**
       * W3C traceparent of the daemon's `daemon.app_source.fire_request` span,
       * so the Server receipt joins the occurrence's trace. Optional: older
       * daemons omit it and the receipt stays under the socket context.
       */
      traceparent?: string;
    }
  | {
      type: "reminder.arm_rejected";
      agentId: string;
      reminderId: string;
      version: number;
      reason: "invalid_fire_at";
    };
