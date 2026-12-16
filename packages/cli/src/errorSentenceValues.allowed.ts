// The values an error's sentence or next step interpolates as they are, file by file, each with the class that says why
// it holds no line break. errorSentenceValues.structure.test.ts reads this list and fails for an interpolation that is
// neither safe by its shape nor listed here, and for an entry no template uses any more. An entry is the expression's
// exact source text; `×n` when it stands n times in the file's error templates. The same text under two classes is two
// different values at different lines.
//
// A command line built with formatHint is not folded by it (it quotes its arguments): it is listed under the class of
// what goes into it (O when that is only literals and one-line arguments).
//
// Before adding an entry, check what the value is. If someone else can choose it (a file's name, a path from the env or
// the disk, a value of a state file, of an App, of the Server), it does not belong here: wrap it (core/outsideText.ts).

/** Why a value holds no line break. */
export const ERROR_VALUE_CLASSES = {
  A: "an argument of the command line that is one line (core/command.ts refuses a line break in it at parsing), as given or trimmed, parsed, or rebuilt from it",
  N: "a number, or one of a closed set of words (an enum checked before this line, a literal chosen by a condition, the runtime's own error code such as ENOENT)",
  O: "Raft's own text: built only from literals, constants, and values of the classes A and N (a flag's name, a command line it composes, a fixed sentence)",
  G: "an outside value that passed a check before this line that no line break passes (an anchored pattern, a UUID, the name rule of a manifest, raftHoldsLineBreak)",
  F: "folded before it gets here: the function it comes from ends in one of the folds, or the value was folded where it was read",
  S: "an OutsideSentence or OutsideValue, inside an `outside` template: the tag keeps its places",
  W: "the sentence or next step of the error this one wraps and sets as `cause`: the envelope reads the places of its outside values through the cause",
  E: "in a plain Error (not a CliError) whose text is printed only through exceptionText or outsideOneLine where it becomes a CliError, or by the handler of unexpected errors (later lines behind the gutter)",
  T: "a field of a typed error (IntegrationV1Error) whose text is printed by its own formatter, which folds the sentence and the next step (formatIntegrationErrorV1)",
  I: "not printed as an error: a text that is only tested against a pattern, stored, or thrown at registration by a mistake in the code",
} as const;

