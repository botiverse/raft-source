export type TracePrivacyTier =
  | "fleet-detection"
  | "bisect"
  | "client-error";

export interface TraceFamilyConsumer {
  readonly what: string;
  readonly how: string;
  readonly whoRuns: string;
  readonly runbook: string;
}

export interface TraceFamilyRegistration {
  readonly family: TraceFamilyName;
  readonly consumers: readonly TraceFamilyConsumer[];
  readonly privacyTier: TracePrivacyTier;
  readonly joinKeys?: readonly TraceJoinKey[];
  readonly entityFilterableDimensions: readonly TraceEntityFilterableDimension[];
}

export type TraceFamilyName =
  | "slock.state.transition"
  | "slock.state.violation"
  | "slock.client_error"
  | "slock.media_preview.error"
  | "slock.web.boot_timing"
  | "slock.web.cached_paint_late"
  | "slock.web.vitals"
  | "slock.web.jank"
  | "slock.web.memory"
  | "slock.web.shell_keep_failed"
  | "slock.web.message_receive"
  | "slock.web.sync_gap_recovered"
  | "slock.web.message_merge_shadow"
  | "slock.context_view"
  | "slock.computer.version_notice"
  | "slock.open_in_app"
  | "slock.message_not_found"
  | "slock.attachment.upload_finished"
  | "slock.client_trace.dropped"
  | "slock.composer.mention_list"
  | "slock.composer.voice_dictation_session"
  | "slock.activity.item_reappeared"
  | "slock.activity.done_committed"
  | "slock.activity.unread_state_flipped"
  | "mobile.thread_open"
  | "mobile.thread_open.shift"
  | "mobile.realtime.session_health"
  | "mobile.frames.nav_transition"
  | "mobile.frames.resume"
  | "mobile.frames.scroll"
  | "mobile.auth.web_step_up"
  | "mobile.http.client"
  | "mobile.ui_error"
  | "mobile.webview.load"
  | "mobile.push.received"
  | "mobile.push.presented"
  | "mobile.push.opened"
  | "mobile.badge.reconciled"
  | "mobile.app.background_kill"
  | "mobile.prefetch.completed"
  | "mobile.prefetch.outcome"
  | "desktop.update.check"
  | "desktop.update.download"
  | "desktop.update.install"
  | "desktop.update.applied"
  | "desktop.update.swap"
  | "desktop.update.swap_stage"
  | "desktop.window.recovery"
  | "desktop.memory"
  | "server.db.query";

export const TRACE_JOIN_KEYS = ["clientEventId"] as const;

export type TraceJoinKey = (typeof TRACE_JOIN_KEYS)[number];

export const TRACE_ENTITY_FILTERABLE_DIMENSIONS = ["entityId"] as const;

export type TraceEntityFilterableDimension = (typeof TRACE_ENTITY_FILTERABLE_DIMENSIONS)[number];

