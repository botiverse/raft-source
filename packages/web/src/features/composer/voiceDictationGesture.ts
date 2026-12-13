// Dual-mode single-button gesture controller for composer voice dictation
// (#raft-feature-flag:#24, @artin + @Tenny msg=c0192213):
//
// - Short press (< holdThresholdMs): locks into continuous dictation; next tap stops.
// - Press and hold (>= holdThresholdMs): push-to-talk; releasing stops.
// - Keyboard activation (Enter / Space click): toggles continuous dictation.
// - Permission-prompt safe: if a browser mic permission prompt steals the pointer
//   (pointercancel) during the initial pending window, the session stays locked
//   instead of abruptly cancelling as soon as the user clicks "Allow".

export const VOICE_DICTATION_HOLD_THRESHOLD_MS = 350;
// Bounded window after pointerup to swallow the browser's trailing synthetic
// `click` (Electron/macOS can deliver `click` after a 0 ms timer fires,
// causing an immediate stop right after start: #wg-call:cc5b9a08).
export const VOICE_DICTATION_CLICK_SUPPRESSION_MS = 200;

/**
 * Presentation mode for the dictation button:
 * - `"idle"`: not dictating
 * - `"pending_hold"`: pressed down, waiting to see whether this becomes a short tap or a hold
 * - `"holding"`: held past threshold — UI should indicate "release to stop"
 * - `"locked"`: continuous dictation active — UI should indicate "click to stop"
 */
export type VoiceDictationGestureMode = "idle" | "pending_hold" | "holding" | "locked";

export interface VoiceDictationGestureCallbacks {
  isActive: () => boolean;
  onStart: () => void;
  onStop: () => void;
  onModeChange?: (mode: VoiceDictationGestureMode) => void;
  holdThresholdMs?: number;
}

export interface PointerDownLike {
  button?: number;
  pointerId?: number;
  isPrimary?: boolean;
}

export interface PointerEventLike {
  pointerId?: number;
}

export interface ClickEventLike {
  /** Mouse/pointer clicks report `detail >= 1`; keyboard activation reports `0`. */
  detail?: number;
}

export class VoiceDictationButtonGesture {
  private readonly callbacks: VoiceDictationGestureCallbacks;
  private readonly holdThresholdMs: number;
  private mode: VoiceDictationGestureMode = "idle";
  private activePointerId: number | null = null;
  private stopOnPointerUp = false;
  private suppressNextClick = false;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private clickResetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(callbacks: VoiceDictationGestureCallbacks) {
    this.callbacks = callbacks;
    this.holdThresholdMs = callbacks.holdThresholdMs ?? VOICE_DICTATION_HOLD_THRESHOLD_MS;
  }

  getMode(): VoiceDictationGestureMode {
    return this.mode;
  }

  /**
   * Synchronize gesture state when the underlying dictation session ends
   * externally (server finished, error, mic unplugged, channel switch, Escape).
   */
  syncSessionInactive(): void {
    this.clearHoldTimer();
    this.activePointerId = null;
    this.stopOnPointerUp = false;
    this.setMode("idle");
  }