export const ALLOWED_ERROR_VALUES: Record<string, Partial<Record<keyof typeof ERROR_VALUE_CLASSES, readonly string[]>>> = {
  "agentApiPath.ts": {
    // message: the shared raw client's own transport sentence ("Agent API <route> transport request failed").
    O: ["message", "routeKey ×2"],
  },
  "apps/reminder/ack.ts": {
    A: ["flagRevision", "id ×5", "parsed.revision", "revision ×3", "revision ? ` revision ${revision}` : \"\"", "selector.id ×3"],
    S: ["identity"],
  },
  "apps/reminder/log.ts": {
    A: ["JSON.stringify(raw)"],
  },
  "apps/reminder/sealGuard.ts": {
    O: ["operation"],
    S: ["revision"],
  },
  "auth/env.ts": {
    E: ["(err as Error).message ×3", "env.RAFT_PROFILE", "env.SLOCK_PROFILE", "envName ×2", "filePath ×5", "profileSlug", "slug"],
  },
  "auth/managedTransport.ts": {
    E: ["path.join(expectedDir, \"raft.cmd\")", "wrapperPath"],
  },
  "ax/commandGuidance.ts": {
    I: ["commandName", "lines"],
  },
  "client.ts": {
    F: ["describeFetchFailure(objectUrl, cause, Boolean(dispatcher))"],
  },
  "commands/_target.ts": {
    A: ["parsed.suffix ?? \"\"", "rawKind", "target ×4"],
    N: ["kind", "parsed.peerKind"],
  },
  "commands/action/prepare.ts": {
    O: ["formatHint(RAFT_HINTS.messageReply({ target: \"dm:@<person>\" }))"],
  },
  "commands/action/view.ts": {
    A: ["messageId || \"<id>\""],
  },
  "commands/action/withdraw.ts": {
    A: ["handledBy", "messageId"],
  },
  "commands/agent/_format.ts": {
    S: ["credentialPath ×3", "id ×3", "key ×2", "keyMidSentence", "logout ×2", "userRevokes ×3"],
  },
  "commands/agent/bridge.ts": {
    N: ["idleTimeoutMs"],
    O: ["label"],
    E: ["message ×2"],
    I: ["(err.cause as Error | undefined)?.message ?? \"\"", "err.message", "err.name"],
  },
  "commands/agent/list.ts": {
    A: ["server"],
  },
  "commands/agent/login.ts": {
    A: ["asked.agent ? ` --agent ${asked.agent}` : \"\"", "asked.server ×2", "options.agent ×2", "options.server ×2", "paths.profileSlug ×3"],
    O: ["agentTokenStdinGuidance ×2", "pickAgentHint(serverUrl).replace(/^L/, \"l\")", "what", "where"],
    G: ["credential.agentId"],
    F: ["agentName", "heldBy", "newKey ×3", "startCommandLine(options, paths)"],
  },
  "commands/agent/loginClaim.ts": {
    S: ["revoked ×3"],
  },
  "commands/agent/logout.ts": {
    F: ["logoutCommandLine(\"<slug>\")"],
  },
  "commands/agent/stateHistory.ts": {
    A: ["value", "value || \"nothing\""],
    O: ["flag ×3"],
  },
  "commands/app/config.ts": {
    A: ["entry", "key ×4", "raw ×2"],
  },
  "commands/artifact/_images.ts": {
    O: ["again"],
  },
  "commands/artifact/_pushContinuation.ts": {
    F: ["target ×2"],
  },
  "commands/artifact/_shared.ts": {
    A: ["raw"],
    G: ["error.serverCode"],
    F: ["given.slice(declared).map((word) => oneLineValue(String(word))).join(\" \")"],
  },
  "commands/artifact/comment.ts": {
    O: ["commandLineOf(args) ?? sameCommand(artifact, opts)"],
  },
  "commands/artifact/download.ts": {
    A: ["artifact ×2"],
  },
  "commands/artifact/manage.ts": {
    A: ["artifact", "raw"],
    O: ["homes ×2"],
  },
  "commands/artifact/publish.ts": {
    A: ["dir ×5", "dmTarget", "name ×4"],
    N: ["state.version"],
  },
  "commands/artifact/pull.ts": {
    S: ["dirNamed ×4", "elsewhere ×4"],
  },
  "commands/artifact/resolve.ts": {
    O: ["formatHint(RAFT_HINTS.artifactComments({ artifact, all: true }))"],
  },
  "commands/artifact/review.ts": {
    O: ["command ×2", "example(sameCommand(artifact, opts)) ×2", "lastTry(error)", "wait || \"Run\""],
  },
  "commands/attachment/upload.ts": {
    A: ["opts.path ×2", "target"],
  },
  "commands/auth/whoami.ts": {
    W: ["failure?.message ?? \"no response\""],
  },
  "commands/channel/add-member.ts": {
    A: ["target"],
  },
  "commands/channel/info.ts": {
    A: ["input"],
  },
  "commands/channel/leave.ts": {
    A: ["target", "target.trim() ×2"],
  },
  "commands/channel/members.ts": {
    N: ["min > 0 ? ` of at least ${min}` : \"\""],
    O: ["flag"],
  },
  "commands/channel/mute.ts": {
    A: ["target"],
  },
  "commands/channel/remove-member.ts": {
    A: ["target"],
  },
  "commands/channel/set-role.ts": {
    A: ["channelRef ×3", "user ? `--user @${user}` : `--agent @${agent}`"],
  },
  "commands/channel/update.ts": {
    A: ["dmTarget ×2", "listTarget", "target"],
    O: ["setCmd"],
  },
  "commands/context/_shared.ts": {
    A: ["raw"],
    N: ["kind", "max !== undefined ? `from ${min} to ${max}` : `of at least ${min}`"],
    O: ["name"],
  },
  "commands/continuation/continue.ts": {
    A: ["choice", "id"],
  },
  "commands/focus/focus.ts": {
    A: ["opts.peerKind"],
    O: ["formatHint(RAFT_HINTS.focus(\"dm:@name\"))", "formatHint(RAFT_HINTS.focusList()) ×3"],
  },
  "commands/freshness/_taskHold.ts": {
    O: ["HELD[action].heldAction"],
  },
  "commands/inbox/_appChoices.ts": {
    A: ["JSON.stringify(target) ×2"],
    N: ["verb ×4"],
  },
  "commands/inbox/check.ts": {
    A: ["raw ×2"],
  },
  "commands/inbox/read.ts": {
    A: ["opts.limit"],
    O: ["formatHint(RAFT_HINTS.inboxList()) ×2"],
  },
  "commands/integration/_session.ts": {
    O: ["label ×3"],
    F: ["baseMessage", "serviceErrorSuffix(input.serviceError)"],
  },
  "commands/integration/_stdoutFile.ts": {
    O: ["why ×2"],
  },
  "commands/integration/actionV1.ts": {
    N: ["binding.from"],
    G: ["field", "name ×4"],
  },
  "commands/integration/app.ts": {
    A: ["filePath"],
    O: ["flag"],
  },
  "commands/integration/childEnvContract.ts": {
    N: ["index + 1"],
    O: ["field"],
    G: ["expiresAt", "name ×4"],
  },
  "commands/integration/env.ts": {
    A: ["serviceQuery"],
  },
  "commands/integration/exec.ts": {
    A: ["actionName ×5", "serviceQuery"],
    N: ["code", "status"],
    O: ["error.reason"],
    F: ["publisher ×2"],
  },
  "commands/integration/invocationStoreV1.ts": {
    N: ["field"],
  },
  "commands/integration/invoke.ts": {
    A: ["action", "actionName ×3", "serviceQuery"],
    N: ["declaredLength", "diagnostics.causeClass", "input.maxBytes ×2", "process.platform", "status ×2", "structuredType", "this.limit", "written ?? \"undefined\""],
    O: ["disallowed.join(\", \")", "input.action", "input.service ×2", "label ×5", "operation"],
    G: ["action ×2", "action.name ×2", "diagnostics.url", "key ×6", "label ×2", "name ×8", "readbackName", "readbackUnknown", "types.join(\" or \")", "unknown", "value"],
    F: ["actionCommandLine(\"exec\", input.service.clientId, name, commandOpts)", "actionCommandLine(\"invoke\", input.service.clientId, name, commandOpts)", "block ×2", "causeSuffix", "code ? ` ${code}` : \"\"", "listActions ×3"],
    S: ["actionCardMessageId", "error.descriptor.message", "requestId ×2"],
    E: ["dirPath", "filePath"],
  },
  "commands/integration/invokeV1.ts": {
    A: ["input.action"],
    G: ["invocation.invocationId ×2", "retryAfter ? ` after Retry-After ${retryAfter}` : \"\""],
    T: ["assertionResult.failedPointer ?? \"/\"", "inputFailure.path ?? \"/\"", "outputFailure.path ?? \"/\""],
  },
  "commands/integration/manifestRoute.ts": {
    N: ["status ×2", "subject ×4"],
    // what: literals around the folded resolved address.
    F: ["what"],
  },
  "commands/integration/privateSecretSink.ts": {
    O: ["retention"],
    E: ["filePath"],
  },
  "commands/integration/readiness.ts": {
    G: ["schemaPath"],
    F: ["listActionsCommand(service)", "retryAfter"],
  },
  "commands/integration/releaseNotes.ts": {
    A: ["path"],
    O: ["flag", "list"],
  },
  "commands/knowledge/context.ts": {
    O: ["contextGuidance(field)", "intent.error", "reason.error"],
  },
  "commands/knowledge/get.ts": {
    O: ["formatManualIndexCommand()"],
  },
  "commands/knowledge/offlineRecovery.ts": {
    O: ["asked", "followPage", "followPage.charAt(0).toUpperCase()", "followPage.slice(1)"],
    W: ["failure.suggestedNextAction"],
  },
  "commands/knowledge/search.ts": {
    O: ["formatManualIndexCommand()"],
  },
  "commands/mention/execute.ts": {
    A: ["id"],
    N: ["action"],
    S: ["failure"],
  },
  "commands/mention/pending.ts": {
    A: ["raw ×2"],
    N: ["limit"],
  },
  "commands/message/_card.ts": {
    A: ["file ×2", "path"],
    N: ["reason", "size"],
    F: ["why.raw"],
  },
  "commands/message/_privateStateFile.ts": {
    E: ["filePath"],
  },
  "commands/message/forward.ts": {
    N: ["sentCount", "total"],
    O: ["forwardCommandLine(messages, targets, mentionFlags, `@${mentions[0]!.name} why this matters to you`)", "forwardCommandLine(messages, targets, mentionFlags, note !== undefined ? \"<the same note>\" : undefined)"],
  },
  "commands/message/read.ts": {
    A: ["raw"],
    O: ["name"],
  },
  "commands/message/resolve.ts": {
    A: ["id"],
  },
  "commands/message/search.ts": {
    A: ["opts.sort", "raw ×2"],
    O: ["name ×4"],
  },
  "commands/message/send.ts": {
    A: ["JSON.stringify(target ?? \"<target>\")", "mention.name", "target"],
    N: ["entry", "entry + 1", "seconds"],
    O: ["again", "problem"],
    F: ["command"],
  },
  "commands/message/updateCard.ts": {
    A: ["shellQuoteArg(loaded.file)"],
    N: ["wait"],
    O: ["command({ expectedRevision: current })", "keyedRerun"],
  },
  "commands/proc/_client.ts": {
    A: ["JSON.stringify(String(name ?? \"\"))"],
    O: ["usage"],
  },
  "commands/proc/logs.ts": {
    A: ["JSON.stringify(value)"],
  },
  "commands/proc/start.ts": {
    A: ["JSON.stringify(opts.restart)"],
  },
  "commands/profile/update.ts": {
    A: ["avatarFile ×2"],
  },
  "commands/reminder/_app.ts": {
    A: ["JSON.stringify(channel)", "messageId ×2"],
    G: ["address"],
    W: ["error.message"],
  },
  "commands/reminder/_resolve.ts": {
    A: ["trimmed ×2"],
    N: ["scope"],
  },
  "commands/reminder/_triggerApp.ts": {
    A: ["JSON.stringify(key) ×2"],
    O: ["action", "nothingDone"],
  },
  "commands/reminder/list.ts": {
    A: ["s"],
    O: ["Object.keys(APP_STATUS).join(\"|\")"],
  },
  "commands/reminder/schedule.ts": {
    A: ["opts.delaySeconds", "timezone ×2"],
  },
  "commands/reminder/trigger.ts": {
    A: ["JSON.stringify(channel) ×2", "JSON.stringify(raw) ×2"],
    N: ["Buffer.byteLength(body, \"utf8\")"],
  },
  "commands/server/info.ts": {
    O: ["name ×2"],
  },
  "commands/task/_taskAddress.ts": {
    A: ["parsed.ref", "raw ×2", "rawRef", "refTarget", "target"],
  },
  "commands/task/assign.ts": {
    A: ["flagAssignee", "opts.expectedRevision", "positionalAssignee"],
    O: ["refusal.message"],
  },
  "commands/task/claim.ts": {
    A: ["raw"],
    S: ["former ?? outside`@${outsideOneLine(r.conflict.currentAssignee.name)}`", "holder", "label"],
  },
  "commands/task/history.ts": {
    A: ["raw"],
  },
  "commands/task/receipt.ts": {
    A: ["opts.number"],
    O: ["flag"],
  },
  "commands/task/reply.ts": {
    A: ["mention.name"],
  },
  "commands/task/show.ts": {
    A: ["raw"],
    N: ["taskNumber ×4"],
  },
  "commands/task/unassign.ts": {
    A: ["opts.expectedRevision"],
  },
  "commands/task/update.ts": {
    A: ["raw ×2"],
    O: ["refusal.message"],
  },
  "commands/task/view.ts": {
    A: ["opts.limit"],
  },
  "commands/thread/unfollow.ts": {
    A: ["opts.target.trim()"],
  },
  "commands/user/info.ts": {
    O: ["name ×2"],
  },
  "core/apiFailure.ts": {
    N: ["limit", "retryAfterSeconds", "windowSeconds"],
    O: ["again", "wait ×2"],
  },
  "core/command.ts": {
    O: ["helpPointer(command, hidden) ×2", "named ×2"],
    I: ["JSON.stringify(spelled)", "command.spec.name"],
  },
  "core/outsideText.ts": {
    O: ["separator"],
    S: ["joined", "part ×2"],
  },
  "core/primaryUnavailable.ts": {
    N: ["tried"],
  },
  "program.ts": {
    O: ["helpTarget ×5", "subcommands", "suggestion"],
  },
  "state/agentLedger.ts": {
    I: ["Date.now()", "String(code)"],
  },
};