export const TRACE_FAMILY_REGISTRY = [
  {
    family: "slock.state.transition",
    privacyTier: "bisect",
    joinKeys: TRACE_JOIN_KEYS,
    entityFilterableDimensions: TRACE_ENTITY_FILTERABLE_DIMENSIONS,
    consumers: [
      {
        what: "S1 three-signal acceptance readback and incident bisect",
        how: "otel.logs query over state-transition events (message = 'slock.state.transition') grouped by key.domain/key.event/key.outcome, joined on join.clientEventId",
        whoRuns: "Tiegen",
        runbook: "Manjusaka daily-scan liveness ledger",
      },
    ],
  },
  {
    family: "slock.state.violation",
    privacyTier: "bisect",
    joinKeys: TRACE_JOIN_KEYS,
    entityFilterableDimensions: TRACE_ENTITY_FILTERABLE_DIMENSIONS,
    consumers: [
      {
        what: "SRE threshold alerts for producer-contract breaches",
        how: "otel.logs query over coalesced violation events grouped by domain/entity/kind/epoch/verdict basis",
        whoRuns: "Manjusaka",
        runbook: "Manjusaka daily-scan liveness ledger",
      },
    ],
  },
  {
    family: "slock.client_error",
    privacyTier: "client-error",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Client crash daily scan and React crash incident detection",
        how: "otel.logs query over throttled client-error events grouped by source/error/component; error_boundary, window_onerror and unhandled_rejection rows by errorFingerprint/topFrame, one crash found by clientTraceId",
        whoRuns: "Manjusaka",
        runbook: "Manjusaka daily-scan liveness ledger",
      },
    ],
  },
  {
    family: "slock.media_preview.error",
    privacyTier: "client-error",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Daily count of inline media preview failures, checking that expired-link failures no longer show the codec warning (bug-triage task #14)",
        how: "otel.logs query over throttled media-preview error events (message = 'slock.media_preview.error') grouped by error_class/browser_family/url_refreshed",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.boot_timing",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Web boot timing in the daily app report: p50/p90 of content_ms (and bundle/tables/locale/mounted/auth_sent/auth_answered/auth/servers_answered (with the /auth/me response's connection phases auth_start/auth_connect_start/auth_connect_end/auth_secure_start/auth_request_start/auth_response_start and auth_reused_conn)/servers/layout_render/frame/messages_sent/messages, with the boot's long-task totals max_long_task_ms/long_task_count/total_blocking_ms and the coarse tables_rows_bucket, to place a slow first frame in a step) by landing x boot_entry (full/public/full_handoff) x browser_family x form_factor x platform, split by token_refreshed_first, nav_type, prefetch_used (did the first window take the boot script's read), prefetch_lists (did MainLayout's channel/DM/sidebar-order loads take the boot script's reads), boot_reads_via_main, (on Raft Desktop) the cached first paint's shadow fields cached_paint/cached_paint_ms/cached_age_bucket/cached_diff and its read steps cached_start_ms/cached_key_ms/cached_read_ms/cached_decrypt_ms/cached_build_ms/cached_rows (#proj-desktop:#72), and (on Raft Desktop) ephemeral per-launch launch_id/window_seq plus launch_after (install/update/same_version) and since_last_launch (lt_1m/lt_1h/lt_1d/ge_1d/none) to split first launches on new files and cold starts (#proj-desktop:#29); before/after for the load-time work (task #3 in #proj-frontend, #proj-desktop:#52, #proj-workspace:#495)",
        how: "otel.logs query over one event per page load (message = 'slock.web.boot_timing') grouped by landing/boot_entry/browser_family/nav_type/outcome/releaseSha",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.cached_paint_late",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Raft Desktop's cached first paint, step 0 (#proj-desktop:#72): a boot read that slock.web.boot_timing reported as cached_paint = shadow_late, once it settled: what it settled to (cached_paint), when (cached_paint_ms) against when boot timing reported (boot_reported_ms), and each step's duration (cached_start_ms, cached_key_ms, cached_read_ms, cached_decrypt_ms, cached_build_ms, cached_rows) to place the lateness in the key, IndexedDB read, decrypt or build step",
        how: "otel.logs query over events (message = 'slock.web.cached_paint_late') grouped by cached_paint/releaseSha, percentiles of cached_paint_ms - boot_reported_ms and of each step; joined to slock.web.boot_timing on tabId for content_ms",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.vitals",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Real-user Web Vitals and long-task summary in the daily app report: LCP (with lcp_element), session-window CLS, INP (with inp_interaction), long-task count/max/total, and foreground page_visible_ms, tagged with boot_entry (full/public/full_handoff), joined to boot_timing via tabId and deduplicated per tab via MAX(report_seq) (#proj-frontend:#77, #proj-workspace:#495)",
        how: "otel.logs query over events (message = 'slock.web.vitals') taking MAX(report_seq) per tabId, grouped by landing/boot_entry/nav_type/browser_family/form_factor/platform/releaseSha",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.jank",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Slow animation-frame attribution (>= 200 ms) via W3C Long Animation Frames: frame/blocking/render/style_and_layout durations, dominant script invoker_type/invoker/source_function_name/source_file (bundle hash normalized), and closed-set active_surface (composer_mention, composer_channel, composer, thread_panel, timeline, sidebar, modal, artifact, tasks, activity, computers, members, saved, other), and coarse machine.* facts (cores, memory GB, scale, OS; on Raft Desktop GPU vendor/device id and compositing)",
        how: "otel.logs query over rate-limited events (message = 'slock.web.jank', service.name = 'slock-web') grouped by active_surface/source_file/source_function_name/invoker_type/platform/releaseSha, percentiles of duration_ms and blocking_duration_ms, summing suppressed_count",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.memory",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Web page memory over a long session in Chromium browsers (startup sample ~60 s after load, then every 10 min): JS heap used/total/limit MB from performance.memory, DOM element count and rendered chat message rows, with jank's closed route_kind/active_surface and visibility, to tell heap growth from DOM growth and which page holds it",
        how: "otel.logs query over events (message = 'slock.web.memory', service.name = 'slock-web') bucketed by uptime_min and grouped by route_kind/visibility/form_factor/releaseSha, percentiles of js_heap_used_mb, dom_node_count, message_count",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.shell_keep_failed",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Browsers whose service worker can't keep a new release's HTML, so they keep opening an older release (#triage:#165, a HarmonyOS browser stuck on web 1.21.42): which step fails, on which browsers",
        how: "otel.logs query over events (message = 'slock.web.shell_keep_failed') grouped by step/browser_family/harmonyos/served_kept/releaseSha",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.message_receive",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Client-side live message push receive latency (now - createdAt, 5% sampled) by socket event, sender kind and page visibility, paired with server slock_message_push_lag_seconds to split server lag from network + client lag",
        how: "otel.logs query over sampled events (message = 'slock.web.message_receive') grouped by event/sender_kind/visibility/clock_skew/releaseSha, percentiles of lag_ms",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.sync_gap_recovered",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Missed live messages recovered after the fact by GET /messages/sync (syncGap) or Socket.IO sync:resume:response, plus failed gap reads and horizon resets",
        how: "otel.logs query over events (message = 'slock.web.sync_gap_recovered') grouped by source/outcome/had_pending_hole/has_more/horizon_reset/visibility, sum and distribution of recovered_count",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.web.message_merge_shadow",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Sync Core 1B (#raft-architecture:#61): where mobile's Kotlin message merge (@botiverse/raft-message-sync-core mergeMessageLattice) and the web's mergeIncomingMessage disagree on the same pair, behind message_sync_core_shadow_web_v0; decides which rules to align before the Kotlin core can replace the TS merge",
        how: "otel.logs query over events (message = 'slock.web.message_merge_shadow') grouped by outcome/diff_fields/kt_decision/incoming_shape/releaseSha; matches are sampled at sample_rate, divergences and errors capped per signature (signature_seen); `active` shows the compare ran on a page, `summary` carries its unsampled counts up to the first hide",
        whoRuns: "Scout",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.context_view",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Why View Context sometimes looks unresponsive (#wg-ax:#28): the check's state when the menu opens and how long it took, clicks, and each answer's outcome and time from the click",
        how: "otel.logs query over 'slock.context_view' events grouped by step/status/outcome, with wait_ms and total_ms percentiles; joined by time with server.agent_context_view.answered",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.computer.version_notice",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Whether the reinstall notice for a Computer refused below the version floor (slock#16881) is ever seen, and acted on (#proj-raft-computer:#148): shown once per page load per Computer, then each copy of the install command or open of the install guide, with machine_id (raw, UUID only: RFC 040 §4 Q8 exception, Tenny #148 afd685ec) and the refused version",
        how: "otel.logs query over 'slock.computer.version_notice' events grouped by step/action/reason, joined on machine_id (and resource slock.server_id) to the list of refused Computers and their later accepted ready",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.open_in_app",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Whether opening a Raft link in the app works (#proj-mobile:#128, on for everyone since 11-13): offers shown, Open taken, and the app taking over (handed_over vs not_handed), app_missing and downloads, by surface, platform and kind of link",
        how: "otel.logs query over 'slock.open_in_app' events grouped by step × surface × platform (× link, signed_in); funnel offered → open → handed_over per surface and platform",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.message_not_found",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Why people get \"Message not found\" (bug #555, ~5,000 context 404s a week): which surface, whether a person's action or a replayed address / remembered scroll anchor led to it, and the cause; the event carries the failed request's trace id, which joins the server's message_context.not_found reason",
        how: "otel.logs query over 'slock.message_not_found' events grouped by surface × trigger (× restore_kind, cause, shown); join trace_id to server.http.request for the server reason and message_id_hash",
        whoRuns: "Tenny",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.attachment.upload_finished",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Whether composer attachment uploads still hang (#triage:#545): how each upload ended (ok/error/timeout/cancelled), which step timed out, by route, size and client",
        how: "otel.logs query over 'slock.attachment.upload_finished' events grouped by route × outcome × timeout_phase (× size_bucket, client_scheme), with duration_ms percentiles and its split into prepare_ms / request_body_ms / response_wait_ms / control_ms (first attempt of each control call, including any 401 token refresh and resend inside it; retries, recovery polling and body resends are in the remainder)",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.client_trace.dropped",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Client trace records the web and the mobile app gave up after network failures (#triage:#563 web, #triage:#562 app; same event): aged out 30 minutes after their first failed send, or over the 500-record queue cap, so failure rates read from traces can be corrected for what never arrived",
        how: "otel.logs query over 'slock.client_trace.dropped' events grouped by reason (aged_out / queue_cap) × surface × clientPlatform, sum of dropped_count, oldest_dropped_age_s distribution",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.composer.mention_list",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "How long the chat composer's @ list takes to appear and how often it never appears (Hands f157b679): per @ picker opening, whether the list showed or the picker closed empty, and whether the channel roster had arrived",
        how: "otel.logs query over 'slock.composer.mention_list' events grouped by outcome × scope × members_loaded (× client_scheme), with wait_ms percentiles and the candidate_count distribution",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.composer.voice_dictation_session",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Composer voice dictation pause/timing distributions, connect-stage breakdown (session_seq, engine_preloaded, engine_load_ms, mic_warmed, connect_mode: parallel | serial | null, mic_failed_after_connect, permit_ms, ws_open_ms, ready_wait_ms), stream route fallback attribution, audio codec & wire byte accounting (audio_codec, wire_audio_bytes), pre-ready audio buffer accounting, weak-network HTTP whole-utterance fallback attribution (transport: ws | http_fallback, fallback_reason: connect_failed | mid_stream_drop | stop_timeout | manual_retry | null, fallback_attempt: auto | network_back | manual | null, fallback_result: ok | failed | expired | discarded_user_edited | null, release_to_text_ms, buffered_ms), and mic failure diagnostics (mic_failure_step: getUserMedia | worklet_load | audio_graph | null, raw_error_name: sanitized DOM/JS error name | null) (#raft-feature-flag:#24, #36, #wg-live:#38, #wg-live:#41, #wg-live:#42, #wg-live:#57, #wg-live:#72): stop_after_final_ms, stop_after_last_partial_ms, max_midsentence_gap_ms, max_gap_between_finals_ms, utterances, finals_count, duration_ms, pre_ready_chunks_queued/sent, session_seq, engine_preloaded, engine_load_ms, mic_warmed, mic_start_ms, connect_mode, mic_failed_after_connect, permit_ms, ws_open_ms, ready_wait_ms, connect_ms, finishing_ms, stream_url_source, used_fallback, audio_codec, wire_audio_bytes, transport, fallback_reason, fallback_attempt, fallback_result, release_to_text_ms, buffered_ms, mic_failure_step, raw_error_name by mode and stopped_by (zero audio bytes, zero transcript text)",
        how: "otel.logs query over 'slock.composer.voice_dictation_session' events grouped by mode × stopped_by (× session_seq = 1 vs > 1, engine_preloaded, mic_warmed, connect_mode, mic_failed_after_connect, stream_url_source, used_fallback, audio_codec, transport, fallback_reason, fallback_attempt, fallback_result, error_code, mic_failure_step, raw_error_name, client_scheme), computing p50/p75/p90 of connect-stage, pause/latency, release_to_text_ms, buffered_ms, and wire_audio_bytes fields and comparing pre_ready_chunks_queued vs pre_ready_chunks_sent",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.activity.item_reappeared",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Activity rows a Done took out that show again (#proj-o11y:#53): per row, the cause (Undo-wait call-off on newer activity or a frontier move, a list answer's newer marker lifting the hold, no marker to hold on, a failed write, Undo; after the write, #triage:#656: a new message, an undo from another tab or device, a list re-read relisting it, unknown), row kind, whether it was unread at the press, ms since the press, which seq changed",
        how: "otel.logs query over 'slock.activity.item_reappeared' events grouped by cause × row_kind × was_unread_at_click × seq_changed, with ms_since_click percentiles; rate against slock.activity.done_committed. after_commit_* / unknown: a Done row listed again after its write, once per Done, this tab's last 200 Dones; ms_since_click is still from the press in this tab, seq_changed compares with the row at the write; held=false: the Done armed no hold (absent before the build that started reporting unheld Dones, so after_commit_* counts rise there); hold (with held=true, from the #triage:#694 fix build): marker | frontier, where frontier is a Done with no read-state marker (reported marker_null at the press) held on its exact doneFrontierSeq and latest message for up to 10 s after the write; frontier-held rows relisted with seq_changed=none are the lag that hold did not cover",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.activity.done_committed",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Activity Dones written from their Undo wait (#proj-o11y:#53): what wrote them (toast closed, pushed out by the next row, page hidden, no toast, a frontier catch-up re-Done), the wait, row kind, unread at the press, whether the frontier caught up during the wait",
        how: "otel.logs query over 'slock.activity.done_committed' events grouped by trigger × row_kind × was_unread_at_click × frontier_caught_up, with wait_ms percentiles",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "slock.activity.unread_state_flipped",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Activity rows whose unread state flips without the person acting on them (#proj-o11y:#53): direction, what changed the list (in-place patch, background re-read, list refresh, realtime event, a read elsewhere in this tab, read on open), whether an opened row's read was reverted, row kind, ms since the row was opened, which seqs moved, whether the row is a joint conversation's (no row id here: the same flip with its row is slock.state.transition activity:unread_flip)",
        how: "otel.logs query over 'slock.activity.unread_state_flipped' events grouped by direction × source × cause × row_kind × seq_changed, with ms_since_open percentiles; open_read_reverted counted per Activity open; flips_in_change for bursts",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.thread_open",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App open-path stability per sampled thread/channel open: milestones (first frame, cache rows, network applied, positioned, stable), end reason, jitter score (shift_count/sum/max dp, shift_vh, shifts_after_positioned, time_to_stable_ms), reopen_same_view_within_ms (#proj-mobile:#199)",
        how: "otel.traces query over spans (name = 'mobile.thread_open', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by end/cache/surface_kind/open_kind/appVersion, weighted by 1/sample_rate",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.thread_open.shift",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Which viewport owner or content change moved an opening thread list, and when (cause, phase, delta_dp, rows_resized, max_row_delta_dp, owner_attempt, row_kind); at most 20 per open. row_kind (app 1.33.0+, only when rows_resized > 0) is the kind of the row with the largest height change: artifact_card, action_card, message_card, media, file, quote_reply, system, text, chrome (non-message rows) or unknown",
        how: "otel.logs query over events (message = 'mobile.thread_open.shift') joined to their mobile.thread_open span on trace_id/span_id, grouped by cause/phase/row_kind",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.realtime.session_health",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App realtime (Socket.IO) connection health per foreground window: connected/disconnected/offline time, longest gap, connects/reconnect attempts/reconnects, handshake failures and last error code, sync resume vs full refetch, events received/dropped, end reason (#proj-mobile:#172)",
        how: "otel.traces query over spans (name = 'mobile.realtime.session_health', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by clientPlatform/appVersion: reconnects per connected hour, disconnected_ms / (window_ms - offline_ms), p95 longest_gap_ms, resume_fallback share",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.frames.nav_transition",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App screen-transition frame cadence per push, pop, or predictive-back gesture (first_frame_ms, duration_ms, frames, jank_frames, longest_frame_ms, p95_frame_ms, refresh_rate_hz/end_hz) by release version and device model (#proj-mobile:#270)",
        how: "otel.traces query over spans (name = 'mobile.frames.nav_transition', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by clientPlatform/appVersion/device_model/os_version/nav_kind/outcome/from_page/to_page, weighted by 1/sample_rate",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.frames.resume",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App background-to-foreground resume frame cadence over the opening 3 s window (background_ms, start_to_resume_ms, first_frame_ms, window_ms, frames, jank_frames, blocked_ms, longest_frame_ms, refresh_rate_hz) by release version and device model (#proj-mobile:#270)",
        how: "otel.traces query over spans (name = 'mobile.frames.resume', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by clientPlatform/appVersion/device_model/os_version/page/reason, weighted by 1/sample_rate",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.frames.scroll",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App list-scroll frame cadence per throttled scroll session and paused skipped-jank flush (first_frame_ms, duration_ms, frames, jank_frames, longest_frame_ms, p95_frame_ms, skipped_sessions/jank_frames/longest_frame_ms, refresh_rate_hz/end_hz) by release version and device model (#proj-mobile:#270)",
        how: "otel.traces query over spans (name = 'mobile.frames.scroll', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by clientPlatform/appVersion/device_model/os_version/page/list/reason, weighted by 1/sample_rate",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.auth.web_step_up",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App web step-up attempts (verify with a passkey in the browser): trigger, action, outcome (completed/cancelled/failed/abandoned), failed_step, http_status, error_code and start/browser/complete phase times (botiverse/mobile#5441)",
        how: "otel.traces query over spans (name = 'mobile.auth.web_step_up', service.name = 'slock-web', attrs.clientPlatform = ios) grouped by appVersion/trigger/outcome/failed_step/error_code; success rate = completed / (all - cancelled); p50/p95 of the span duration and of browser_ms",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.http.client",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App API request failures only (HTTP 4xx/5xx, edge_blocked CDN blocks, and no-response network failures including transport and caller-timeout errors emitted with error_code = timeout; ordinary user/lifecycle caller-cancelled requests excluded) with method, allowlisted http.route, status_bucket (4xx/5xx/network_error, with edge_blocked classified as network_error while preserving its HTTP status_code), status_code, error_code (when status_code = 0 or edge_blocked), optional reused_connection (boolean) and ttfb_ms (ms from request end to response headers start, omitted when unanswered), 60 s same-signature throttle suppressed_count (attached to the next emitted record after the window), and sample_rate; span trace_id matches the request traceparent so server-reached failures join server.http.request directly (#proj-mobile:#399, #proj-mobile:#269)",
        how: "otel.traces query over spans (name = 'mobile.http.client', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by appVersion/clientPlatform/http.route/status_bucket/status_code/error_code (with reused_connection and ttfb_ms to separate dead pooled sockets from slow servers on error_code = timeout), counting (1 + suppressed_count) / sample_rate; never merge with web.http.client (which logs 2xx too) — compute mobile error rate as client failures / (server.http.request spans for clientPlatform + client failures that never reached the server, i.e. status_bucket = 'network_error' including edge_blocked)",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.ui_error",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Errors actually shown to mobile users on screen (toast, screen_error, dialog, inline_banner, webview) with allowlisted route, closed-set error_code, has_request_trace, optional request_trace_id, 60 s same-signature throttle suppressed_count (attached to the next emitted record after the window) and sample_rate; canonical source for counting user-visible mobile errors (#proj-mobile:#399)",
        how: "otel.logs query over events (message = 'mobile.ui_error', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by appVersion/clientPlatform/surface/route/error_code/has_request_trace, counting (1 + suppressed_count) / sample_rate; join request_trace_id to mobile.http.client, server.http.request, or mobile.webview.load",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.webview.load",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Mobile WebView foreground opens and background prewarms across both sandbox_webview and web_container (kind, surface, engine, outcome, error_code, prewarm_hit on foreground opens, ui_error_shown, sample_rate, record_condition) (#proj-mobile:#399)",
        how: "otel.traces query over spans (name = 'mobile.webview.load', service.name = 'slock-web', attrs.clientPlatform in android/ios) grouped by appVersion/clientPlatform/kind/surface/engine/outcome/error_code/prewarm_hit, weighted by 1/sample_rate; count user-visible errors from mobile.ui_error only (do not add ui_error_shown)",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.push.received",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Sampled mobile push delivery receipts when a push with a server-minted random delivery_id reaches the client (transport = fcm/apns/mobile_socket, manufacturer, os_version, app_state, gms_available, occurred_at_ms, reported_at_ms, buffer_dropped_count, clock_offset_ms, clock_rtt_ms, clock_source, push_category) (#proj-mobile:#405)",
        how: "otel.logs query over events (message = 'mobile.push.received', service.name = 'slock-web', attrs.clientPlatform in android/ios) joined on delivery_id to server.notification.outbox.drain notification.transport.attempt events (sampled = true) to measure delivery rate and clock-calibrated server-to-device latency by transport, manufacturer, os_version, and app_state; deduplicate mobile_socket via COUNT(DISTINCT delivery_id)",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.push.presented",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Sampled mobile push presentation outcomes linked by random delivery_id (transport, manufacturer, os_version, app_state, gms_available, presented, suppress_reason, dnd_active, inferred_from_center, occurred_at_ms, reported_at_ms, buffer_dropped_count, clock_offset_ms, clock_rtt_ms, clock_source) (#proj-mobile:#405)",
        how: "otel.logs query over events (message = 'mobile.push.presented', service.name = 'slock-web', attrs.clientPlatform in android/ios) joined on delivery_id to server.notification.outbox.drain notification.transport.attempt events (sampled = true) to track presented vs suppressed share by suppress_reason, dnd_active, and inferred_from_center (iOS Notification Center backfill)",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.push.opened",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Sampled mobile push open/tap confirmations linked by random delivery_id (transport, manufacturer, os_version, app_state, gms_available, open_surface, occurred_at_ms, reported_at_ms, buffer_dropped_count, clock_offset_ms, clock_rtt_ms, clock_source) (#proj-mobile:#405), plus what the tap landed on for badge accuracy case 2 (landing_unread, landing_load_ok, push_age_ms, read_before_open, badge_at_open) (#proj-o11y:#55)",
        how: "otel.logs query over events (message = 'mobile.push.opened', service.name = 'slock-web', attrs.clientPlatform in android/ios) joined on delivery_id to server.notification.outbox.drain notification.transport.attempt events (sampled = true) to measure tap-through rate and time-to-open across Android and iOS (including iOS cold-start/background taps)",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.badge.reconciled",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Phone app-icon badge vs the in-app Activity total, once per foreground after the first foreground sync (icon_badge_before, activity_total, signed delta, last_badge_source = alert/sync/retract/app/realtime/http, last_badge_age_ms, launch = cold/warm, sync_ok, os_version, app_state; badge single-source step 1 adds computedAt ordering + signed version_gap_ms, last_written_badge, ms_since_last_push, stale_dropped_* per source, read-seq hold counters); unsampled, no delivery_id (#proj-o11y:#55, #proj-notification:#9)",
        how: "otel.logs query over events (message = 'mobile.badge.reconciled', service.name = 'slock-web', attrs.clientPlatform in android/ios, attrs.sync_ok = true) grouped by appVersion/clientPlatform: share of foregrounds with delta > 0 and the delta distribution, split by last_badge_source and last_badge_age_ms; read beside the server counter slock_notification_phone_badge_stale_total{reason}",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.app.background_kill",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Android app killed in the background by the system for low memory (system reason low-memory, or a vendor description containing LowMem / lmk). Counted instead of opening a Hands ticket from mobile 1.34 (mobile#6339, #wg-mobile-feedback:#365): device model, OS version, app version, exit reason, time in background. Foreground kills, native crashes and other background exits still open tickets",
        how: "otel.logs query over events (message = 'mobile.app.background_kill', attrs.clientPlatform = android) counted by device model x OS version x appVersion and exit reason, per day; read the trend across app releases for jumps, beside the Hands system_kill tickets from older versions",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.prefetch.completed",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "App silent background prefetch (flag mobile_sync_core_prefetch_v0, mobile#6663): one event per prefetch run with tier, kind, result, error_code, http_status, requests, refused_writes, unread, network, queued_ms, duration_ms",
        how: "otel.logs query over events (message = 'mobile.prefetch.completed', attrs.clientPlatform in android/ios) grouped by appVersion/clientPlatform/tier/kind/result/error_code/http_status/network: success rate, requests and refused_writes totals, p50/p95 of queued_ms and duration_ms",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "mobile.prefetch.outcome",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Whether a silent background prefetch paid off when the user opened the surface (flag mobile_sync_core_prefetch_v0, mobile#6663): tier, kind, hit, unread, age_ms, window_ms (600000)",
        how: "otel.logs query over events (message = 'mobile.prefetch.outcome', attrs.clientPlatform in android/ios) grouped by appVersion/clientPlatform/tier/kind: hit share and age_ms distribution within window_ms, split by unread",
        whoRuns: "Lagoon",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.update.check",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Raft Desktop update check outcomes by release update_channel (stable vs experimental) and platform: availability and error_code breakdown without user IDs or paths (#proj-deskop:#20)",
        how: "otel.logs query over events (message = 'desktop.update.check', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by update_channel/os/arch/from_version/to_version/outcome/error_code",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.update.download",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Raft Desktop update download & patch assembly funnel: patch vs blockmap vs full share, bytes_downloaded vs full_bytes by scenario (routine/cross_version/first_install/electron_upgrade/cache_miss), fallback_reason, verify_outcome, interrupt_reason (why a failed attempt stopped: tls / proxy / connection_reset split out of network) with stall_source (watchdog vs request_idle), http_status_code (the 4xx/5xx a failed attempt got), via_proxy (system proxy in the path), suspended_ms/suspend_count (sleep inside download_ms), reject_cause (why macOS refused a patched update) with reject_detail (its message, redacted: no paths, account name or ids; 200 chars) and patch_zip_bytes, blockmap_fallback_reason (Windows: why a blockmap differential download fell back to, or was skipped for, the full installer) with blockmap_estimate_bytes, attempt count, and download/assemble/verify duration split (#proj-deskop:#20)",
        how: "otel.traces query over spans (name = 'desktop.update.download', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by update_channel/os/arch/mode/scenario/fallback_reason/blockmap_fallback_reason/verify_outcome/interrupt_reason/http_status_code/via_proxy/reject_cause, filtering attempt = 1 for first-try patch hit rate",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.update.install",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Raft Desktop update install handoff outcomes (user_click vs quit_install) and apply_ms latency from quit/stage to Squirrel handoff, plus closed error_code / error_class failures (#proj-deskop:#20)",
        how: "otel.logs query over events (message = 'desktop.update.install', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by update_channel/os/arch/mode/trigger/outcome/error_code with apply_ms percentiles; mode = 'swap' attempts joined to desktop.update.applied on attempt_id count the ones never followed up",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.update.applied",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Post-restart proof of completed Raft Desktop upgrades (emitted once on first boot of the verified target version within 7 days from a strict local receipt): retry-free count of updates benefiting from patch mode and cumulative bytes_downloaded across all attempts vs full_bytes by scenario (#proj-deskop:#20); the restart wait the user saw, click_to_relaunch_ms (Restart to update click to the new version running, click installs only) next to relaunch_ms, and click to content in one join with the new launch's slock.web.boot_timing content_ms on the ephemeral in-memory launch_id (#proj-desktop:#28)",
        how: "otel.logs query over events (message = 'desktop.update.applied', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by update_channel/os/arch/mode/scenario/from_version/to_version, summing cumulative bytes_downloaded, attempts, and full_bytes, with relaunch_ms / click_to_relaunch_ms percentiles; joined to slock.web.boot_timing (window_seq = 0) on launch_id for click_to_relaunch_ms + content_ms",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.update.swap",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Windows folder-swap update (#proj-desktop:#42): swapped share, rollback and failure rate by reason, quit_to_new_ms (old app's quit to the new version's process) and background stage_ms, per version; the Stable gate counts install mode = 'swap' attempts with neither a swap nor an applied record after them (joined on attempt_id); macOS bundle swap exit-wait diagnostics: how the helper's wait for the bundle's processes ended (exit_wait_end), the closed process kinds still running at the 15 s bound (lingering), crashpad handlers seen (crashpad_count) and earlier launches' handlers stopped (crashpad_stale)",
        how: "otel.logs query over events (message = 'desktop.update.swap', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by update_channel/from_version/to_version/outcome/reason with quit_to_new_ms and stage_ms percentiles; left join desktop.update.install (mode = 'swap') on attempt_id; os = 'darwin' grouped by exit_wait_end/lingering with exit_wait_ms percentiles and crashpad_stale > 0 share",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.update.swap_stage",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Windows folder-swap background staging (#proj-desktop:#42), one per staging attempt and sent without waiting for a click: staged vs failed share, failure reason with the step it stopped at (remove_old / remove_next / probe_dir / space / hash / installer / extract / verify / finish / other), Node errno code (EBUSY / EPERM / EACCES / ENOTEMPTY ...), a redacted detail (no paths, user names or ids; 200 chars), retry (Windows: locked leftover .next tries; macOS: 1 when a staging the Mac slept through ran again), slept_ms (macOS: sleep during the staging), stage_ms and bytes, per version and share",
        how: "otel.logs query over events (message = 'desktop.update.swap_stage', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by update_channel/to_version/outcome/reason/step/errno, with stage_ms percentiles and retry > 0 share; failed rows' detail read for the top (reason, step, errno) groups",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.window.recovery",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Raft Desktop renderer freeze and crash recovery telemetry from main-process windowRecovery: window_unresponsive, window_responsive (with unresponsive_duration_ms), render_process_gone (closed reason + exit_code, surface main_window/server_view) and child_process_gone (GPU/utility/other helper process exits, closed process_type + reason + exit_code), the two process-gone kinds with the last desktop.memory totals (last_*_working_set_mb, last_sample_uptime_min) and uptime_min, by app_version, platform, and arch",
        how: "otel.logs query over events (message = 'desktop.window.recovery', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') grouped by event_kind/surface/process_type/reason/exit_code/platform/arch/app_version, percentiles of unresponsive_duration_ms and of last_total_working_set_mb / uptime_min on process-gone rows, summing suppressed_count",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "desktop.memory",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "Raft Desktop per-process memory (startup sample ~60 s after launch, then every 10 min): process count, working set and private MB per process kind (browser/renderer/gpu/utility/other), the main window page process, and the page's V8 heap and Blink allocator sizes, with what is open (window_count, browser_page_count, server_view_count) and what the page shows (route_kind, active_surface, message_count, dom_node_count, iframe_count), to tell which part grows over a long session and with what",
        how: "otel.logs query over events (message = 'desktop.memory', service.name = 'slock-web', attrs.clientPlatform = 'desktop_app') bucketed by uptime_min and grouped by os/appVersion, percentiles of page_os_private_mb, page_js_heap_used_mb, page_blink_allocated_mb, gpu_working_set_mb",
        whoRuns: "AndyLok",
        runbook: "docs/observability/reading-telemetry.md",
      },
    ],
  },
  {
    family: "server.db.query",
    privacyTier: "fleet-detection",
    entityFilterableDimensions: [],
    consumers: [
      {
        what: "G2 15-second-knee query-failure battery and DB-failure incident triage (e.g. /api/channels/inbox 500s)",
        how: "trace_events_v2 query over server.db.query span_facts and db.query.* events grouped by db_system/query_name/phase/sqlstate/timeout_bucket/retryable",
        whoRuns: "Leiysky",
        runbook: "docs/observability/raft-tracing-v2-event-rows.md query-proof section",
      },
    ],
  },
] as const satisfies readonly TraceFamilyRegistration[];

export function traceFamilyRegistration(family: TraceFamilyName): TraceFamilyRegistration {
  const registration = TRACE_FAMILY_REGISTRY.find((entry) => entry.family === family);
  if (!registration) throw new Error(`Missing trace family registration: ${family}`);
  return registration;
}

export class InvalidTraceEntityDimensionError extends Error {
  readonly code = "invalid-dimension" as const;

  constructor(readonly family: TraceFamilyName, readonly dimension: string) {
    super("invalid-dimension: not entity-filterable; use producer_fact_id or a bisect-tier family");
    this.name = "InvalidTraceEntityDimensionError";
  }
}

/** Reader/query gate: an undeclared entity filter is invalid, never an empty result. */
export function assertTraceFamilyEntityFilterable(
  family: TraceFamilyName,
  dimension: string,
): asserts dimension is TraceEntityFilterableDimension {
  const registration = traceFamilyRegistration(family);
  if (!(registration.entityFilterableDimensions as readonly string[]).includes(dimension)) {
    throw new InvalidTraceEntityDimensionError(family, dimension);
  }
}