  /** Handle `onPointerDown` on the dictation button. Returns true if the gesture claimed the pointer. */
  handlePointerDown(event: PointerDownLike, options?: { holdThresholdMs?: number }): boolean {
    if (event.isPrimary === false) return false;
    if (typeof event.button === "number" && event.button !== 0) return false;

    const pointerId = typeof event.pointerId === "number" ? event.pointerId : 0;
    this.activePointerId = pointerId;
    this.clearClickResetTimer();
    this.suppressNextClick = true;

    if (this.callbacks.isActive()) {
      // Already dictating (locked mode): stop cleanly when the user finishes this tap.
      this.stopOnPointerUp = true;
      return true;
    }

    this.stopOnPointerUp = false;
    const threshold = options?.holdThresholdMs ?? this.holdThresholdMs;
    this.setMode("pending_hold");
    this.callbacks.onStart();

    if (!this.callbacks.isActive()) {
      this.syncSessionInactive();
      this.scheduleClickSuppressionReset();
      return false;
    }

    this.clearHoldTimer();
    if (threshold <= 0) {
      this.setMode("holding");
      return true;
    }
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (this.mode !== "pending_hold") return;
      if (!this.callbacks.isActive()) {
        this.syncSessionInactive();
        return;
      }
      this.setMode("holding");
    }, threshold);
    return true;
  }

  /**
   * Enter continuous locked dictation immediately when a short tap or keyboard
   * press happened before the deferred dictation engine finished loading.
   */
  startLocked(): void {
    this.clearHoldTimer();
    this.clearClickResetTimer();
    this.activePointerId = null;
    this.stopOnPointerUp = false;
    this.suppressNextClick = false;
    if (this.callbacks.isActive()) return;
    this.setMode("locked");
    this.callbacks.onStart();
    if (!this.callbacks.isActive()) {
      this.syncSessionInactive();
    }
  }

  /** Handle `onPointerUp` (captured on the button or window). */
  handlePointerUp(event: PointerEventLike): void {
    const pointerId = typeof event.pointerId === "number" ? event.pointerId : 0;
    if (this.activePointerId === null || this.activePointerId !== pointerId) return;
    this.activePointerId = null;
    this.clearHoldTimer();
    this.scheduleClickSuppressionReset();

    if (this.stopOnPointerUp) {
      this.stopOnPointerUp = false;
      this.setMode("idle");
      this.callbacks.onStop();
      return;
    }

    if (this.mode === "holding") {
      // Push-to-talk release: stop and finalize transcript.
      this.setMode("idle");
      this.callbacks.onStop();
      return;
    }

    if (this.mode === "pending_hold") {
      // Short press: lock into continuous toggle mode until next tap.
      if (this.callbacks.isActive()) {
        this.setMode("locked");
      } else {
        this.setMode("idle");
      }
    }
  }

  /**
   * Handle `onPointerCancel` (OS gesture / window blur / browser mic permission dialog).
   * - While `"holding"`: release stops dictation so the mic never stays stuck open.
   * - While `"pending_hold"`: keep `"locked"` when active (e.g. native mic prompt stole focus).
   */
  handlePointerCancel(event: PointerEventLike): void {
    const pointerId = typeof event.pointerId === "number" ? event.pointerId : 0;
    if (this.activePointerId !== null && this.activePointerId !== pointerId) return;
    this.activePointerId = null;
    this.clearHoldTimer();
    this.clearClickResetTimer();
    this.suppressNextClick = false;

    if (this.stopOnPointerUp) {
      this.stopOnPointerUp = false;
      return;
    }

    if (this.mode === "holding") {
      this.setMode("idle");
      this.callbacks.onStop();
      return;
    }

    if (this.mode === "pending_hold") {
      this.setMode(this.callbacks.isActive() ? "locked" : "idle");
    }
  }

  /**
   * Handle `onClick` for keyboard / assistive-tech activation. Pointer-driven
   * clicks are suppressed both by the bounded post-`pointerup` flag and by
   * `event.detail > 0` so even a delayed `click` after a main-thread stall
   * (`pointerdown -> pointerup -> click`) can never double-toggle.
   */
  handleClick(event?: ClickEventLike): void {
    if (this.suppressNextClick) {
      this.clearClickResetTimer();
      this.suppressNextClick = false;
      return;
    }
    if (event && typeof event.detail === "number" && event.detail > 0) {
      return;
    }
    this.clearHoldTimer();
    this.activePointerId = null;
    this.stopOnPointerUp = false;

    if (this.callbacks.isActive()) {
      this.setMode("idle");
      this.callbacks.onStop();
    } else {
      this.setMode("locked");
      this.callbacks.onStart();
      if (!this.callbacks.isActive()) {
        this.syncSessionInactive();
      }
    }
  }

  /**
   * Handle keyboard-shortcut toggle: starts continuous locked dictation when idle,
   * or stops when active. Never swallowed by a preceding pointer click-suppression window,
   * while leaving that window armed so a trailing synthetic pointer `click` stays suppressed.
   */
  toggle(): void {
    this.clearHoldTimer();
    this.activePointerId = null;
    this.stopOnPointerUp = false;

    if (this.callbacks.isActive()) {
      this.setMode("idle");
      this.callbacks.onStop();
    } else {
      this.setMode("locked");
      this.callbacks.onStart();
      if (!this.callbacks.isActive()) {
        this.syncSessionInactive();
      }
    }
  }

  dispose(): void {
    this.clearHoldTimer();
    this.clearClickResetTimer();
    this.activePointerId = null;
    this.stopOnPointerUp = false;
    this.suppressNextClick = false;
    this.mode = "idle";
  }

  private clearHoldTimer(): void {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private clearClickResetTimer(): void {
    if (this.clickResetTimer !== null) {
      clearTimeout(this.clickResetTimer);
      this.clickResetTimer = null;
    }
  }

  private scheduleClickSuppressionReset(): void {
    this.clearClickResetTimer();
    // If the pointer drifted off the button before release, the browser never
    // fires a trailing `click`; reset suppression after the bounded click
    // window so a later keyboard activation is never swallowed while delayed
    // Electron/macOS trailing clicks still stay suppressed.
    this.clickResetTimer = setTimeout(() => {
      this.clickResetTimer = null;
      this.suppressNextClick = false;
    }, VOICE_DICTATION_CLICK_SUPPRESSION_MS);
  }

  private setMode(next: VoiceDictationGestureMode): void {
    if (this.mode === next) return;
    this.mode = next;
    this.callbacks.onModeChange?.(next);
  }
}
