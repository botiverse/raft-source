# Agent hosts (RFC 060)

The daemon core drives every agent lifecycle call (start, stop, deliver, probe,
interrupt, app-inbox notice, running/session/launch queries) through one
`AgentLifecycleHost`. With the OAR host on (the default) that is
`AgentHostRouter`, with two hosts behind it:

- **Legacy host:** `AgentProcessManager` plus `drivers/`. Unchanged, except #136 delivery custody (ack on take, hold frames; [contract](../../../../docs/contracts/agent-delivery-hold.md)).
- **OAR host:** `OarAgentHost`, which runs an agent on an OAR `Session`
  (`@botiverse/oar`). OAR owns the process, the record stream, turn
  boundaries and typed control results; this host owns Raft's part around
  them. It never sees a `ParsedEvent`.

Workspace, skills, diagnostics and runtime-profile calls still go to the
process manager. The process manager is still imported only by `core.ts`
(`scripts/ci/check-daemon-runtime-boundaries.ts`); the OAR host reaches what
it shares with it through narrow callbacks that `core.ts` wires
(`OarAgentHostDeps`), and the legacy driver's launch preparation through
`drivers/index` (`prepareGrokLaunch`, `prepareCodexLaunch`).

Runtimes on the OAR host: **grok**, and the OAR-only **qwen** (Qwen Code),
**qoder** (Qoder), **dsh** (DeepSeek Harness), **bottega** (Bottega), **muse** (Muse Code), **devin** (Devin CLI) and **minimax-code** (MiniMax Code). The OAR-only runtimes have no legacy driver: their driver
shell (`drivers/oarOnly.ts`, `oarOnly: true`) gives detection, OAR model
listing and the standing prompt, and never spawns. The router sends every
start of them to the OAR host whatever `runtimeHost` says, and a start the OAR
host cannot run (Windows, a missing CLI, an RFC 071 refusal, an unresumable
session) fails with `OarOnlyStartError` instead of reaching the legacy host.
They have no server flag: whether one can be used for a new agent or a switch
is what the Computer reports (server `runtimeAdmissionService.ts`), except
bottega (`agent_runtime_oar_bottega`), muse (`agent_runtime_oar_muse`), devin (`agent_runtime_oar_devin`) and minimax-code
(`agent_runtime_oar_minimax_code`), which the server admits only behind their default-off server flags.
**dsh** (DeepSeek Harness, OAR `dshRuntime`, 0.2.1-rc.5 or later; detection
reports it only for a `dsh` on PATH whose `--version` is a semver, so Debian's
distributed shell `/usr/bin/dsh` is not taken for it; a launch then runs what
OAR's own lookup finds, which also honours `OAR_DSH_BIN`): OAR runs one `dsh --profile acp` process per session
with its private bridge plugin. The standing prompt is its `systemPrompt`,
given on every open (OAR applies a given prompt on resume too, so
`standingPromptRefreshesOnResume` is on); the model is a `provider/model`
selector from OAR's listing (a bare name is refused); the effort is the
model's own reasoning effort, listed per model (`keepReasoningEfforts`).
Busy deliveries steer only into a session that has `steer` (OAR gives it one
only where dsh's method inventory advertises it, so its capability answer
leaves `steer` unknown): `busyDelivery: "now"`, and
the host steers only where `session.steer` exists (`launchSteers`), holding
the delivery for the turn end otherwise. No managed MCP: OAR takes stdio
session MCP servers only (no HTTP, `env` or `headers`) and declares
`mcpServerCredentials` refused. No images, no
session names, no tool denial from Raft. DeepSeek credentials are dsh's own
(a key saved in dsh's settings, in a mode-600 `$DSH_HOME/.credentials.yaml`,
ranks above `DEEPSEEK_API_KEY` in the environment): Raft neither reads nor
signs them in. Session-log upload is off (`sessionLogUpload: "off"`, OAR
0.128, on every open and resume): dsh's bundled `session-log-deepseek` plugin
would otherwise attach the session's transcript to its requests to DeepSeek;
OAR confirms it is off before any request, or the open fails. Sub-agents: in `RUNTIMES_WITH_SUBAGENTS` (OAR projects dsh's
native child agents as `task_started`/`task_ended` with `childSessionId` and
`nested` attribution; `canStopSubagentsOf` stays false because dsh's `stopTask`
stops only background shell jobs). Compaction: reported
(`installedSessionCapabilities().compactionEvents` is `{ started: true, ended: true }`).

**bottega** (Bottega, OAR `bottegaRuntime` from 0.141, #oar-raft:#79; OAR's
own notes are its `docs/runtimes/bottega.md`). OAR's floor is bottega 0.3.0;
Raft's is 0.3.9 (`RAFT_BOTTEGA_MINIMUM_VERSION`, `raftRuntimeFloor.ts`): older
bottega cannot read Raft's wake and inbox format (RFC 081 D16: 0.3.6 misses the inbox rows, 0.3.7 the reminder and app rows, 0.3.8 the stdout of a send held as a draft), a host
requirement OAR leaves to its host. `withRaftRuntimeFloor` turns an executable
bottega OAR reports below 0.3.9 into OAR's own `version_unsupported` wherever
the daemon reads the installation (detection, launch, the card's status); a
bundled copy (versionless, pinned by the lockfile) or an unreadable version
passes as OAR says. Detection
reports a `bottega` on PATH whose `--version` is a semver; a launch
runs what OAR's lookup finds (`OAR_BOTTEGA_BIN`, the optional
`@botiverse/bottega` package where the daemon runs under Node, never on the
single-file Computer or the desktop app, PATH, then npm's global bin; so
those two need a global install, which the Computer card's Install runs:
`bottega` is a status-only runtime-auth runtime like dsh). OAR runs one `bottega serve` process per session. OAR refuses
`systemPrompt` (bottega's own says how to read the screen its apps draw), so
the standing prompt goes as `appendSystemPrompt`, decided from that refusal
(`oarOnlyStandingPromptOption`), given on every open and applied on resume
(`standingPromptRefreshesOnResume`). The model is `provider/model` from
`bottega models --json --stale` (a bare name is refused; `default` passes no
model); the effort is bottega's thinking level listed per model, `off` and
`minimal` included (`keepReasoningEfforts`). Busy deliveries steer
(`steer: true`). No managed MCP (`mcpTransports: []`, `mcpServers` refused),
no images, no sub-agents (`taskEventTypes: []`), no compaction events.
**Raft never reclaims its context**: bottega repaints its own screen from its
apps and OAR declares `manualCompaction` unsupported, and bottega is in
neither `WAKE_RECYCLE_ENABLED_RUNTIMES` (cold and warm wake recycle) nor
`TURN_END_COMPACTION_OAR_ROLLOUT_RUNTIMES` (stdrc, #oar-raft:#79;
`bottegaContextReclamation.test.ts`). Every delivery carries
`origin: { kind: "notification", source: "raft" }`, which bottega takes as an
event that turns on its Raft app (it needs `raft` on the session PATH, which
the CLI transport gives). A preset provider's context size
(`runtimeConfig.context`) is written to the agent's BOTTEGA_HOME as
`defaults.context` (`bottegaProviderHome.ts`); the daemon advertises
`DAEMON_CAPABILITY_BOTTEGA_CONTEXT_V1` for it, and the server saves a new or
changed size only for an agent on a Computer that does (an older one drops the
field; `bottegaContextGate.ts`). Not on Windows (OAR has not verified it there).

**muse** (Meta Muse Code, OAR `museRuntime` from 0.147, #oar-raft:#102).
Detection and launch both use OAR's own installation probe (`OAR_MUSE_BIN`,
PATH, `MUSE_INSTALL_DIR`, `~/.local/bin/muse`). OAR runs one `muse serve`
process per session over MSP stdio. OAR refuses `systemPrompt`, so the standing
prompt goes as `appendSystemPrompt` (mapped to MSP `config.developerPrompt`,
applied on resume too). Supports steering, images, sub-agents, streamable HTTP
managed MCP, live model listing with per-model reasoning efforts, and web
device-code login/logout (`DAEMON_CAPABILITY_RUNTIME_AUTH_MUSE`, forwarding
local `account.trainingOptIn` without hiding the always-visible Meta training
notice). Compaction events and `manualCompaction` remain undeclared until
verified on a real Meta account, so context reclamation stays off (not in
`WAKE_RECYCLE_ENABLED_RUNTIMES` or `TURN_END_COMPACTION_OAR_ROLLOUT_RUNTIMES`).
Not on Windows yet.

**devin** (Devin CLI, OAR `devinRuntime`, #oar-raft:#105). Detection and launch
both use OAR's own installation probe (`OAR_DEVIN_BIN`, PATH,
`~/.local/bin/devin`). OAR runs one `devin acp` process per session over stdio.
OAR refuses both `systemPrompt` and `appendSystemPrompt`, so the standing prompt
is prepended to the first input (`standingPromptInFirstInput: true`) and resume
updates go through `standingPromptRefresh`. Launch sets
`endTurnProcessesOnAbort: true` so OAR stops hosted turn terminals on cancel.
Supports native mid-turn steering (when `cognition.ai/midTurnPrompts` is
advertised), live model listing, macOS/Linux Install (`curl -fsSL https://cli.devin.ai/install.sh | bash`),
update checks (no `upgrade`), and read-only `devin auth status` on the Computer
card (no web sign-in/sign-out: users run `devin auth login` locally or set
`WINDSURF_API_KEY`; `$XDG_DATA_HOME/devin/credentials.toml` is watched for
shared credential changes). OAR refuses `mcpServerCredentials`, so managed MCP
is not attached. No subagent events, compaction events, or per-turn token totals
yet; context reclamation stays off. Not on Windows yet.

**minimax-code** (MiniMax Code, OAR 0.150 community runtime `createMiniMaxCodeRuntime`
from `@botiverse/oar/community/minimax-code`, #oar-raft:#116). Detection and launch
both use OAR's own installation probe (`OAR_MINIMAX_CODE_BIN`, PATH, then
`$MCODE_INSTALL_DIR/bin/mcode` or `~/.minimax-code/bin/mcode`; `mcode acp --help`
must identify itself). OAR runs one `mcode acp` process per session over stdio.
OAR refuses `systemPrompt`, so the standing prompt goes as `appendSystemPrompt`
(`--append-system-prompt-file`), which a resume applies at once. OAR declares
`steer: false`, so busy input waits for the turn end (`after_turn`). Permissions:
OAR answers every ACP permission request with the broadest allow, and MiniMax Code
does not restrict file access by itself, so an agent has full access (there is no
other mode). Web sign-in is OAR's device-code `mcode login --no-browser --region
global|cn` (`DAEMON_CAPABILITY_RUNTIME_AUTH_MINIMAX_CODE`; the person picks MiniMax
Global, preselected, or China); there is no sign-out and no status query (the card
reads `unknown` once installed), and no credential file is watched. OAR 0.150 has
no `listModels` for it: the model form offers "default" or a typed model id. OAR
refuses `mcpServerCredentials`, so managed MCP is not attached. No subagent events,
compaction events, per-turn token totals, update checks or Upgrade; context
reclamation stays off. Install is OAR's npm plan (`npm install -g @minimax-ai/code`).
Not on Windows yet.

**antigravity** has an OAR launch (`oarAntigravityLaunch.ts`) behind
`agent_runtime_oar_antigravity` (#oar-raft:#2; the flag only routes it, new
Antigravity agents can be created whether it is on or off): `agy acp` as one session across
turns, on the user's own `agy` login, which OAR neither signs in nor reports. It
reuses the driver's environment and its managed MCP file in the workspace
(`.agents/mcp_config.json`), never ACP, where `agy` would store the entry
(see [Managed MCP](#managed-mcp)). An
agent whose session id came from the driver: `agy` doesn't list it, so OAR
refuses the resume (`ResumeCwdError` `not_listed`, OAR 0.108+) and the start
opens a new OAR session instead (`newSessionOnResumeNotListed`;
`daemon.agent.oar.resume_elsewhere_new_session` with `resume_cwd_reason`, an
Activity Log `system` row `ANTIGRAVITY_SESSION_NOT_LISTED_TEXT`). So does a
session `agy` lists under another folder (`other_cwd`: the workspace folder
changed on this Computer; `newSessionOnResumeConfirmedElsewhere`,
`ANTIGRAVITY_SESSION_ELSEWHERE_TEXT`, #proj-raft-computer:#151); an unconfirmed
read (`listing_unavailable`, `cwd_unreported`) or no reason is handed back. Before
the resume, OAR pages `session/list` with 30 s per page; behind the server flag
`oar_antigravity_list_timeout_trial_v0` (`AgentConfig.oarAntigravityListTimeoutTrial`,
default off, read at each open) half the Antigravity agents, by agent id
(sha256's first byte even: `treatment`), resume with 60 s per page
(`resumeCwdPageTimeoutMs: 60000`); the `control` passes nothing. A fresh open,
a retry as a fresh session and every other runtime never get it (OAR refuses it
elsewhere). While the flag is on, `daemon.agent.oar.started` / `.fallback` of a
start that began as an Antigravity resume carry `list_timeout_cohort`
(`treatment` | `control`; absent when off), so fallbacks per eligible resume
and open time compare between the arms (`open_list_ms`,
`open_list_timeout_ms`; after a retry as a fresh session the refused resume's
are `first_open_list_ms` etc., and `launch_ms` counts the fresh start only). A
start that fails before its open (prepare, the outcome gate) has no cohort;
both arms lose those alike. The flag is read from the start's features (a live
`server:features` answer included); an in-place restart keeps the features of
the start it replaces until the Server's next start. A model agy
no longer offers (OAR `ModelConfirmationError` with a non-empty catalog that does not name
it: it left the account or was renamed) fails the start here as
`model_unsupported`, naming the models agy's catalog offers
(`modelConfirmationFailure`), never the driver: it would pass the same model,
and nothing picks another one for the person. A confirmation failure without a
catalog, with an empty catalog (signed out, network issue, or older CLI with no
ACP model option: #proj-runtime:#109), or with one that still names the model,
falls back as before (#oar-raft:#25, where
the model became required; a stored `default` still leaves it to agy). Any other cwd
refusal, or another open failure, falls back to the driver (`daemon.agent.oar.fallback`; a
`ModelConfirmationError` adds `model_catalog_state`: `absent`, `empty`, `names_model` or
`excludes_model`; the field never carries the model ids; an OAR
`UnsupportedOptionError` adds `refused_option` and, for a cwd refusal, `resume_cwd_reason`). That fallback passes the same model (verbatim) and effort
as agy's own `--model` / `--effort`, as this launch does (except an effort the
Computer's last model list shows the model doesn't offer, which agy would refuse:
`antigravityLegacyEffort`, #oar-raft:#35), with
`--output-format stream-json`, so the start is ready at agy's `init` event
rather than at the turn's answer. Run on a real `agy` 1.5.2 with a fake model (no account):
opens, standing prompt in the request, workspace MCP connects, steer, resume.
Not run with a real `agy` login yet.

**codex access** (task #113, `oarCodexAccess.ts`, capability `codex-access:v1`):
`runtimeConfig.codexAccess` absent is All Access (OAR's own
`sandbox_mode="danger-full-access"`, approvals never). `auto` adds launchArgs
`-c sandbox_mode="workspace-write"`, network on and writable roots for only
this agent's own Raft CLI folders (each created and checked against links;
never the workspace's own `.git`), after OAR's own `-c` (Codex keeps the last
value), and moves package caches into the workspace; on
Linux it refuses a Computer whose bubblewrap can't get a user namespace, and on
Windows always. `inherit` sets OAR's `SessionOptions.nativePermissions:
"inherit"` (OAR 0.131.0; `OAR_CODEX_NATIVE_PERMISSIONS_SUPPORTED`): no sandbox
or approval override, so Codex follows its own config layers, and approval
requests are declined (no one is asked).
Neither runs `raft proc` (`procRuntimeAccess.ts`), and the agent's jobs from
before are stopped when it starts or gets a config in either mode. Codex
resumes a thread with its saved sandbox, so a launch never resumes a thread
created under another mode, or one whose mode (Inherit: and the hash of every
config layer: system, CODEX_HOME, project `.codex`, requirements, rules)
the daemon's record can't prove (`codexThreadAccess.ts`, fails closed). Never
`OAR_CODEX_SANDBOX`: OAR reads it process-wide.

Inherit is convenience, not a restriction: the hash only decides resume or
fresh. If the agent's `CODEX_HOME` or a `.codex` folder is somewhere its own
sandbox lets it write, it can edit that config and get the new rules at its
next start (no worse than All Access, the default; never describe Inherit as
rules the agent cannot change). Not hashed: macOS managed preferences (MDM), a
cloud `config_server`, and on Windows Codex's own system config folder (the hash
probes only `/etc/codex`).

**codex** has an OAR launch (`oarCodexLaunch.ts`), used wherever the Computer
advertises `runtime-host:oar:codex` (its flag `agent_runtime_oar_codex` is
retired, #raft-architecture:#32; #wg-ax:#3). It reuses the driver's preparation: the
resolved executable, the app-server environment (without the driver's managed
MCP token variable; Windows included: where the driver runs an npm install's
`codex.js` through a node host, OAR gets the `.cmd` shim it came from, only
when OAR runs that shim's script itself without cmd.exe (an npm or pnpm shim:
the shim's own `node.exe`, else `node` on PATH); otherwise the start falls back.
On Windows the environment overlay matches names in any case, so the daemon's
`Path` is not removed under the launch's `PATH`), the managed MCP server as `mcpServers`
([Managed MCP](#managed-mcp)), the standing prompt as
`appendSystemPrompt` on every open (never `systemPrompt`, which replaces
Codex's base prompt), and an explicit service tier (`priority` or `default`,
the ids Codex reports back, #11175). Which install it picked is traced as the
driver traces it: `daemon.runtime.node_host_launch` with `host = 'oar'`,
`candidate_source`, `rejected_candidate_count` and `rejection_kind` (no paths;
status `error` when OAR cannot run that install and the start falls back). With a managed MCP server attached, the
first input waits until Codex reports that server started or failed, as the
driver holds its first turn, for at most 30 s (`OarLaunch.firstInputReady`,
traced as `daemon.agent.oar.first_input_ready`; a stop or Codex exiting ends
the wait). The thread name is not passed yet; since OAR 0.87.2 an older
app-server without `thread/name/set` no longer fails the open (OAR records a
`thread/name/set/error` frame, as the driver ignores the failure). There is no
Codex version floor: a Codex with no `serviceTier` in the open reply, or no
`thread/settings/updated` on a resume that changes effort, fails the open and
the start falls back to the legacy host. Since OAR 0.87.2
the app-server starts in the session's `cwd`, the agent's workspace, as the
driver's does; OAR fails the open when that directory does not exist.

**cursor** has an OAR launch (`oarCursorLaunch.ts`, #oar-raft:#10) behind
`agent_runtime_oar_cursor` (server-scoped, default off), only from a Computer
that advertises `runtime-host:oar:cursor`
(`DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CURSOR`: Linux, Node 22.13 or newer, and
`@cursor/sdk` resolves beside the daemon, or a Linux x64/arm64 single-file SEA
build; `cursorSdkAdvertised` in `oarLoader.ts`). `@cursor/sdk` (1.5.3, OAR's peer) is a
daemon dependency, so npm and Electron installs of the Computer ship it with
its native companion; the daemon never imports it. OAR 0.101 runs it **in a
Node child per session** (`execution: "subprocess"`, `envBase: "clean"`), and
in a one-shot child for each sign-in status read: the daemon's
`process.execPath` running OAR's script, which imports the SDK from the file
URL `cursorSdkModule()` resolves. OAR refuses `systemPrompt`,
`appendSystemPrompt` and `launchArgs` for Cursor.

On the single-file (SEA) Computer (#proj-runtime:#116), whose bundle aliases
`@cursor/sdk` to an empty module and has no node_modules:

- Linux only (x64, arm64). macOS and Windows SEAs keep the Cursor CLI: the
  installer refuses there before any download (`unsupported_platform`,
  "Cursor runs through the Cursor CLI on macOS and Windows", in the daemon's
  start log and trace and as Raft Code's Cursor entry), and the capability is
  not advertised.
- The capability is advertised before anything is installed
  (`cursorSdkSupportedTarget`), as for Kimi, so the server flag can route the
  first start; Cursor's claims in `ready.runtimeCapabilities` wait for the
  install to be verified (`oarRouteAvailable`, `cursorSdkAvailable` =
  `isCursorSdkReady()` on a SEA).
- Install (`runtimeNative/cursorSdk.ts`, pins `cursorSdkPins.ts` generated by
  `pnpm --filter @botiverse/raft-daemon generate:cursor-sdk-pins`): npm's own
  tarballs of `@cursor/sdk` 1.5.3, its `@cursor/sdk-linux-<arch>` companion
  and its exact pure-JS dependencies, from registry.npmjs.org then
  registry.npmmirror.com, each checked against its pinned `dist.integrity`
  before the strict tar reader unpacks it into a flat
  `<Raft home>/computer/runtimes/cursor/<version>/node_modules`; staged and
  renamed into place in one step (another daemon winning the rename is fine;
  a tree found bad before the download is verified again before it is moved
  aside, so another daemon's good tree placed meanwhile is kept and used).
  Only an OAR-routed Cursor start triggers it (`oar_launch`); nothing is
  fetched at daemon start. Backoff, free-space check, stale-staging cleanup
  and `daemon.runtime.install` traces (`runtime=cursor`,
  `install_source=npm_pinned`) as for Kimi.
- Verify: at daemon start (off the start path) and after an install, every
  file is hashed. The trust anchor is compiled in: each package's
  `manifestSha256` in the pins (the digest of the per-file manifest the strict
  reader produced from the npm tarball). The manifest written beside the tree
  only carries the per-file values; it must hash to the pinned digests before
  any file is compared, then every file must match it, executables must be
  executable, and nothing else may be in the tree.
- Loader: `cursorRuntimeOptions` gives OAR the installed entry
  (`node_modules/@cursor/sdk/dist/esm/index.js`) as a file URL and
  `childProcess: { command: "/proc/self/exe", args: ["__cursor-child"] }`
  (the kernel resolves it at each spawn to this daemon's own image, so an
  upgrade that renames the binary under a running daemon cannot leave the
  cached runtime pointing at a stale path or another build): the SEA loader routes
  `__cursor-child` to its own small asset, `cursor-child.cjs`
  (`cursorChildEntry.ts`, OAR's `runCursorChild` and nothing else), smoked by
  `verifyBundledOarHost` against a fake SDK (`verifyBundledCursorChild`). The
  child's environment and TLS (`NODE_EXTRA_CA_CERTS`) are the non-SEA ones.
  Every SEA path to `loadOarRuntime("cursor")` (which caches per id) is gated
  on the verified install first; the loader throws otherwise.
- A start before the SDK is ready fires the install and does not wait:
  `supports()` hands it to the Cursor CLI driver (`cursor_sdk_<cause>`), except
  an agent whose session is already an SDK session (the CLI would drop it),
  or a start the driver could not run because `cursor-agent` is on no
  directory of the PATH its spawn would get (`cursorCliOnSpawnPath`, looked
  up in the agent's working directory; a lookup that throws counts as
  present; the driver would crash, counted, seconds before the SDK is ready):
  that start stays here and fails with the session kept (`cursor_sdk_installing`, or
  `cursor_sdk_install_failed` / `cursor_sdk_start_failed` naming what failed,
  texts in `runtimeNative/cursorSdkText.ts`). Installing and install-failed
  starts report the spawn failure reason `runtime_install_pending`, which the
  server's wake breaker never counts (`UNCOUNTED_SPAWN_FAILURE_REASONS`), so
  messages during an install do not pause the agent; an older server drops a
  reason it does not know, so it does not count them either. With work
  waiting it is started again through the Server once the install settles
  (`agent:wake:request` `reason: "runtime_installed"`,
  `daemon.agent.oar.cursor_sdk_wake` with `outcome`): verified, it runs; failed,
  its start says what failed and the one action (uncounted) and does not wait
  again, so it is woken once per install run that ends not ready
  (`runtimeNative/cursorSdkWiring.ts`). The Server records that start under
  its own start cause, `runtime_installed_wake` (handled as an app-inbox wake). That wake is an automatic start: an
  agent paused for another reason stays paused until a person starts it. A running CLI agent is never moved:
  only its next start follows the route.
- A child that cannot load the installed SDK for a deterministic cause
  (`ERR_DLOPEN_FAILED`, a missing module, `EACCES`, ...), or three times in a
  row for any other (a slow cold start, the child killed), marks it not ready
  and blocks a new download until the tree changes or the daemon restarts
  (`reportCursorSdkStartFailure`); a session that loads ends the run.
- Shared Raft home: a running install touches its staging dir every minute,
  and another daemon removes a staging dir only after 30 minutes untouched. A
  daemon using the SDK touches its version dir at start and every 6 hours;
  another version dir is removed only at a daemon start and only after a day
  untouched.

- Standing prompt: ahead of a fresh session's first input (the cursor driver
  has no native standing prompt), as on the legacy driver.
- Environment (`cursorChildEnv`): the child starts from nothing and gets only
  the session's `env`: HOME, PATH, TMPDIR, LANG, LC_ALL, USER, LOGNAME,
  proxies and `NODE_EXTRA_CA_CERTS` from the daemon, `SHELL=/bin/sh` (the SDK's
  shell tool runs `$SHELL -lc`), then the launch's own variables from Raft's
  CLI transport (`prepareCliTransport` `launchEnv`): the agent's env vars,
  its identity, and PATH with the `raft` wrapper dir in front, so `raft`
  works as on any runtime. Daemon-only variables never reach the agent's
  tools ("the agent's tool shell does not see daemon-only environment
  variables", `oarCursorLaunch.test.ts`). OAR adds its native-companion
  variables and a marker.
- Cursor API key: `CURSOR_API_KEY` (the agent's env vars, else the daemon's)
  goes in the session's `env`; OAR takes it out of the child's environment
  and gives it to the SDK as `apiKey` over IPC, so tool shells and the
  child's `/proc/<pid>/environ` never hold it.
- Managed MCP: `mcpServers` with a bearer header ([Managed MCP](#managed-mcp)).
- User and project settings (OAR 0.113): a session loads the Cursor settings
  under the child's HOME and the agent's workspace (`settingSources:
  ["project", "user"]`: rules, skills, hooks, MCP servers), as Claude Code and
  Codex agents load theirs.
  Raft passes no `userConfiguration`; before 0.113 the SDK silently loaded
  none of them.
- Model: the Cursor CLI's `default` / `auto` are the SDK's default (no model
  given); any other id passes as is, and one the SDK does not list fails the
  open (a hand-back). No effort is passed.
- Sign-in: the SDK's own (`~/.cursor/sdk/auth.json` under the child's HOME,
  or `CURSOR_API_KEY`), separate from the Cursor CLI's. Read at the launch in
  the environment the agent's session would get (`cursorAuthEnv`: its env
  vars over the daemon's): with neither, signed out without starting a
  child; otherwise OAR's `authStatus` (a one-shot child that loads the SDK,
  reads the stored login from disk, no network, 20 s bound). Signed out: the start goes back to the driver silently
  (`cursor_sdk_signed_out`), unless the driver could not run it either
  (#proj-runtime:#118: `cursor-agent` on no directory of the PATH its spawn
  would get, `cursorCliOnSpawnPath`): then the start fails here
  (`cursor_sdk_signed_out_no_cli`, `failHere` with
  `CURSOR_SIGNED_OUT_NO_CLI_TEXT`: add `CURSOR_API_KEY` to the agent's
  Environment variables), reason `runtime_signed_out`, which the server's
  wake breaker does not count; once signed in, the next start runs here. Unreadable (`cursor_sdk_status_unknown`): back
  to the driver only when the agent has no SDK session; with one, the start
  fails (`OarLaunch` hand-back `failHere`, router stage `oar_kept_failed`) and
  the session is kept for the next start.
- Sessions: the SDK resumes only its own agent ids (`agent-<uuid>`); the CLI
  cannot resume those, nor the SDK the CLI's bare uuids
  (`runtimeHostSessionDrop`, `runtimeSpec.ts`). A start on the OAR host with a
  Cursor CLI session drops it before the launch (`session_dropped_for_spec`
  `reason: "runtime_host_changed"`); once the new session is open, the
  server forgets the old one (`agent:session:invalidate`
  `reason: "runtime_host_migration"`) and the agent's Activity Log gets a
  `system` row saying a new Cursor session started because of the move (not an
  error; `daemon.agent.oar.cursor_session_migrated`, once per old session per
  daemon). The legacy host drops an SDK session the same way (trace and
  invalidate, and an Activity Log row with the likely reason: Cursor through
  the SDK off or not available), so turning the flag off never feeds an
  `agent-` id to `cursor-agent --resume`. An
  SDK session the SDK reports gone (`SessionNotFoundError`) is not handed back
  (the driver could not resume it either): a new SDK session starts on the
  OAR host with the same start (`daemon.agent.oar.resume_failed_new_session`,
  invalidate `missing`, an Activity Log row). Any other resume failure fails
  the start and keeps the session (no invalidate).
- Child process: a crash or an out-of-memory in the SDK ends that agent's
  child only (OAR records `exited`), not the daemon; OAR ends the child's
  tree on dispose and when the daemon dies. About 120 MB RSS per child (OAR's
  measurement, SDK 1.3.1, Linux arm64).

Not run against a real Cursor account (no run through the real SDK in
subprocess mode yet, here or in OAR).

**grok** on Windows (`oarGrokLaunch.ts`, `#proj-raft-computer:#152`) advertises
`runtime-host:oar:grok:win32` (`DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK_WIN32`)
behind `agent_runtime_oar_grok_windows` (server-scoped, default off; Linux/macOS
keep `runtime-host:oar:grok` behind `agent_runtime_oar_grok`). Launch resolution
probes OAR's `installation()` first using the agent's own launch env, keeps any
native `grok.exe` on PATH verbatim, and switches to `<agent GROK_HOME>\bin\grok.exe`
only when OAR resolves an npm/pnpm `.cmd`/`.bat` wrapper for `@xai-official/grok`
and that binary is already unpacked (the same helper lets legacy `GrokDriver`
and `probeGrok` use the unpacked `grok.exe` for rollback while skipping cold
npm wrappers during inventory probes). On a cold `GROK_HOME`, OAR runs the
wrapper with its 60-second `initialize` budget and process-tree cleanup,
surfacing `GROK_WINDOWS_UNPACK_TIMEOUT_TEXT` on `initialize` timeout. Stored
Windows Grok sessions resume across legacy <-> OAR switches; permanently
unresumable sessions (`SessionNotFoundError` or `ResumeCwdError` with
`other_cwd` / `not_listed`) start a fresh Grok session while transient/unconfirmed
directory reads (`cwd_unreported` / `listing_unavailable`) keep the session.
Linux/macOS Grok keeps its existing fallback behavior unchanged.

**claude**: both hosts, the runtime inventory and the model listing find
Claude Code through OAR's installation (`readClaudeInstallation` in
`drivers/claudeLaunch.ts`: `claude` on PATH, then the native installer's
`~/.local/bin/claude`, on Windows after the registry PATH refresh), which
counts a candidate only when its `--version` reports `(Claude Code)`; a
`claude` that is something else (a symlink to Node, #oar-raft:#83) reads
`probe_failed` in the detection round (`ClaudeDriver.probeAsync`), and the
launch does not take it. A configured `runtimeConfig.command` is used as
given. There is no macOS `Claude Code URL Handler.app` fallback. Only the
synchronous paths (an older server's in-process inventory, the launch
version policy's read, the side-question fork) keep Raft's PATH lookup, as
they cannot await OAR. OAR's Claude adapter requires Claude Code `2.1.280`
or newer (which introduced the `get_status` control request used to confirm
resumed/forked session IDs; `#raft-feature-flag:#85`): `supports()` routes
known-old host CLIs directly to legacy `ClaudeDriver` with
`claude_version_unsupported` (no `daemon.agent.oar.fallback`), and
`prepareClaudeOarLaunch` re-checks the resolved binary's version (covering
boot-time pending detection, mid-run downgrades, custom `PATH`, and custom
`command`) and routes `< 2.1.280` to legacy under `stage: "oar_prelaunch_route"`
without emitting `daemon.agent.oar.fallback`.

**opencode** has an OAR launch (`oarOpencodeLaunch.ts`) routed by default on
Linux and macOS wherever the Computer advertises `runtime-host:oar:opencode`
(`DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE`, flag retired in #oar-raft:#46),
and behind `agent_runtime_oar_opencode_windows` (server-scoped, default off) on
Windows wherever the Computer advertises `runtime-host:oar:opencode:win32`
(`DAEMON_CAPABILITY_RUNTIME_HOST_OAR_OPENCODE_WIN32`, #oar-raft:#64),
so older Computers keep the driver. OAR runs `opencode acp`, one session across
turns, where the driver runs `opencode run` per turn.

- Version: OpenCode 1.x from 1.18.30, 2.x from 2.0.27, below 3 (what OAR's
  adapter was checked against): `supports()` reads the ready frame's version
  (`opencode_version_unsupported`), and the launch asks OAR for OpenCode's
  installation again (`readOpenCodeInstallation`) and declines
  (`OarLaunchDeclined`, the same reason, or `opencode_version_unknown`; none
  found fails the start, `runtime_not_found`). The launch runs that
  installation's command (OAR runs a Windows command shim's target itself),
  and its version goes to OAR as the installation's `version`, so OAR runs no
  `--version` of its own. The runtime inventory (`OpenCodeDriver.probeAsync`
  in the detection round) and the model listing take the same installation.
- Standing prompt: in Raft's own injected config (`OPENCODE_CONFIG_CONTENT`,
  the `slock` agent) with `default_agent: slock`, as the driver builds it
  (`prepareOpenCodeOarEnvironment`, the driver's `buildOpenCodeLaunchEnv`).
  Never `systemPrompt` / `appendSystemPrompt`: OAR refuses both on 2.x, and on
  1.x they need `OPENCODE_CONFIG_CONTENT` unset.
- Environment: the driver's: Raft's CLI transport, the injected config, on 2.x
  no project config and an empty config directory (no user plugins), and
  `PWD` = the workspace (2.x takes its directory from `$PWD`, #14872). 1.x
  gets `--pure` as a launch argument (`opencode acp --pure`), as the driver
  runs `opencode run --pure`.
- Managed MCP: `mcpServers` with a bearer header, always attached as the
  driver attaches it ([Managed MCP](#managed-mcp)); no longer in the config text.
- Model: OAR's `model`; `default` leaves OpenCode's. No effort.
- Resume: OpenCode's own session id in OpenCode's own store, so either host
  resumes the other's. Raft's rule stands: never across OpenCode major lines
  (`decideOpenCodeSessionResume` and the driver's record file
  `<raft home>/opencode-sessions/<agent>.json`); a session the rule refuses is
  declined (`opencode_session_refused:<reason>`) and the driver shows its
  refusal. Except on 2.x for a 1.x or unrecorded session (`major_mismatch`,
  `unrecorded`; mostly a session from before an upgrade): it goes to OAR,
  which resumes it only if 2.x's own `session/list` names it, and otherwise
  refuses it (`ResumeCwdError` `not_listed`), which starts a new session as
  below. A session this host opens is recorded the same way before its first
  input (`OarLaunch.sessionOpened`; a failed write disposes it and hands the
  start back, `open_failed:session_record`). Any open failure hands the start
  back on the same session, never a new empty session, except one: on 2.x a
  resume OAR refuses on `cwd` (`ResumeCwdError`, an `UnsupportedOptionError`:
  the session lives in another directory, as 2.x sessions made before #14872
  in the daemon's `$PWD` do, or 2.x doesn't list it) starts a new session on
  this host (`newSessionOnResumeElsewhere`):
  `daemon.agent.oar.resume_elsewhere_new_session`, invalidate
  `runtime_host_migration`, and an Activity Log `system` row
  (`OPENCODE_SESSION_NOT_LISTED_TEXT` for `not_listed`, else
  `OPENCODE_SESSION_ELSEWHERE_TEXT`), as for a Cursor CLI session.
- Opens: one OpenCode session open at a time per daemon process
  (`openOpencodeSerially`, `OarLaunch.openGate`), since several first opens
  on a fresh OpenCode database race on its table creation. A start stopped
  while it waits leaves the queue without opening.
- Delivery: prompt first (`OarLaunch.promptFirst`): after background
  sub-agents OAR's status never reads idle again (OAR #777), so a delivery is
  always offered as a prompt, and only OAR's `busy` answer makes it a busy
  delivery: steered where the session has `steer` (1.x; 2.x from 2.2.7, which
  advertises `_session/steering`, OAR 0.105+), through the same path as the
  other runtimes (a steer that lands `queued` is withdrawn and held), else held
  for the turn end. Other runtimes keep the status-led delivery.
- Fresh sessions (#raft-feature-flag:#12): OpenCode gets the cold-idle stop,
  warm recycle and the recycle at wake
  (OAR declares `contextUsage` for every OpenCode installation,
  `summarySuppliesResumeFacts`), its context size from ACP
  `usage_update`. A session that ever ran a background sub-agent is never
  stopped for it: its status stays running (OAR #777), which both stops read
  as a turn not ended. No idle process stop for OpenCode
  (`IDLE_PROCESS_STOP_RUNTIMES` does not name it); no turn-end compaction
  yet: OAR declares it for OpenCode 2, but it has not run here
  (`TURN_END_COMPACTION_OAR_ROLLOUT_RUNTIMES` does not name it). Context use shows from OAR's `usage`
  events (the session summary); per-turn token totals stay off
  (`RUNTIMES_REPORTING_TURN_TOKENS` does not name it). Sign-in and the model
  list keep their paths (`runtimeAuth/opencodeProviderSignIn.ts`, OAR's
  `listModels`).
- An empty start (no message) opens the session and runs a first turn, as
  for the other OAR runtimes; the driver defers its spawn until a message.

Not run against a real OpenCode yet (unit tests on OAR's scripted runtime
only). Unverified: that `opencode acp` honors `default_agent` for the
session's agent, and that 1.x `acp` takes `--pure`; either failing shows as
the agent running without Raft's prompt, or an open failure handed back to the
driver.

## Managed MCP

The managed MCP apps an agent has (Notion, Linear, ...) reach a runtime as one
MCP server: the launch's loopback proxy (`managedMcpRuntimeProxy.ts`), behind a
token minted for the launch and revoked with it (`cleanupLaunchProxiesForLaunch`,
also when an open fails). On this host the launch passes it as OAR's
`SessionOptions.mcpServers` (`oarManagedMcp.ts`, #oar-raft:#8): an HTTP entry
to `<proxy>/mcp` with the token as `Authorization: Bearer`. The token is not in
the URL, argv, the system prompt or the runtime's environment. OAR's
`McpServer` has no env reference (codex's `bearer_token_env_var`), so the
token goes as a header. It goes again on every open, resume included.

| Runtime | Before | Now |
|---|---|---|
| codex | `-c mcp_servers.<name>.url` and `bearer_token_env_var` as `launchArgs`; the token in the app-server's env (`RAFT_MANAGED_MCP_TOKEN`) | `mcpServers`: OAR sends `config.mcp_servers.<name>.http_headers` on `thread/start` / `thread/resume` over stdin; neither the `-c` overrides nor the env token are passed. The first input still waits for `mcpServer/startupStatus/updated` for that server |
| grok | none (the driver sends ACP `mcpServers: []`) | `mcpServers` when the agent has managed MCP tools: ACP `mcpServers[].headers` on `session/new` / `session/resume` (grok declares `mcpCapabilities.http`) |
| qwen | none | `mcpServers` when the agent has managed MCP tools and OAR's answer for the installed version lists `"http"` in `mcpTransports` (OAR 0.125: Qwen 0.26.0 and later; an older or unreadable version declares none, so nothing is attached and a warning is logged): the stream-json `initialize` control request (`oarOnlyLaunchPolicy`) |
| dsh | none | none (`oarOnlyLaunchPolicy`): OAR declares `mcpTransports: ["stdio"]` and `mcpServerCredentials` refused; Raft's entry is an HTTP proxy with the token in a header |
| qoder | none | `mcpServers` when the agent has managed MCP tools (`oarOnlyLaunchPolicy`): OAR declares `mcpTransports: ["stdio", "http"]` and no credentials refusal, which from OAR 0.125.0 (#1047) means the credential's isolation is verified. OAR hands the `--mcp-config` document over a 0600 FIFO in a private temporary directory, removed after the read (Windows: a 0600 file removed after `initialize`) |
| cursor | the workspace's `.cursor/mcp.json` with the token in the URL path, readable by the agent | `mcpServers`: the SDK's `mcpServers` record with `headers` on create and on resume (over IPC to the session's child, never its environment or argv). Whether the SDK keeps the entry on disk (its agent store, transcripts) is not audited yet |
| opencode | `OPENCODE_CONFIG_CONTENT`'s `mcp` entry, with the token in the URL path, in the runtime's environment | `mcpServers`: ACP `mcpServers[].headers` on `session/new` / `session/resume` (stdin), always attached as the driver does; the config text no longer carries it |
| antigravity | the workspace's `.agents/mcp_config.json` (token in the URL path, a 0600 file removed with the launch) | unchanged: OAR refuses an entry with `headers` or `env` (`mcpServerCredentials`), because `agy` stores session entries in plain text in its conversation database. Raft's entry always carries a token. Putting it in the URL would get past the check, but the token would still be stored |

Every tool on that server comes from the Server's catalog (named
`r<sha8>_<tool>`) and is forwarded to the Server, except one: with the
Server's `continuations_pilot_v0` flag on and a runtime in
`CONTINUATIONS_PILOT_RUNTIMES` (Claude, on the legacy driver), the launch's
server also lists the daemon-local `answer_continuation`
(`continuationAnswerTool.ts`). It runs the launch's own `raft __continue <id>
[choice]` (what `cont` runs) with the runtime's environment, both captured at
registration, and is never forwarded.

Grok and qwen attach the server only when the Server's snapshot lists a tool
and the runtime's own condition holds (`prepareManagedMcpRuntimeProxy`'s
`admit`). Otherwise nothing is registered and no token is minted, so an agent
without managed MCP launches exactly as before. Codex attaches it as the
driver does, also with an empty catalog.

The token's transport is verified: it travels over the runtime's stdin, never
in argv or the environment. For codex this is pinned against OAR's own
`codexThreadOpen` (`http_headers` on start and resume; its error redactor
strips the token). Whether a runtime then writes the entry to its own disk is
verified only for some. OAR found agy storing it (hence the refusal), and OAR's
post-exit scan of an isolated HOME after qwen 0.26.1 found no MCP credential.
Codex's and grok's stores have not been audited for it, and Raft has not
checked any runtime's disk itself. If one does keep it, the token is per
launch, accepted only on the loopback proxy, revoked at launch cleanup, and
reaches only the agent's own managed MCP tools. It never carries a
connector's credential. The legacy drivers are unchanged. No runtime on this host has a
turn-origin getter (`ctx.readTurnOrigin`) yet, so a refused call raises no
connection card here, the same as codex before.

## Selection

Per start, never per session:

1. The server sets `AgentConfig.runtimeHost = "oar"` only when the connected
   daemon advertised `runtime-host:oar` (`DAEMON_CAPABILITY_RUNTIME_HOST_OAR`)
   and the Server's flag for the agent's runtime is on
   (`agent_runtime_oar_grok`, `agent_runtime_oar_antigravity`,
   `agent_runtime_oar_cursor`, `agent_runtime_oar_opencode`, server-scoped,
   default off; no row = off).
   Cursor also needs `runtime-host:oar:cursor` (see **cursor** above), and
   OpenCode `runtime-host:oar:opencode` (see **opencode** above). Codex has no flag and needs
   `runtime-host:oar:codex` instead
   (`DAEMON_CAPABILITY_RUNTIME_HOST_OAR_CODEX`): earlier Computers advertise
   `runtime-host:oar` with an unfinished Codex launch. Grok likewise needs
   `runtime-host:oar:grok` (`DAEMON_CAPABILITY_RUNTIME_HOST_OAR_GROK`, Computers
   from 1.0.56 to 1.0.67 lack fixes its default needs), and the OAR host takes a
   Grok start only for Grok Build itself at 1.0.70 or later
   (`isVerifiedGrokCli`): other ACP programs in the Grok slot keep the driver,
   traced as `grok_cli_not_verified`. A Computer that never
   advertised the capability never gets the field. There is no version
   comparison. `RAFT_AGENT_RUNTIME_OAR_DISABLED=1` on the server turns every
   runtime off.

   In an incident, turn the Server's flag for that runtime off first: it applies at the next start, without a deploy.
   `RAFT_AGENT_RUNTIME_OAR_DISABLED` is an environment variable of the server
   process and needs a redeploy.
2. The router sends the start to the OAR host when it asked for OAR, the legacy
   host holds no process or start for the agent, and `supports()` says yes;
   otherwise to the legacy host. Every decision is traced as
   `daemon.agent.host.selected` (`requested`, `host`, `fallback_reason`,
   `stage`).
3. A start for an agent a host already runs or starts stays on that host (a
   rebind). A flag change therefore never touches a running session; the next
   start after the session ended follows the flag.
4. The OAR host can still hand a start back (`fallback`) before anything ran
   on OAR (see below); the legacy host then runs that same start
   (`stage: "oar_fallback"`).

There is no daemon-side switch. `RAFT_DAEMON_OAR_HOST_DISABLED` used to turn
the OAR host off on one daemon, but Codex, Qwen Code, Qoder and DeepSeek
Harness run only on the OAR host, so it was no rollback. A daemon whose
environment still sets it (to anything but `0`, `false` or `off`) refuses to
start and says why; the Computer's runner for a server exits EX_CONFIG (78),
so the Computer service marks it degraded and does not restart it until
`raft-computer restart <server>`.

`RAFT_DAEMON_ALLOWED_RUNTIMES` (`allowedRuntimes.ts`) limits the runtimes one
Computer declares and launches, before either host: a comma-separated list of
runtime ids (`claude,antigravity,dsh`; spaces trimmed, case ignored). Unset or
empty: every runtime, as before. Detection skips an unlisted runtime (never
probed, in the `__detect-runtimes` child too, so never in `ready.runtimes`,
its capabilities, model catalogs or Worker `--runtime` choices; its sign-in
status reads `not_installed`); a server model listing for it answers
`unsupported` without running it; `getDriver` throws for it; and the router
refuses its start (`stage: "runtime_not_allowed"`, `runtime_config_invalid`,
the sentence naming the variable). Listed ids that are no runtime are kept
(they match nothing). When set, the start records one
`daemon.runtimes.allowlist` event (`allowed`, `unknown`) and a log line. Set it
in the runner's environment: the Computer service passes its own environment
to each runner (`buildRunnerChildEnv`), so on Linux add a systemd drop-in to
the service (`systemctl --user edit raft-computer-<hash>.service`, `[Service]`
`Environment=RAFT_DAEMON_ALLOWED_RUNTIMES=claude,antigravity,dsh`) and restart
the service.

## Host switches keep the session

The OAR launch for grok resumes the native grok session id the legacy driver
stored (`config.sessionId`), in the same cwd (the agent workspace) and with the
same launch environment (the driver's own `prepareCliTransport`), so grok
finds it in the same store. OAR sends `session/resume` or `session/load` with
the same `sessionId` and `cwd` the driver's `session/load` sends
(`oarGrokResume.test.ts` runs both against one fake grok).

Model and effort differ on the wire, not in effect: the driver sends the effort
in `session/set_model` `_meta` (selecting Grok's default model when the agent
runs the default); OAR sends `session/set_config_option` on Grok's
`reasoning_effort` (`thought_level`) option after any `set_model`, with or
without a model, and a resume without an effort keeps the level Grok saved. An
effort the model does not offer is refused at open, so the start is handed
back (`open_failed:Error`, open failure class `settings_not_confirmed`)
before any prompt; a grok without a `thought_level` option at all
(`UnsupportedOptionError` on `effort`) is retried once on OAR with `effort`
omitted (`daemon.agent.oar.effort_omitted`) rather than handed back
(`oarGrokEffort.test.ts`, against a fake with Grok's documented shapes).

If OAR cannot open the session (refused or missing resume, any open failure),
the OAR host **never opens a fresh session in its place**: it hands the start
back and the legacy host runs it on the same session id, with its own recovery
if grok really lost it. This applies to every refused resume on the OAR host,
not only to the first start after a switch (the host cannot tell the two
apart). Fallback reasons: `resume_failed:<error>`, `open_failed:<error>`,
`first_input_rejected:<code>`, `start_refused` (the RFC 071 gate would refuse;
the legacy host refuses it the same way and shows it), `outcome_storage_blocked`,
`stale_dispatch`, `error:<name>`.

## Start

Before the session opens, the OAR host runs the legacy host's own steps:
workspace initialisation (`agentLaunchWorkspace.ts`), the RFC 071 gate (wait
for the connection's capability, `startRefusal`, then `openProcess` before the
process exists), wake session recycling and its constructed briefing
(`wakeSessionRecycle.ts`), the standing prompt (the grok driver's
`buildSystemPrompt`, sent as `systemPrompt`, which OAR passes as grok's
`systemPromptOverride` like the driver), the standing-prompt refresh for a
resumed session (`standingPromptRefresh.ts`, same ledger file), the first input
from the same ladder (`startupInput.ts`, shared with the process manager), the
startup MEMORY.md block, the fresh-session standing prompt in the first input
(`applyFreshSessionStandingPrompt`; a no-op for grok, whose standing prompt is
native), held server context (task #26), and the launch's spawn config
(`buildSpawnConfig`: runner credential, server URL, provider, env defaults).

`daemon.agent.oar.started` times the whole start in `launch_ms` and splits it
(#proj-raft-computer:#151): `pre_open_ms` (start to the first OAR open attempt),
of it `wait_ms` (crash-restart backoff plus drain hold) and `prepare_ms`
(`prepareLaunch`, e.g. Antigravity's `agy --help` / `--version` probe), then
`open_ms` (first open attempt to the end of the open loop, retries included;
for OpenCode also its wait in the one-open-at-a-time queue) and `open_attempts`. What follows open is the rest of `launch_ms`.
`daemon.agent.oar.fallback` carries what was measured: before any open attempt
only `pre_open_ms` (start to the failure). A step that did not run has no field.

Inside the open, OAR (0.154+) reports each step of one `runtime.session()`
call (`SessionOptions.telemetry.onOpenStep`, asked for on every runtime;
`oarOpenSteps.ts`). `daemon.agent.oar.started` and `.fallback` carry the
latest call (the one that opened, or the last that failed) under the plain
names. When an earlier call failed first (a Grok effort retry, a Codex `in_use`
backoff, a refused resume retried as a fresh session: the fresh start carries
the failed call over), that first failed call is there too, `first_`
prefixed; a fresh start that failed before its own open has only the
`first_` names:
- `open_steps`: `method[#page]:outcome:ms` in order, e.g.
  `prepare:success:412,initialize:success:803,session/list#1:timed_out:30001`
  (OAR's outcomes `success`, `refused`, `cancelled`, `error`, `timed_out`; the
  first method, `prepare`, is OAR's setup, spawn and probes before
  `initialize`), at most 24 steps and 600 characters, cut with `,+N`;
  `open_step_count` counts all.
- `open_prepare_ms`, `open_initialize_ms`, `open_list_ms` (every page),
  `open_new_ms`, `open_resume_ms`, `open_config_ms`
  (`session/set_config_option`): summed per method, only for one that ran.
  `open_list_pages` (pages tried), `open_list_count` (sessions on the last
  page that answered), `open_list_timeout_ms` (the last page's budget).
- `open_slowest_step` (a method); `open_failed_step` (`method:outcome` of the
  first step that did not succeed) and `open_failed_error_class` (OAR's closed
  class, e.g. `process_exit`).
A call that reported no step adds nothing. No ids, paths, cursors or error
text. Steps can all succeed while the open is still refused (a resume OAR
refuses as `not_listed` after a clean `session/list`): the outcome is the
event's own (`oar.started` or the fallback `reason`).

Whether the start resumes its session, starts a new one or is refused is one
pure rule on both hosts (`chooseSession.ts`, reconciler step 8a), fed facts the
host has read: first the runtime spec drop (step 7, below), then the stuck
session refusal (task #10, `session_needs_reset`; legacy host only, no runtime
the OAR host runs keeps compaction failures on its session), then the wake
session recycle. A dropped session is neither refused nor recycled. The
traces stay each rule's own (`session_dropped_for_spec`,
`start.session_needs_reset`, `wake_recycle` / `wake_recycle_skipped`).

A live process reaches that recycle only through a start, so the legacy host
stops a cold one (reconciler step 8b, RFC 070 cold idle; the OAR host has its
own, below). Cold is a session policy on top of idle, not an idle of its
own: the one reconcile entry (`reconcile`, after the spec drift) finds the
process idle (`agentNotIdleReason`: background tasks from the event stream,
input not yet read, untold messages, tracked mentions) with no event for over
an hour (`coldIdleGate`, memory only; a Claude Code older than 2.1.220, or of
unknown version, is never cold: before typed task envelopes it showed a
background shell only in its transcript), then reads its session's context from
the transcript (async, one read per agent) and, past 128k, stops it the way a
spec restart does (`cold_idle_recycle`, session kept;
`daemon.agent.cold_idle_stop` with the `trigger`). A context it cannot read is
not cold. When the read answers, everything is decided again (the process,
its session, idle, the time since its last event) before anything stops. A
read in flight is not a stop: it holds no pi rotation. Background work is read
only from the event stream: neither the transcript's background-task markers
nor the session's sidecar files count any more. Every fact that makes the
process idle calls the entry, and the 10-minute sweep calls it for all
(`daemon.agent.cold_idle_sweep`: views, stops and the gate that held each
other one, once the sweep's reads have answered). A spec stop past the cold gap
says so (`cold_gap`, or `cold` with the context when a cold read found the
drift).

Turn-end compaction (#proj-runtime:#54 phase 3, `turnEndCompaction.ts`) runs
only while the Server's `turn_end_compaction` is on for the agent
(`AgentConfig.turnEndCompaction`, also answered by `server:features`), for a
session whose installation OAR declares `manualCompaction` supported and a
trustworthy `contextUsage` size and window for, on a runtime it has already
run on (`turnEndCompactionAllowed`: `turnEndCompactionDeclared` AND
`TURN_END_COMPACTION_OAR_ROLLOUT_RUNTIMES`, Tenny #oar-raft:#39;
from `oarInstalledSessionCapabilities` read once per launch into
`HostedAgent.sessionCapabilities`; absent is off; `compactionEvents` is not
needed, `compact()`'s own outcome confirms the call): in OAR 0.123 Claude, Pi,
Codex from 0.151.0; not Grok or Cursor (no trustworthy window); OpenCode 2
and DSH declare it but are not rolled out yet. At a turn end with nothing running, held or queued and no
compaction open, a session summary context past 250k on a window of at least
400k calls OAR's `Session.compact()` (`maybeCompactAtTurnEnd`). Deliveries that
arrive meanwhile are held in `handOff` and handed over when it settles (a
compaction is no turn, so no turn end would). A refusal keeps the arm for a
later turn end; a compaction disarms it until the context is back at the
threshold. Each decision is `daemon.agent.turn_end_compaction` (skips once per
session and reason).

The OAR host's cold-idle stop (#proj-runtime:#54) is on by default
(`wake_recycle_oar` retired on 2026-11-27; `AgentConfig.wakeRecycleOar` is
still sent as always-true for older Computers and ignored here), for a session
whose summary supplies the facts (`summarySuppliesResumeFacts`: a runtime RFC
070 enables, `WAKE_RECYCLE_ENABLED_RUNTIMES`, on an installation OAR declares
`contextUsage.tokens` for; the summary records that declaration,
`SessionSummary.contextUsage`, so the next start's decision reads the answer
for the installation that wrote it, and a file without it supplies nothing.
In OAR 0.123: Claude, Codex from 0.151.0, Cursor, Grok, OpenCode, Pi, Qwen from
0.26.0, Antigravity; Cursor without a window so never warm-marked; not Qoder,
which OAR declares no trustworthy context size for),
and never with the local `RAFT_WAKE_RECYCLE=0`. From the one
reconcile entry, after the spec drift (`reconcileColdIdle`): the session
summary's facts (`sessionSummaryResumeFacts`; unknown while a turn runs or no
context was reported, so not cold), the same gates and thresholds
(`coldIdleGate`, `decideColdIdle`: idle over the hour, context over 128k),
idle as this host reads it (`agentNotIdle`: a turn, a working sub-agent, a
delivery held or being written), and never while compacting. A cold session
is ended the way the spec stop ends one (`cold_idle_recycle`, the session
kept, no status or activity; `daemon.agent.cold_idle_stop` with
`host: "oar"`): the next delivery finds no process, the Server starts the
agent, and that start's recycle decision, from the same summary, starts it
fresh with the briefing (`daemon.agent.wake_recycle`, `host: "oar"`). The
reconcile sweep keeps running while a session may turn cold
(`coldIdleCandidate`), since a session turns cold with no event.

A start that recycles (cold or warm) shows one `system` Activity Log row
(`wakeRecycleActivityEntry`, wakeSessionRecycle.ts) only while the Server's
`wake_recycle_activity_entry` is on for the agent
(`AgentConfig.wakeRecycleActivityEntry`, also answered by `server:features`;
a change restarts nothing; task #triage:#657). The row opens the first turn
the fresh session runs, after the previous turn's summary and before its
"Message received" (`publishMessageReceived` on the first new turn), so a reader sees
which turns ran on a rebuilt context; a first input with no message shows it
on its own. It says cold (woken after idle) or warm (stopped at a turn end for
its size) and what the context was rebuilt from, never ids or token counts.
The legacy host shows the same row the same way. Off or absent, only the
`daemon.agent.wake_recycle` trace records the recycle.

Warm recycle (#proj-runtime:#54, RFC 070 §6.5, `wakeRecycleWarm.ts`) runs while
the Server sends `AgentConfig.wakeRecycleWarm` (also answered by
`server:features`): always, to a Computer that advertises
`DAEMON_CAPABILITY_WAKE_RECYCLE_WARM_V2` (the `wake_recycle_warm` flag is
retired; an agent env `RAFT_WAKE_RECYCLE=0` still turns it off), for
the same runtimes as the cold-idle stop
(the next start needs the summary's facts), except `WARM_RECYCLE_EXCLUDED_RUNTIMES`
(`antigravity`, #oar-raft:#58). At a clean
turn end (completed, with output) with nothing running, held or queued, a
summary context past 250k on a window of at least 400k marks the session
(`maybeMarkWarmRecycle`; it goes before turn-end compaction, and only one of
the two acts on a turn end). Past 500k the session is ended at once; otherwise
after 2 minutes with no delivery (`stopForWarmRecycle`, ended exactly as the
cold-idle stop ends one). A delivery inside the window (`hold`, an app Inbox
notice, a host input) drops the stop, and that session's next turn end is
left to turn-end compaction (below the ceiling). A session a start resumed
although its stop was remembered is never marked again. An exit, a stop or a
spec restart ends a pending mark with no event (`release`, `stopAgent`). The
host remembers the stop
(`WarmRecycleMarks`, in memory) and hands it to the next start's recycle
decision, which starts fresh with the warm notice whatever the gap
(`daemon.agent.wake_recycle`, `recycle_kind: "warm"`). Events:
`daemon.agent.wake_recycle.warm_marked` / `warm_stopped` / `warm_cancelled`.
The warm panel (RFC 070 §6.5, `buildConstructedPanelFromSummary({ warm })`)
adds the summary's `notes` (the latest text of each of the last 2 turns, kept
past a tool call) and `todos` (Codex's `turn/plan/updated`, an ACP `plan`
update from Grok, a `TodoWrite` or `update_plan` call; open items only), both
of the retired session and in the files' in-play window, and shows 30 actions
instead of 12. Both hosts log one
`[WakeRecycle] recycled: …` line per start that recycles, warm or cold
(`describeRecycledWakeLogLine`).

Health comes first in that entry (reconciler step 9, rule 3 / E2; the OAR
host applies the same rule to its own facts, below): a process stalled with
work queued is broken. One pure rule decides (`stalledWithWork.ts`, no host
types): messages queued, a turn under way, no stop underway, no delivery held
on purpose (a provider limit, an invalid credential or a runtime error's
delivery backoff), and silent (no runtime event since the later of the last
one and the turn's start) for 15 minutes, or 60 for an alive non-stdin runtime
with no open tool; a direct-stdin runtime also needs a session and no open
tool, unless stdin is known broken or the tool's diagnostic snapshots (read by
the host only when the open tool is the remaining question) show no live work.
Broken is stopped at once, not at idle (`stalled_recovery`, its traces and
activity as before; `daemon.runtime.stall.recovery_action` with the `trigger`
and the streak), and the close path starts it again with the queued messages,
resuming the session (`restart_stall`). What reaches it: a delivery queued
behind a turn (`delivery_arrived`), the sweep, and one stall-deadline timer per
process (`stall_deadline`), armed for the moment its queued work would cross
the threshold and re-armed lazily (it decides nothing itself; progress or a
turn start with work queued arms it when none is). There is no fixed recheck
interval, and the activity heartbeat only reports the stall (stalled without
queued work stays that fact). After two replacements in a row with no model
output or turn end in between, a third stall is not replaced
(`daemon.agent.stalled_recovery.gave_up` with the streak; the agent shows
"<runtime> stalled repeatedly with queued messages; restart it to retry"),
until model output, a turn end or an explicit stop (the Retry) ends the streak
(memory only, per agent, kept across replacements; one store per daemon,
shared with the OAR host). The open tool cap (#proj-raft-computer:#183, the
Server's `openToolCap` from `open_tool_cap_v1`, read at each check): where an
open tool call keeps the process (`runtime_not_restartable`) and
`openToolCapVerdict` finds it silent for 3 hours with work queued, the stall
deadline is armed for the cap and the turn, never the session, is stopped once
by the turn interrupt (native, else a restart), traced as
`daemon.runtime.stall.cap_interrupt` (`method` `native` or `restart`), and the
agent's next input leads with one line saying the call's result is unknown.

The OAR host has the same entry (`reconcile`: health, then the runtime spec)
and the same rule, fed OAR's facts (`stalledWithWorkFacts`), including the
open tool cap (#proj-raft-computer:#183 step 3: when `openToolCap` is on and
`openToolCapVerdict` fires on `runtime_not_restartable`, `capInterruptTurn`
calls `session.abort()`, emitting `daemon.runtime.stall.cap_interrupt` with
`method: "abort"`, and if `abort()` is refused or the turn does not end within
2 minutes, replaces the session resuming its session id with `method: "replace"`,
prepending the same notice line to the agent's next turn); a fact OAR cannot
give counts as not stalled, so a session is held longer rather than a long tool
killed. Inbox: the deliveries the host holds for the session (`pending`). Turn:
OAR's status is `running`. Stop underway: the host is ending the session, or a
turn abort is in flight (`stop.pendingAbortIds`). Holds: the credential's
provider limit (or its wait) and an invalid credential (the OAR host has no
runtime-error delivery backoff). Delivery mode: a launch that steers
(`busyDelivery: "now"` and a session with `steer`: codex, qoder, dsh where it
advertises steer) is a direct-stdin runtime; `after_turn` (grok, qwen), or a
`now` launch whose session has no `steer`, holds input for the next turn, so it is a non-stdin runtime,
alive (an exit would have released the agent): 60 minutes, and any open tool
holds it. Open tools: the root agent's `tool_call_started` with no
`tool_call_ended` in the running turn; OAR has no tool diagnostic snapshots or
stdin-broken evidence, so an open tool is never proven idle. Silence: since
the status's `lastEventAt` (the latest record of the session, child agents'
included; the clock of OAR's stall report), never before the turn's start.
Broken ends the session at once (the stop that keeps the session, as a spec
restart: no status, `held_dropped` never sees the deliveries; planned as
`stalled_recovery` since step 10b) and the host starts the agent again itself
on that session (`restartAfterEnd`), with the same launch
(`process_spawned` `respawn`, after the ended session's `process_exited`) and a
new runner credential; the held deliveries never leave the daemon and go in
its first input, once. They cannot go back to the server: a plain delivery was
acked on custody, so a rejection finds nothing pending, and the server starts
no agent on an exit. A restart OAR cannot run (`fallback`: a refused resume, the
gate) shows the agent stopped (`daemon.agent.oar.stall_restart_failed`, status
`inactive`, an error activity); a held tracked mention is handed back for the
server's wake and plain deliveries stay unread for its next start (app events
are reported, below). The
triggers are the legacy host's: a delivery held for a committed session
(`delivery_arrived`), the sweep (it now also runs while any session has
deliveries waiting), and one stall-deadline timer per launch (`stall_deadline`;
any session event with deliveries waiting arms it when none is). The events and
the activity are the legacy host's, with `host: "oar"`
(`daemon.runtime.stall.recovery_action` with `trigger`, `streak` and
`queued_messages_count`; `daemon.agent.stalled_recovery.gave_up`); model
output (text, reasoning, a tool start), a turn end or a person's stop ends the
streak. OAR's "No runtime output for N min" report stays the fact (C15),
at the same threshold, and records `daemon.runtime.stall.detected` (with
`host: "oar"`, `model`, `runtime_cli_version`, `last_record_kind`,
`queued_messages_count`, `subagents_running_count`, `session_status_kind`, and
the open turn's event/tool/send counters, plus a span event on the open
`daemon.runtime.turn` span), except while a tool call is open (a long command
is not a stall; `daemon.runtime.stall.silent_tool` instead, #oar-raft:#22).
A turn silent for 60 minutes (`SILENT_TURN_END_MS`) with no tool open, no
sub-agent or background task running, nothing held and no delivery waiting
(waiting deliveries are step 9's) is ended with OAR's abort where the Server's
`silent_turn_end` is on (`AgentConfig.silentTurnEnd`, also answered by
`server:features`): the session stays, the activity reads "The turn produced
no output for 60 minutes and was ended", and the next message starts a fresh
turn. Off, nothing changes. Either way `daemon.runtime.stall.silent_turn_ended`
is recorded once per silence (`mode` `end` / `would_end`, `outcome` `ended` /
`would_end` / `abort_rejected`), so the count is known from every Computer
before the flag opens to everyone (task #triage:#496).
A run the runtime starts on its own (Antigravity after a background command
finishes past `end_turn`, OpenCode 2.x replying after a background sub-agent
reports) is no turn since OAR 0.121: OAR's status stays idle and records the
output as `activity`, so the silent-turn limit never applies to it. Its
output (compactions included) is not shown as work either
(`outsideTurnContent`: no turn end would return the agent to idle) and does
not open a `daemon.runtime.turn` (`reason: "runtime-progress"`) span (only a
runtime-initiated `turn_active` run does): a
working display goes back to Idle, an error or notice shown stays, and its
entries do not reach the activity log. A delivery is prompted at once, and
the runtime takes it into the run it is doing (#oar-raft:bf7c6b31). "Outside"
is decided from the host's own event order (a prompted turn, a turn the
runtime opened with `turn_active` until its `turn_ended`, a compaction this
host asked for), never from OAR's status at callback time, which can already
be past the event (a coalesced reply flushed with its turn's end).

What follows a process's exit is decided by one pure rule, on both hosts
(reconciler step 10a, `planExit.ts`, no host types; the OAR host since step
10b, below; the table in `testing/planExitCases.ts`). The legacy close path gathers
the facts (exit code and signal, an OOM kill, the turn boundary, the daemon's
own `expectedTerminationReason`, the runtime error and its recoverable class,
whether queued work wakes the agent, the credential's provider limit and
invalid record, the session's known resume error and early-crash record,
model output, uptime, the crash streak and its cap streak), plans, and acts
(`daemon.agent.exit.planned`: kind, start, hold, session choice, streaks,
hand-off):

- D1 clean exit with work queued: start now (a provider limit holds it until
  the limit ends, an invalid credential until it changes); D2 nothing queued:
  the next wake, from the restart snapshot.
- D3 recoverable close (rate limit, provider server, connection, stream): with
  work queued, start again after the crash streak's backoff (10 s, 20 s, 40 s,
  ... up to 5 min); with nothing queued, the next wake (held for the backoff
  from the second close in a row). Never capped: through a provider outage the
  agent keeps retrying every 5 min at most, showing the provider error, and
  runs again once the provider answers (a provider limit is the credential's
  hold, D1, not this).
- D4 resume failure: the facts go to `chooseSession` (rule 1b: a known resume
  error, or `RESUME_FAILURE_THRESHOLD` = 2 early crashes in a row of launches
  that resumed the session: exit 1-127, within 15 s, no model output, no
  credential hold, not recoverable). A new session starts at once and the
  server is told (`agent:session:invalidate`).
- D5 any other crash (OOM and signals included): `inactive` with the exit, the
  next wake; the restart snapshot stays (it is the agent's state), so the next
  wake resumes the session from it.
- Every crash (D3, D5, a resume failure's crash) counts into the crash streak
  (the backoff's; kept in `ExitStreaks`, planExit.ts: one store per daemon,
  created in `core.ts` and shared by both hosts with the early-crash record,
  so an agent's exits on either host count into the same streaks and a
  person's stop on either ends them); every one but
  a D3 close also counts into the cap streak, which a D3 close neither adds to
  nor resets. Model output, a clean turn end or an explicit stop ends both, a
  startup request cleanup resets both. From `CRASH_STREAK_CAP` = 5 in the cap
  streak the daemon stops restarting the agent: the snapshot and buffered
  deliveries go (`daemon.agent.spawn.local_restart_stopped` `source:
  process_close`, with the last exit's kind, code, signal and runtime error
  class and fingerprint, never its text, so a provider error the classes
  missed is visible), the exit and a failed start are reported (the
  server's early-exit and start-failure breakers count them and own the next
  start), and an error with no required action shows ("crashed 5 times in a
  row ...; restart the agent to try again"); Restart (an explicit stop, then a
  start) ends the streak. A failed daemon-local spawn and a start timeout use
  the same cap and backoff function (D12).
- The daemon's own terminations keep their outcomes: a turn end, a stall
  replacement (`restart_stall`), a cold-idle or spec stop and a turn interrupt
  are clean unless a live error says otherwise (the last two ignore a stale
  one); a start timeout and a startup request error have their own cleanups.
  A stop releases the process before its close, so no plan runs (D13: a stop
  while starting ends the child with the one stop of step 5).

### Exit and restart on the OAR host (step 10b)

An OAR session's end goes through the same `planExit` (`onExited` for an exit
on its own; the daemon's own stops: `explicit_stop`, the spec stop as
`cold_idle_recycle`, the stall replacement as `stalled_recovery`), traced as
`daemon.agent.exit.planned` with `host: "oar"`. Before step 10b the OAR host
never restarted an agent on an exit (the design table's OAR exit row, not
#13333's D6): it relied on the server's next
start, which a held tracked mention's rejection triggers.

The facts, read from OAR (`exitFacts`); what OAR does not expose is read
conservatively:

| Fact | On OAR |
| --- | --- |
| exit code | the `exited` event's code; null when OAR has none, and for the daemon's own stops (planned before the dispose) |
| signal, OOM | never exposed (OAR keeps the pid): null, false. An exit with no code is a crash (D5), never clean, never an early crash |
| turn boundary | no turn runs, and the exit did not cut the last one short (failed `runtime_exited`, or aborted with no interrupt asked) |
| runtime error | the last turn failed and no turn started since (a turn start is the legacy host's delivery, which clears it) |
| recoverable class | OAR's failure class: `quota`, `rate_limited` → rate limit; `overloaded`, `provider` → provider server error; `unknown` by its text as the legacy host reads it (connection, stream, 429, 5xx); others none. `quota`, `rate_limited` and `overloaded` also record a provider limit (#46), which holds first (`held_provider_limit`) |
| provider stream failure | the failure's text (the same text is the stream class, so it is always D3 on OAR) |
| sticky failure | never: OAR's sticky failures end the session through E1 first (a new session or a hand-off, step 12; not planned) |
| inbox | every non-transient delivery held (OAR defers none; a first input held at the commit counts) |
| credential | the shared ledger's invalid record and provider limit |
| session | the session; the one the launch resumed (`options.resume`); no known resume error (a resume OAR refuses at open hands the start to the legacy host before the commit); the shared early-crash record |
| model output, uptime | text, reasoning or a tool start; since the session's open |
| a turn that did nothing (D6) | an exit on its own with work held and no model output from the session, whether or not a turn started (Tenny, review of #13336): counted, backed off and capped like a crash (the zero-evidence error at the cap), where a plain clean exit would start again at once, forever. A completed turn with no output does not end the streaks |
| streaks, backoff | the shared `ExitStreaks`; the legacy host's delivery backoff policy (10 s doubling to 5 min) |

Acting on the plan:

- Start now (D1 with deliveries held, D4 on a new session, a stall
  replacement), after the crash streak's backoff (D3, D6 with deliveries
  held), or after a provider limit's wait (a clean exit or a close inside the
  limit with work held):
  `restartAfterEnd`, the step 9 restart generalised. The deliveries the
  session held move into the new start's pending (its first input takes
  them, once; never handed back, so no rejection asks the server to start it);
  the same launch (`process_spawned` `respawn`), the session `chooseSession`
  chose, a new runner credential. The new start is registered at once, so a
  server `agent:start` meanwhile rebinds onto it (one process; its launch
  named by `process_spawned`), a delivery is held for it, and a stop cancels
  it; during a backoff the agent reads as starting and stays `active`
  (`Crashed (...); restarting in N s`). A provider limit's wait is the
  plan's (`afterMs`, the limit's remaining time), uncounted as on the legacy
  host; a release of the limit ends it early
  (`daemon.agent.oar.restart_wait_ended`), so a runtime that exits right
  after it opens inside the limit starts once, not once per exit. D4 tells the
  server to forget the session (`agent:session:invalidate`) and reuses the
  start's own inputs, as the legacy cold start does. A restart OAR cannot run
  (`fallback`) shows the agent stopped (`daemon.agent.oar.exit_restart_failed`).
- The next wake (D2, D5, D3 with nothing held, a credential hold): as before
  10b: `inactive` with the exit, `Crashed (...)`, held deliveries dropped, a
  held tracked mention handed back so the server wakes the agent. There is
  no host residency after the release, so `holdNextWakeMs` (D3's hold of the
  next wake) is not applied: the next wake is the server's start, and with
  nothing held there is nothing to loop on.
- The cap (`handToServer`): as the legacy host, `local_restart_stopped`
  (`source: process_close`, `host: oar`, the last exit's code, OAR failure
  class and runtime error class/fingerprint, no text), `inactive` with the
  exit, a failed start (`runtime_spawn_failed`, the same frames as the legacy
  `reportStartFailure`) and the error with no required action. Held deliveries
  are left to the server (a held mention is not handed back, as on the legacy
  host). The legacy host's memory of the failed start (shown again when a
  later delivery finds no process) is not shared: on OAR the error stays the
  agent's last activity until its next start.
- The cap's error by the plan's kind: D6's zero-evidence text
  (`formatZeroEvidenceStreakMessage`), else the crash text
  (`formatCrashStreakExhaustedMessage`); both in planExit.ts, for both hosts.
- Streak resets: model output (also ends the early-crash record), a completed
  turn that produced output, an explicit stop (planned, or with no session
  yet ended directly).

The server's re-wake stays the fallback (not removed): every next-wake exit
still hands a held mention back, and a daemon that crashed or restarted holds
nothing, so the server's re-send finds no process and wakes the agent. The
daemon only stopped relying on that rejection where it now restarts the
agent itself.

Parity (`oarAgentHost.exitPlan.test.ts`): every `PLAN_EXIT_CASES` row OAR can
express is driven through a real OAR exit and must plan what `planExit` plans
for the legacy row (kind, start, hold, session choice, streaks, hand-off).
Rows with a signal or an OOM kill run as an exit with no code (same plan); a
clean exit with work queued that is not D6 runs a session that said
something (on OAR that is the evidence). Of the 53 rows, 39 run on OAR (the
test pins the counts) and 14 are not expressible, with the reason in the
test: a deferred delivery (OAR defers none), an unclassified stream failure
(twice), a known resume error, a sticky failure, a turn end of a
process-per-turn runtime (twice), a cold-idle stop with work queued, a turn
interrupt, the start timeout (twice) and the startup request cleanup, a stop
before the commit (no session ends), and D6 with nothing queued (on OAR an
exit 0 with nothing held is an ordinary D2 and starts nothing).

Held deliveries and a daemon crash: a plain server delivery the OAR host holds
(for a running turn, a busy runtime, a credential hold, or a restart waiting
out its backoff) was acked to the server when the host took it (custody, as
the legacy host acks what it queues). If the daemon process dies, the held
copy is gone and the server does not send an acked delivery again; the
message is not lost from the conversation (an ack moves no read cursor, so it
stays unread and the agent's next start's unread summary and catch-up carry
it), but it has no wake of its own and waits for that next start. A held
tracked mention is not acked before the runtime takes it (`daemon_pending`):
the server's durable mention recovery sends it again at the machine's `ready`
(bounded by its recovery rounds), the new daemon owns no agent and rejects it
for no process, and the server wakes the agent. Acking a plain delivery only
once the runtime takes it would change the delivery-ack contract both hosts
share with the server's re-send cycle; it is out of step 10b's scope.

The start commits when the runtime takes the first input. Only then does the
host report the process (`agent:process_spawned`, naming every accepted launch
still waiting, as the legacy spawn does), `agent:status active`,
`agent:session` (immediately for a resumed session; for a freshly opened or
wake-recycled session only once real model/turn progress arrives,
`#proj-runtime:#93`, so a session that never ran a turn is never persisted and
later resumed into `SessionNotFoundError`), the start's activity, and deliver
what arrived meanwhile. A start that ends before that reports nothing and
closes its open record as never started (`processNotStarted`).

## Delivery and exit semantics

- A server delivery is acked when the host takes custody of it, as the legacy
  host acks what it queues: the ack stops the server's re-sends and moves no
  read cursor. The host holds it while the launch is in progress, while a turn
  runs (`after_turn`, below) or when the runtime answers
  `busy`/`no_active_turn`. What a stop, exit or terminal failure drops before
  the runtime took it stays unread on the server, and the next start's unread
  summary and catch-up carry it (task #353; traced as
  `daemon.agent.oar.held_dropped`, a warning unless it was a stop). That
  catch-up is chat's only: the app events among them (custody, not transient)
  are reported in `agent:inbox:dropped_app_events` (`reportDroppedAppEvents`,
  as the legacy host does), and the server sends them again at the agent's next
  runtime start. So are those of a restart that cannot run (`restart_failed`),
  of a refused first input (`first_input_refused`; they wait for the agent's
  next start, since this session already reported its runtime ready), of an
  input the live session refused other than for good (`refused_<code>`: not
  one too long or `unsupported`) and of a start the router fails
  (`oar_only_failed`, `oar_kept_failed`). A start's own input carries the app
  event it came with (its wake: the server's `converted_to_wake` leaves that
  row `delivering` and sends it no more), so a held first input dropped by a
  stop or exit reports it too. Reports are at least once: a delivery whose
  input was in flight when the session ended is reported though the runtime
  may have taken it (one late re-send). Idle hand-overs (`cold_idle_recycle`,
  `idle_process_stop`, `warm_recycle`) hold nothing and send nothing; one that
  ever drops app events is traced (`daemon.agent.oar.dropped_app_events`,
  `skipped_idle_handover`).
- A server re-send of a held or taken delivery is the same delivery, matched by
  message id or, for one without (a transient notice), by delivery id: it is
  acked and never reaches the runtime twice. Taken ids are remembered per
  launch for an hour (past the server's longest re-send), at most 4096.
- A tracked mention follows the legacy host's transitions: `daemon_received`
  on arrival; `daemon_pending` when it is held (a re-send of a held one:
  `daemon_pending` `coalesced`), so the server stops re-sending it; at the
  hand-off `daemon_drained` and its ack, once; a re-send after that is acked
  again. Release notices are acked once the runtime takes them.
- A transient delivery that arrives while grok is busy or starting is held
  and handed over alone at the turn end (or the commit), where the legacy host
  drops it; on purpose, so a show-once notice is not lost to a running turn.
  It reaches the runtime at most once: never twice (dedup above), and a stop
  or exit drops it.
- The input is formatted as the legacy host formats it: a transient delivery
  as a system notice, ordinary ones as rendered thread context and/or the
  content-free inbox notice (`formatInboxUpdateRuntimeInput`), held server
  context ahead of it.
- Idle session: `prompt`, a new turn (`busy` if a turn started meanwhile: held
  as below, never steered into it). Busy session: the launch's
  `busyDelivery`. Grok steers since OAR 0.96 (`_x.ai/interject`, as the driver
  does: it joins the running turn and cancels nothing; `no_active_turn` is
  held for the turn end). `after_turn` deliveries stay in the host until the
  turn ends and then go in as a new turn; they never use OAR's queue, which
  for grok is held in the daemon process only (`queue.durable: false`), out
  of the host's sight.
  Since OAR 0.105 a steer with no turn to join, while the status still shows
  that turn running (an abort pending, a reply the runtime started on its
  own), lands in OAR's queue (`landed: "queued"`) instead of `no_active_turn`:
  the host withdraws it and holds it the same way. Only an input OAR will not
  give back (no `withdraw`, or a refused one) stays with OAR as delivered.
- A launch that steers (`busyDelivery: "now"`: codex, qoder, grok,
  antigravity; dsh only where its session has `steer`) does not steer
  into a turn that is compacting (`compaction_started` .. `compaction_ended`)
  or, for codex, in review mode (`CodexActivityReader.inReview`): the delivery
  is held (`held_while_compacting` / `held_while_reviewing`). A steer the
  runtime refuses (`runtime_refused`) is held too, never refused, and tried
  again at the next tool start, at most `STEER_REFUSALS_PER_TURN` times a turn
  (`held_after_steer_refusals`). A turn reconnecting to the provider (`retry`,
  #proj-runtime:#162) or silent for the stall threshold with no tool open
  (the "No runtime output" condition, measured from real turn progress rather
  than reconnect retries or accepted steers) is not steered into either
  (`held_while_reconnecting` / `held_while_silent`, task #triage:#496): held,
  the delivery lets reconciler step 9 replace the stalled session and resume
  it with the delivery, where a steer would be swallowed by a turn that may
  never speak again. A held delivery is tried when real output resumes after a
  reconnect, at each tool start and compaction end, and at the latest at the
  turn end, as a new turn.
- One outstanding inbox notice per session, Codex only (task #triage:#399,
  `outstandingNoticeHold.ts` `noticeHoldAppliesTo`, both hosts; Codex keeps
  every user input across compaction). Once a content-free notice landed
  (prompted or steered), a busy content-free notice is held
  (`held_notice_outstanding`, `held_count`) until the agent reads through the
  credential proxy (`message check`, `inbox read`, history or `task read`
  routes: `SpawnContext.agentCredentialProxyInboxRead`; the legacy host uses
  its inbox coordinator's consume), the turn ends or a compaction ends; a new
  session (start, restart) starts with none. A new @mention, a DM or a
  runtime-profile message breaks through once (`notice_hold_breakthrough`),
  telling what was held; so does a system or app notice waiting behind the
  held run. On a read, what was held is steered once; at the turn end it goes
  in as the next turn (`daemon.agent.notice_hold.released`,
  `release_reason`). Notices that carry thread context, system notices and
  control prompts are never held; every other runtime is told as before.
  `RAFT_DAEMON_NOTICE_HOLD_DISABLED=1` turns it off on one daemon. Known
  limit: if the daemon believes a Codex turn is still running while the
  runtime is idle (a missed `turn_ended`), held messages wait for the stall
  deadline (stalled with work), not the turn end; @mentions and DMs still
  break through.
- A prompt an idle session refuses (`runtime_refused`; codex: `turn/start`
  failed) is not handed back either: refused back, it was offered and refused
  again every few seconds for as long as the session lived (one Mac, about
  840 an hour for 9 hours, 2026-11-10). The deliveries stay held, the session
  is ended and the agent started again on it with them, once
  (`daemon.agent.oar.prompt_refused_recovery` `action: reopen`, restart cause
  `prompt_refused`). A refusal again before the restarted session took a
  later idle prompt as a new turn (a steer into a running turn does not
  count, nor does the restarted session's first input) hands the agent to the
  server as a failed start (`runtime_repeated_failure`, `action:
  hand_to_server`), whose pause retries by itself; a person's stop resets it,
  so a Restart gets its one reopen again. A restart whose first input is
  refused shows the agent stopped (`daemon.agent.oar.exit_restart_failed`,
  `cause: prompt_refused`), and the server's next start picks the host (codex
  then falls back to the legacy host). The refusal is traced as its class and
  fingerprint (`refusal_class`, `refusal_fingerprint`, `refusal_http_status`,
  also on the turn span; none when the runtime gave no reason), never its
  text; the owner's message names the class only in plain words.
- An input over the runtime's bound (OAR 0.103: Antigravity's 185,000 bytes)
  is refused by OAR before it is sent: `rejected`, code `unsupported`,
  `failure: "input_too_large"` (decided by `failure`, traced as
  `oar_failure`). Several held messages too long together stay held and go
  one at a time (`deliverSingly`: as many as were refused together, then
  they batch again); a message too long on its own is refused (a mention
  answered as not delivered) and the agent shows Raft's own words, a
  `MessageTooLargeError` (code `message_too_large`: shorten it or split it),
  never OAR's reason; the session keeps running. A first input refused so is
  never handed to the legacy host (the legacy Antigravity driver would cut
  it): the session starts on the first input without its messages (wake,
  catch-up, carried; `first_input` `without_messages`, no catch-up echo), and
  they follow as deliveries one at a time. Too long even without them (the
  standing prompt and MEMORY.md): the start fails here (`failHere`).
- Third-party event bodies a first input or delivery rendered are reported
  delivered (`reportThirdPartyEventsDelivered`); an inbox notice names them
  only, and the agent's `raft message check` reads them.
- Exit on its own: planned (step 10b, above). With deliveries held and a plan
  to start now or after the backoff, the host starts the agent again itself
  and the new start takes them. Otherwise (the next wake): `agent:status
  inactive` with the exit, `Crashed (...)` activity, `agent:process_exited`,
  held deliveries dropped (above); a held tracked mention is handed back
  (`agent:delivery:rejected`, once), so the server wakes the agent for it
  (its next start re-selects the host). After a stop, or a hand-off at the
  crash cap, it is not (the server's held cycle settles it, as on the legacy
  host). A delivery the runtime refuses `runtime_exited` / `disposed` stays
  held for the exit's plan. There is no wake request for plain ones:
  `agent:wake:request` carries app-inbox notices only.
- Stop: launch proxies and the runner credential released, the session
  disposed, `agent:process_exited` once; then, unless silent, the runtime
  profile report (`stop`), inactive and `Stopped`, as the legacy host orders
  them, and not at all when a later start of the agent is already under way.
  A stop with `wait` (a migration) and the daemon's `stopAll` resolve only
  once the agent's launch is undone (below), so a migration never uploads a
  workspace an OAR grok may still open, and every exit and never-started open
  record is stored before the outbox stops. `stopAll` publishes a held empty
  wake first (task #17), as the legacy host does.
- Runner credentials held (#wg-rbac:#27): `getHeldRunnerCredentialIds` gives
  every launch's, starting or committed (the one minted at spawn and its
  start's, when another), for the daemon's `ready`
  (`runner-credential-reconcile:v1`; the server revokes this machine's
  credentials the list leaves out). A stopping launch's are not listed: its
  release revokes them. The legacy host lists its processes', queued starts'
  and spawns in progress'; the router adds starts waiting for an OAR unwind.
- An ended session (stop, exit, terminal failure) is undone like a stopped
  start (below): the next start, on either host, begins once its dispose and
  `process_exited` are done, so the old grok has let go of the session.
- Rebind before the commit: a start for an agent whose start is in progress
  joins it (`process_spawned` names both launches). Its wake is a delivery
  (the start's own wake stays the wake; the same wake again is not counted
  twice). Its config, unread summary and resume
  input replace the start's until the first input is built (the launch reads
  the latest request again after its last wait before that); after that they
  do not change the launch, as on a legacy start that is already spawning.
- Stop before the commit: the OAR host gives the agent up at once, while the
  stopped start still undoes its launch (its grok may still be opening the
  agent's session). A start after the stop is a new start, never a rebind
  onto the stopped one: the router sends it to the host it asks for, and it
  starts only once the stopped launch is undone (`unwound`), so two grok
  processes never hold one session. Meanwhile it reads as `starting`; a
  legacy-bound start waiting there holds the agent on the legacy host. A stop
  of a start that waits cancels it at once (`cancelled`, nothing spawned).
  A waiting stop and `stopAll` wait for the unwind too (`openSession` takes
  no abort signal: the unwind waits for the open to return).
  The stopped start cancels only the launches it took on, and releases only
  its own launch proxies. A stop that lands while a fallback undoes its
  session wins too: the start is cancelled, never handed to the legacy host.

## RFC 071 runtime outcomes

The OAR host joins the same gate and outbox as the legacy host (the same
`RuntimeProcessGate`; frames go through `routeAgentManagerFrame`, so they are
persisted and acked like the driver's), on the shared per-agent client
sequence:

- start admission: capability wait, `startRefusal` (a refusal is handed to the
  legacy host to decide and show), `openProcess` before the process;
- `agent:process_spawned` at commit (own launch + `supersededLaunchIds`),
  `agent:start:outcome` `rebound` for a start carried by the running session
  (after its own `startRefusal`/`openProcess`), `not_spawned: cancelled` for a
  start stopped before it ran, `agent:process_exited` at every end;
- E2 `turn_completed` for a completed root turn with model output and no
  failure, with the catch-up batch echo on the batch's turn;
- E1 `terminal_failure` by OAR's typed failure class: `input_too_large` and
  `model_unavailable` as `sticky_runtime_error`; the session then ends.
  Reconciler step 12 (stickyFailureRecords.ts, both hosts): no terminal
  record. `input_too_large` starts the agent again here on a new session with
  the held deliveries (`agent:session:invalidate` reason `input_too_large`),
  once: the same failure before a turn of the new session completes is
  reported as the start failure `session_needs_reset`. `model_unavailable`
  is reported at once as `model_unsupported` (`runtime_spawn_failed` to a
  server without SERVER_CAPABILITY_STICKY_FAILURE_REASONS_V1), and the
  runtime and model are recorded until the model or the credentials change,
  model output, or a person's stop. The crash-streak cap reports
  `runtime_repeated_failure` the same way. Other failures show an error and
  the session stays wakeable.
- Invalid credentials (#proj-raft-computer:#46, reconciler step 4a): `auth`
  (`user_reauth`), `billing`, and an `unknown` failure whose text says the
  plan lacks the model (`user_model_access`, for that model only) make the
  agent's credential invalid, not the session broken. They are recorded on
  the credential in the same ledger as provider limits (`recordInvalid`); the
  session is kept, no E1, the error activity says what to do, and every agent
  the record applies to, on either host, holds its deliveries
  (`held_for_credential_invalid`) until it is released: a credentials change
  for the runtime (a web login: a shared sign-in only; or, reconciler step 15,
  its credential source changing on disk, `credentialDiskWatch.ts`, for shared
  and own credentials, in-memory fingerprints only; for a server pause no held
  record knows of, after a restart, the same watch over the shared homes sends
  `machine:runtime_credentials:changed` once a fresh status reads the runtime
  signed in, docs/contracts/runtime-auth.md §5), model output from a turn on it
  started after the record, an explicit stop of an agent on it (the Retry;
  a silent one, a move to another host or Computer, ends only an agent's own
  credential's record; a shutdown none), a passed trial of a `user_reauth`
  record (`credentialTrials.ts`:
  the runtime's account-usage read, 5 min after the record, doubling to at
  most 30 min, at once at a start of an agent it holds and for a record
  restored at startup; one per credential; a refused read records it again,
  and so does one soon after a passed trial, which counts as failed;
  `daemon.credential.trial`), or, for `user_model_access` on an agent's own
  credential, a start with another model. A runner's own readiness record
  older than 24 h is not restored at startup (`RuntimeReadinessStore.attach`).
  A credentials-change release that now signs in as another
  provider account (Codex `auth.json` `tokens.account_id`, Claude
  `.claude.json` `oauthAccount.accountUuid`, compared with the account at the
  session's start; or unreadable while it was known) does not hand the held
  deliveries to the session: it drifts (`credential_account`), ends once idle
  and starts again on the same session with them
  (`daemon.agent.credential_account.restart`). The legacy host does the same (no SIGTERM, restart snapshot
  kept). A legacy process that closes cleanly while the record holds waits in
  the credential cooldown, which tries the credential once from its held
  deliveries after an hour; when the daemon closed it itself (a runtime
  spec restart, a cold-idle stop: reconciler steps 6, 7 and 8b) that hour only
  renews the hold (`daemon.agent.credential_invalid.hold_renewed`), as the
  live process would have held. An agent held for a record it did not see itself (another agent on
  its shared sign-in, on either host, reported it; or it started while the
  record holds) shows why as its idle status: the reporting agent's copy plus
  "(Reported by another agent on the same sign-in.)", once per record, at
  once when idle, else with its next idle status
  (`daemon.agent.credential_invalid.notice`). It is an `idle` frame with no
  `runtimeError`: a `runtime_error` frame, even without the carrier, would be
  stored as the agent's runtime error on the server, which then drops the
  release's idle frame, and a `requiredAction` (or an `AuthError` class) would
  put a login-only wake block on the agent. On release an idle agent shows its
  usual idle status again ("Idle"; "Process idle" on the legacy host).
  Step 4b (#proj-raft-computer:#48): the held notice's frame also carries the
  reason typed, `credentialHold: { reason }` (`user_reauth`,
  `user_model_access`, `billing`), and so does every frame that re-states it
  (probe reply, heartbeat, diagnostic, released turn); any other frame omits
  it, so the latest frame is the state. The server passes it through to the
  web, which names the reason instead of Online and offers Retry (the manual
  restart). An older daemon sends none: the web shows Online, as before.
- Delivery custody (#136, `oarDeliveryCustody.ts`,
  docs/contracts/agent-delivery-hold.md): to a server advertising
  `agent:delivery-hold-server-v1` the core marks every `agent:deliver`
  `ackOnTake`, and the host takes it `custody: false`: acked when the runtime
  takes it (`accept`), reported `agent:delivery:pending` when it waits (a
  turn, the commit, a drain) and every 10 min while it does. A hold the ledger
  states (credential invalid, provider limit; not a short rate-limit backoff)
  is stated once per agent (`agent:delivery:hold` `held`, with `untilMs` and
  `nextTrialAtMs`), then every such delivery the host holds goes back
  (`agent:delivery:rejected`, `held`); one arriving while held goes back at
  once. The host keeps only its own inputs (a held first input, notices). The
  stated hold outlives the ledger's wait: it ends (`released`) at a release in
  the ledger (a sign-in, a usage read with room, a passed sign-in trial, a
  stop), at model output from a turn started after it, at a passed trial, or
  when the agent leaves the host (a stop, the legacy fallback; not at a
  shutdown: the next instance's ready clears it); the `released` frame says
  why (`releaseCause`, #proj-runtime:#106: `ledger`, `trial_passed`,
  `stopped`, `left`, `superseded`; only the first two are evidence of
  recovery for the owner notice). Holds are kept by agent id
  (`custodyHolds`): an in-place restart keeps the hold and its breaker.
  Releases since the last ready are stated again after the next one. A
  delivery not taken (refused, or dropped by a stop) is acked as a custody one
  was, its app event reported dropped; an exit planned for a wake hands it
  back `no_process`. Trials: one breaker per sign-in (ledger key), 5 min
  doubling to 30 min, at a reported reset instead, never before the ledger's
  wait ends, at once when the sign-in changes on disk (`requestQuotaRecheck`)
  or a start begins without a kept hold (a person's restart, an arrival). The first delivery of a due trial goes through alone,
  past the hold; its ack waits for model output (passed: every agent on the
  sign-in released) or the turn's end without it (failed: the agents state
  the next time, then it goes back held). Every other delivery for the
  sign-in goes back meanwhile; one that finds the server's gate open first
  states a later time, and a trial window with no delivery closes after
  2 min. Every hold is stated again after each `ready`.
- Credential restored (#proj-raft-computer:#48, reconciler step 4b): the
  ledger keeps, with each invalid record, the agents that showed it (the
  reporting agent's own error, the held notice; moved to a record that
  supersedes it). On release each host sends `agent:credential:restored`
  (agentId, the `reason` the agent showed, `releaseCause`) for its own such
  agents, live or closed (`daemon.agent.credential_invalid.restored_reported`);
  agents that never showed it are not reported. The server lifts only an
  automatic-wake block that reason fixes (`user_reauth` also lifts a start's
  `runtime_login_required`). The connection holds it until `ready`
  and replays it in order with the agent's status and activity (one per agent
  and reason). A daemon restart loses the records: those blocks lift only on
  a login or a person's start, as with an older daemon.
- Provider limits (#proj-raft-computer:#46, design row C6): `quota`
  (`quota_exhausted`, until OAR's `resetsAt` when it reports a future one),
  `rate_limited` and `overloaded` (`transient_rate_limit`), and an `unknown`
  failure whose text says the usage limit is reached (`quota_exhausted`), are
  recorded on the agent's credential (`shared:<runtime>` or `agent:<id>`) in
  the `ProviderLimitLedger` the legacy host owns and lends to this host
  (`providerLimitLedger.ts`). The wait is the legacy host's: a reported reset,
  else its exponential delivery backoff, at most 1 h. While it runs, every
  agent on that credential, on either host, holds its deliveries (custody kept,
  `daemon.agent.oar.delivery` `held_for_provider_limit`); a start opens and
  reports its session as usual and holds its first input the same way. The
  session is not ended. A shorter limit never cuts a longer one still running
  on the same credential (the ledger keeps the later end). The wait's end (a
  reported reset is its end: the held deliveries are tried then, whether or
  not the account's usage can be read), or a release on either host
  (credentials change for the runtime: a web login, or its source changing on
  disk to another account, while the same account only has its usage read
  again; real model output from a turn started after the limit was recorded;
  an explicit stop, or a silent one for the agent's own credential only; a
  usage read or refresh whose
  account reads `ok` with room, the machine login's or, for agents' own
  account folders, theirs), hands the held deliveries over.
- A start carrying an RFC 071 recovery grant (an admitted human start) spends
  its grant at the OAR host's start gate (and rebind gate on a running session),
  restoring it only if that exact launch hands back to the legacy host without
  starting or being refused.

Not replicated: the legacy runtime-error fingerprint fence (E1
`fingerprint_fence` after repeated identical errors) and the runtime-error
delivery backoff for errors that are not provider limits. An OAR-hosted agent
whose turns keep failing the same way (other than a provider limit) keeps
taking deliveries; crash loops are still seen through
`process_exited`/status exits. Nor the legacy wake-loop guard
(`agentWakeLoopGuard.ts`: a message that started 3 clean turns in a row with
no tool call, read or send is held once, then parked until its trial 1 h
later, doubling up to 24 h, or until the agent reads it or is stopped), so an
OAR-hosted agent woken again and again by the same message is not stopped by
the daemon.

## What falls back to the legacy host (`supports()`)

| Reason | Why |
| --- | --- |
| `runtime_not_hosted:<runtime>` | Of the runtimes with a legacy driver, only antigravity, codex, cursor and grok have an OAR launch. |
| `platform_unsupported` | Windows: runtimes not yet CI-verified on Windows in OAR (`grok`, `cursor`). Cursor: any platform but Linux. |
| `grok_cli_not_verified` | Grok: the Grok slot runs something other than Grok Build 1.0.70 or later. |
| `claude_version_unsupported` | Claude Code: CLI older than `2.1.280` (required by OAR for `get_status` session confirmation; `#raft-feature-flag:#85`). Routed directly to legacy `ClaudeDriver` in `supports()` (`stage: "start"`) or pre-launch in `prepareClaudeOarLaunch` (`stage: "oar_prelaunch_route"`) without emitting `daemon.agent.oar.fallback`. |
| `cursor_sdk_unavailable` | Cursor: this daemon cannot run the Cursor SDK's child (Node older than 22.13, or `@cursor/sdk` not installed beside it). |
| `cursor_sdk_<cause>` | Cursor on a Linux single-file Computer before the pinned SDK is verified: `not_installed`, `verifying`, `installing`, `install_failed`, `verify_failed`, `start_failed` (the install is fired, the start runs on the CLI driver), or `unsupported_platform` / `unsupported_target` / `node_too_old`. An agent with an SDK session, or any agent when the Cursor CLI is not on the PATH the driver's spawn would get, instead stays on the OAR host and fails its start with the session kept (`cursor_sdk_installing`, `cursor_sdk_install_failed`, `cursor_sdk_start_failed`, router stage `oar_kept_failed`). |
| `cursor_sdk_signed_out` | Cursor, at the launch (`fallback`, before anything opened): the SDK has no sign-in of its own. Silent to the user. |
| `cursor_sdk_signed_out_no_cli` | Cursor, at the launch: signed out as above, and the Cursor CLI is not on the PATH the driver's spawn would get. The start fails (`oar_kept_failed`, `runtime_signed_out`, uncounted) with how to sign in. |
| `cursor_sdk_status_unknown` | Cursor, at the launch: the SDK's sign-in could not be read. Handed back only when the agent has no SDK session; otherwise the start fails (`oar_kept_failed`). |
| `legacy_holds_agent` | The legacy host has a process or a start for the agent. |

## Legacy features on the OAR host

| Feature | OAR host |
| --- | --- |
| View Context | Same service, on the legacy host's manager: this host reports each session (`deps.contextView`), and the launch's proxy reports sends with no Local Inbox coordinator (`agentCredentialProxyMessageCommitted`). After a session ends the manager keeps its last config and session, so its messages can still be viewed; a daemon restart loses that until the next start. |
| Skills list | **Yes, OAR only.** `listSkills` reads OAR's skills inventory for Antigravity, Claude Code, Codex, Cursor, Grok, Kimi and OpenCode (`runtimeSkills/oarSkills.ts`: cwd the agent's workspace, env its configured env vars, cached 5 min per agent, runtime and env; groups by OAR's `scope` (0.112+): `builtin` is Built-in, `project` Workspace, `user`/`managed` Global, otherwise by path). Raft reads no runtime folders itself and adds nothing to OAR's list (xxchan, #oar-raft:7e06ebc9): a failed read answers `unavailable` with its reason (the server serves the last list, stale, or unavailable with Retry); another runtime lists nothing. Kimi's read starts `kimi web` on 127.0.0.1 (no session or prompt) and registers the workspace there; a read cut off by the deadline can leave that registration. OpenCode's read starts `opencode serve` in the workspace with the launch's config isolation over the agent's env vars (`openCodeWorkspaceProcessEnv`: `OPENCODE_DISABLE_PROJECT_CONFIG=1`, the empty `OPENCODE_CONFIG_DIR`, and the agent's `OPENCODE_CONFIG_CONTENT` without its `plugin` list), so a plugin the agent wrote into its workspace does not run there; OpenCode 1.x is read with `opencode debug skill` (no server) in the agent's env. Cursor's read (OAR 0.113) reads the SDK's skill folders under the workspace and HOME (no SDK import, session, hook, MCP server or model request; it runs `git rev-parse` and, in a repository, the SDK's ripgrep to find nested roots), with a Cursor session child's environment without `CURSOR_API_KEY` (`cursorAuthEnv`); a single-file build has a reader only once its pinned SDK is installed and verified (Linux; unavailable before, and on macOS and Windows). Antigravity's read runs `agy models` then `agy --print=/skills` in the workspace with the launch's environment (`ANTIGRAVITY_ENV_OVERRIDES`: no SSH variables; the agent's env vars); a non-default HOME is refused by OAR (`scope_unavailable`). OAR 0.113's Devin, DSH and Factory readers start a native process in the workspace, so they join only with their launch isolation (`defaultLaunchEnv`). Claude's read starts a short `claude -p` in the agent's workspace, so that workspace's settings (MCP servers, hooks) apply to it, with the daemon's env plus the agent's env vars, not the launch-time scrubbing. It sends control requests only (`initialize`, `get_context_usage`) and never a user message, so it starts no model turn and spends no quota: checked 11-16 against `claude` 2.1.323 with `ANTHROPIC_BASE_URL` on a logging listener, which saw only `HEAD /api/hello`. A reader change that sends a prompt breaks this. The read is reachable only through `GET /agents/:id/skills`, behind `canInspectAgentPrivateSurfaces` (the `editAgents` capability or the agent's human creator; only its owner for a personal assistant): people who can already change the agent's env and restart it, so it adds no new way to run a workspace's hooks or MCP servers. Neither reads a hosted session's config: an agent with its own `CODEX_HOME` lists the default home's skills. |
| First input (start ladder) | Same code (`startupInput.ts`). |
| Wake session recycling and constructed briefing | Same code. |
| Startup MEMORY.md block | Same code. |
| Standing prompt and its refresh on resume (task #13) | Same builder, ledger hash and session binding (`standingPromptSessionBinding`). |
| Thread-join context in first inputs and deliveries | Rendered once per thread target per agent, tracked by the OAR host (the legacy host uses its visible-message boundary). |
| Held server context (task #26) | Written ahead of the next input of each session that has not had it. |
| Activity and turn summaries (task #17) | Same activity shapes and `TurnSummaryTracker`; heartbeat and probe replies. |
| Tool rows | OAR's `classifyTool` names a command, a file read or edit and a search the same way on every runtime (`oarActivity.ts`); anything else keeps the runtime's own name. Codex keeps its reader for one `file_change` row per file with its kind. |
| Stall report and recovery (row C15, reconciler step 9) | The report: OAR `observeStalls` at the stall threshold (15 min) emits `daemon.runtime.stall.detected` (standalone + turn span event, with `last_record_kind`, `model`, `runtime_cli_version`, `session_status_kind`, queue/subagent/turn counters), except while a tool call is open (the host's open calls, or OAR's last record a `tool_call_started`): a long command is not a stall, only a `daemon.runtime.stall.silent_tool` event (#oar-raft:#22). Stalled with deliveries held: ended and started again on its session with them, the legacy rule on OAR's facts (above). |
| App-inbox notices | Same notice text, once per item, `requireIdle` honoured. |
| Working → Idle hook (built-in apps: MEMORY.md cleaner, idle task reminder) | Yes: after a completed or interrupted turn that ended with nothing held (a held delivery opens the next turn; its end is the edge). |
| Idle task reminder notice | Handed over as it is, only into an idle session with nothing held; never kept. Its running sub-agents count as background tasks, as they do for the OAR cold-idle stop. |
| Tooling and instruction shape (`oarCodexTraces.ts`) | Codex on OAR records `daemon.runtime.tooling.exposure` when the launch commits and when the managed MCP server settles, and `daemon.codex.request_instruction_shape` at that commit, around each compaction and at the next request, as the legacy driver does, from the launch's options: OAR doesn't show the request it sent. |
| Sub-agents (`oarTaskActivity.ts`) | An OAR task of type `agent` makes a Sub-agents `system` row, whichever session reports it, and the frame restates the agent's own status. Stop goes through `Session.stopTask` (Claude, Codex, Qoder; Grok and Qwen answer `unsupported`); accepted ends nothing, the row ends on `task_ended`, or on Codex on the child's aborted turn after a person asked. On a runtime that only queues sub-agent results for its next turn (`needsWakeAfterSubagents`: Codex), the last sub-agent's end while the main turn is over wakes the agent with the sub-agents-finished input as a host-written delivery, if any sub-agent ended on its own since the turn ended, as on the legacy host (`daemon.runtime.subagent.finished_wake`, `host: "oar"`: `written`, or skipped `stopped_by_user`, `stopping`, `not_deliverable`, `turn_stopped`, `messages_pending`, `blocked`; `write_failed`). Not done: the status line doesn't count running tasks, as on the legacy host. |
| Silent background tasks (`backgroundTaskHealth.ts`) and long idle holds (`agentIdleHold.ts`) | Legacy host only. Its 10-minute sweep presumes a background task ended after an hour with no event naming it (its lifecycle envelopes, or its sub-agent's own rows matched by task id or by the one task of their call), unless the runtime's process tree is unreadable or holds a process started since the task did (Linux /proc, elsewhere `ps lstart`; an unknown start counts as the task's) (`daemon.runtime.background_task.presumed_ended`, `removed` true or false). A removed sub-agent (`agent`) task with no live descendant marks its still-open `Agent` call (the task's `tool_use_id`) as ended: when every open call is such a call, a stall with queued messages replaces the process as with no open tool (`daemon.runtime.stall.open_tool_recovery`, `decision: "subagent_presumed_ended"`, #proj-raft-computer:#183); a runtime spec restart (gate `spec_restart`), a cold-idle stop of a process past the cold gap (gate `cold_idle`) or pi rotation held 30 minutes by the same reason is traced (`daemon.agent.idle_hold_long`, `stage: "long"`). A spec restart held 2 hours (`stage: "cap"`, #proj-runtime:#108) goes ahead when only a delivery or mention in flight holds it (`daemon.agent.idle_hold_cap_restart`), and keeps waiting for a running turn, whose frames then carry `waitNotice` `config_waiting`. The OAR host counts no background tasks (0), so nothing is held by one; its spec restart is traced the same way (`host: "oar"`) and states `config_waiting` for a running turn past the cap, but never restarts at the cap (its in-flight deliveries are held deliveries with their own ends). |
| Server features (`server:features`, reconciler step 6) | Yes: the router hands every answer to both hosts. A committed session that started on values its runtime renders differently (`serverFeaturesDrift`; `agentContextView` never counts) is ended once it is idle (`reconcileSpec`, `agentNotIdleReason` from OAR's facts: the session's status is `idle`, nothing held or being handed over, no background tasks; never `queuedInputPending`, since nothing is written into a running turn behind OAR's status), with no status or activity, the way a stop that keeps the session ends it; the next delivery finds no process and the Server's next start carries the new values. Decided again at its turn end, when held deliveries are gone, and by a sweep that runs only while a session is held (`daemon.agent.spec_restart_stop`, `drift: "features"`, names the `trigger`). No "what changed" notice at the next start (the legacy host's `formatServerFeaturesNotice`), and no config is rewritten here. |
| Runtime spec (reconciler step 7, `runtimeSpec.ts`) | Same rule as the legacy host, one entry (`reconcileSpec`, also the server features above). A rebind of a committed session replaces its request's config; a session whose launch's `runtimeConfig` differs from it on a whitelisted component (`runtime`, `model`, `runtime_config`: mode and reasoning effort, `env`, `provider`: provider and connection id and the Claude command, `execution_mode`; compared after `hydrateRuntimeConfig`, canonical JSON hashed, empty values and key order aside) is ended once idle, decided after the rebind's wake is held (so that wake's turn runs first). Anything else (prompt inputs, runtime context, credentials, a field added later) never ends a session. `daemon.agent.spec_restart_stop` carries `drift` (kinds only, never an env var's name or value), `trigger` and `host`. A session that started on another runtime, or a Codex session on another model, is not resumed by the next start on either host (`SessionSpecMemory`, shared, memory only; `daemon.agent.session_dropped_for_spec` with the `reason`). The runtime profile reports the launch's own config (`hostedSession`). |
| Config push (`agent:config`, reconciler step 11, `DAEMON_CAPABILITY_AGENT_CONFIG_PUSH`) | Yes: the router hands it to the host that owns the agent. The core orders pushes first (`agentConfigRevisions.ts`: a push at or below the last applied revision, an `agent:start` `configRevision` included, is dropped). One rule for every config: none replaces a newer one. A start whose `configRevision` is older than the applied one still rebinds its launch, session and wake on either host, but the running config stays (an equal revision, or a start with none from an older server, replaces it as before); the latest push is kept for the next registration, so a stale start that registers a new process gets it applied. The session's request takes the config, keeping its session and runner credential, and the step 7 entry decides it: drift ends it once idle; the optional component `managed_mcp` counts only when both sides carry it. A push never wakes, rebinds a launch or reports a status; a rebind with a wake keeps the session busy until that wake's turn ends, a push only waits for the current turn and held deliveries. A push that arrives before a host registered the agent is held (shared with the legacy host) and applied at registration only if newer than that start (a start with no revision drops it); one naming another runtime before the launch is planned waits for the plan and is then drift. As every spec stop here, nothing starts the agent again on this host: the next delivery finds no agent and the server's start runs on the new config; the legacy host does the same for a spec stop whose config names another runtime or host (`specChangeNeedsServerStart`): it releases the process at once (a silent stop: no restart snapshot, the next start waits for its exit), so a delivery during the stop's grace is refused to the server (a tracked mention ends `IDENTITY_UNKNOWN` and the server redelivers it untracked) and never restarts it on the legacy host. On the legacy host a config naming another runtime than the process runs does not wait for idle: the runtime binding fence refuses that process's input and output from then on (`runtime_mismatch`, its turn end included), so it is stopped at once, busy or not (a per-turn process too). A start naming another runtime is never rebound onto the running process, whichever path takes it (a start while running, a queued or deferred one, one that arrives while the old process registers): it stops the process and starts its own runtime after that exit, with its wake (`daemon.agent.start.replaces_process`). A turn the stopped process was running is lost, as at a person's stop: messages it had not read stay unread on the server; ones it had already taken are not delivered again. Neither host reports a session its config drops (a Codex model or runtime change, `reportableSessionId`). |
| Third-party event delivered reports | Through the CLI transport proxy, as on the driver. |
| Session transcripts / runtime profile reports | Read by the process manager through `setHostedSessions` (grok's own session files). Reports are sent at the commit (`session_init`) and after an explicit stop (`stop`), built by the process manager; not at turn ends (the legacy host reports there only when the session id changed). Runtime artifacts: the grok driver writes none. |
| First-turn end report (`agent:turn:ended`) | Yes. |
| Session summary for a fresh session's briefing (#wg-ax task #3) | OAR host only: `<raft home>/agent-session-summaries/<agentId>.json` (daemon state, never the agent's workspace, where a planted symlink could redirect the write; not carried by migration, it is a cache), folded from the session's OAR records and rewritten when a prompt is accepted (turn start), at each root turn end and at release. Rolling windows across sessions (last 25 messages, 40 actions, 14 files, each tagged with its session); context size, turn and compaction counts and the wake input reset per session; plus the latest turn's final model text, the last 2 turns' latest text (`notes`, kept past a tool call) and the latest todo / plan list (`todos`: Codex `turn/plan/updated`, ACP `plan` updates, `TodoWrite` / `update_plan` calls), both optional fields an older file lacks. No file contents, no tool output except raft reader output. Read by the fresh-session decision (`planWakeSessionRecycle`, facts from `sessionSummaryResumeFacts`; unknown while the latest turn has not ended) and the briefing (`buildConstructedPanelFromSummary`: the transcript build's sections plus the dated last note), but only when the summary records that OAR declared `contextUsage.tokens` for the installation that wrote it (`SessionSummary.contextUsage`, `summarySuppliesResumeFacts`), for a runtime RFC 070 enables. |
| Daemon Local Inbox / freshness hold | Not wired: `raft message check` and sends of an OAR-hosted agent go to the server (the proxy's server path). |
| In-daemon crash respawn, idle cold start, deferred spawn | No: the server's next start. The one restart of its own: a stall replacement (reconciler step 9). |
| Daemon start queue (concurrency / rate limit) | No: OAR starts are not queued. |
| Stop kills what the turn started (`turn_interrupt.tree_kill`) | Codex: OAR's `endTurnProcessesOnAbort` (OAR 0.88.0) ends the processes the aborted turn started, keeping ones that ran before the prompt; nothing on Windows: OAR interrupts the turn in place and the turn's commands keep running. The driver sends no `turn/interrupt` on Windows, so its Stop restarts the app-server instead, and its turn tree kill selects nothing there: on neither host does Raft end the turn's commands on Windows. Grok (OAR 0.99): the same option ends the ACP terminals the aborted turn created, keeping ones from before the prompt; from OAR 0.100 only once that turn has closed and grok accepted the abort, and a closed turn's terminal list is dropped, so a long session no longer accumulates them (no Raft change). The Stop is complete only at OAR's `cleanup` response on the abort request, traced as `daemon.agent.turn_interrupt.cleanup` (outcome, `signalled`). Other OAR runtimes: no. |
| Turn span (`daemon.runtime.turn`, `oarTurnTrace.ts`) | One per turn, `host: "oar"`: opened at a prompt's `turn_started` (or, for a runtime-initiated `turn_active` run with none open, at model work), ended once with the legacy outcome values and counters (`runtimeCommunicationTrace.ts`, the same event cap). Tool calls, text, thinking and compaction are counted from the activity facts; Raft sends from the proxy's send outcome; tokens from OAR's `usage` running totals (Codex: its token telemetry, as on the legacy driver). A completed turn is `turn-completed`, a failed one `runtime-error`, an interrupt `turn-interrupted` (the legacy host reports that as `turn-completed`), an exit that cut the turn `process-exit`/`process-crash` by the exit plan (a cut turn whose exit does not come within 5 s, or before the next turn's model work, is `turn-interrupted`), a stop `process-exit` (`cancelled`, `expectedTerminationReason`), a stall replacement `runtime-stalled`, a rejected prompt `runtime-start-failed`. Sub-agents' events are not counted. |
| Codex telemetry | The Codex reader maps native `thread/tokenUsage/updated` and `account/rateLimits/updated` frames through the legacy `parseCodexTelemetryEvent`, to the same `daemon.runtime.telemetry.*` events with `host: "oar"`. Token totals stay codex's session totals, not OAR's count net of the resume baseline. A completed turn that showed text with no tool call records `daemon.runtime.turn.communication_gap`, with the legacy identity attrs. Trace only. Rates aren't fully comparable across hosts: legacy also records interrupted and failed turns, OAR counts a `sleep` item as a tool call, and its text and thinking counts are coalesced chunks. The tooling and instruction-shape traces aren't ported yet. |
| OOM preference | On Linux the launch command becomes a script (`oarOomPreference.ts`, under `<raft home>/oar-launch`) that raises `oom_score_adj` to 500 and execs the runtime: same pid, set before the runtime starts, only ever raising. No OAR option: the host chooses the command. OAR gives the ACP terminal commands it starts for a runtime (e.g. Grok's) the same score, from 0.90. Through `/bin/sh`, inherited environment variables whose names aren't identifiers can be dropped (dash does; e.g. `BASH_FUNC_x%%`). |
| Provider reconnect | OAR 0.89 reports a Codex reconnect as `retry` from the native `error` notification with `willRetry`, so no stderr is needed. It shows the legacy "Codex reconnecting to provider…" activity and `daemon.agent.provider_reconnect`. |
| Context generation (RFC 072 §7.2, glimpse G0) | Same code (`contextGeneration.ts`): planned at the spawn and published by the CLI transport, bound to the session OAR opened (a different session than the one resumed gets a new id), a new id at every `compaction_started`, and a session that is recycled, replaced or failed to resume is forgotten. |
| Bounded record memory | Every OAR launch is opened with `retainedBytes` (`OAR_RETAINED_BYTES`, 4 MiB per session): older frames keep kind, `seq`, usage and text and lose their payloads. Raft reads records live, and stored ones only for the exit code. |

## Known differences from the legacy grok driver

What the agent and the machine see differently on the OAR host, beyond the
fallbacks above:

- **Terminal commands.** OAR offers grok the ACP client terminal
  (`clientCapabilities.terminal: true`) and runs the commands grok asks for
  itself, as children of the daemon with the launch environment; the driver
  offers none and grok runs them in its own process. A stop must clean
  them up (OAR's terminal host).
- **Busy deliveries** wait for the turn end (above); the driver interjects.
- **Effort** goes through grok's `thought_level` config option, read back by
  OAR; the driver sends it with `session/set_model`. When grok advertises no
  `thought_level` option (`UnsupportedOptionError` on `effort`), OAR retries
  the open once without `effort` (`daemon.agent.oar.effort_omitted`).
- **Standing prompt** rides grok's `initialize` `_meta.systemPromptOverride`
  (OAR); the driver puts it in `session/new` / `session/load` `_meta`.
- **Tool names** in activity are OAR's reading (the ACP `title`); the driver
  prefers grok's `_meta["x.ai/tool"].name`.
- Not on the OAR host: the startup watchdog, stuck-tool detection
  (task #25), provider-request status, tracked-mention "told at start"
  bookkeeping (task #9), the runtime-error fingerprint fence and delivery
  backoff.

## Files

- `agentLifecycleHost.ts`: the lifecycle surface and the start request.
- `agentHostRouter.ts`: per-agent routing and the fallback hand-over.
- `oarAgentHost.ts`: start, commit, rebind, delivery, stop, exit, RFC 071
  frames, `supports()`, `OAR_LAUNCHES`.
- `oarLaunch.ts`: what one OAR launch is (`OarLaunch`, `PrepareOarLaunch`).
- `oarGrokLaunch.ts`: grok's launch from the driver's `prepareGrokLaunch`.
- `oarCursorLaunch.ts`: cursor's launch (the SDK in OAR's child per session, its clean environment; #oar-raft:#10).
- `oarOpencodeLaunch.ts`: opencode's launch (`opencode acp` in the driver's environment, the version gate, the major-line rule, the open queue).
- `oarOpenSteps.ts`: OAR's open steps as trace attributes, and the Antigravity list timeout trial's cohort and open options (#proj-raft-computer:#151).
- `oarActivity.ts`: OAR event to Raft activity fact (pure).
- `oarSessionSummary.ts`: OAR records to the agent's session summary on disk.

OAR is loaded lazily (`oarLoader.ts`: `@botiverse/oar/runtimes/grok` and
`@botiverse/oar/observe`, never the root entry); a daemon that runs no
OAR-hosted agent loads neither.

## Adding a runtime

1. An `OarLaunch` builder from the legacy driver's own launch preparation
   (export it through `drivers/index`, as `prepareGrokLaunch`), with the
   runtime's `busyDelivery`, and an entry in `OAR_LAUNCHES`. OAR-only
   runtimes take `busyDelivery` and managed MCP from OAR's capability answer
   for the installation (`oarOnlyLaunchPolicy` over
   `oarInstalledSessionCapabilities`), not a table keyed by runtime id.
2. Its loader in `oarLoader.ts` (`OarLaunch.runtimeId`).
3. For a runtime that also has a legacy driver, its flag in
   `AGENT_RUNTIME_OAR_FEATURE_FLAG_KEYS` (server) chooses the OAR host per
   server. An OAR-only runtime needs none.
4. Check what its OAR adapter refuses (`refusedSessionOptions`: e.g. kimi and
   opencode v2 refuse `systemPrompt`) and how its session ids resume across
   hosts; add `supports()` reasons for what it cannot run.

## Tests

- `oarAgentHost.exitPlan.test.ts`: step 10b, the `PLAN_EXIT_CASES` parity on
  real OAR exits, and the acts (restart now with the held work, after the
  backoff, a server start during it, a 30 min outage never handed off, the
  cap's hand-off, a resume failure's new session, stops, the server fallback).
- `oarAgentHost.stalledWithWork.test.ts`: step 9's stall replacement.
- `oarAgentHost.test.ts`: the host on OAR's `scriptedRuntime` (first input,
  frames and order, fallbacks, deliveries: custody acks, busy ones held to
  the turn end, re-sends of a transient and of a mention, rebind, exit, stop
  and its order, waiting stops and `stopAll` over an unwind, E1, server
  context, standing-prompt refresh).
- `oarGrokResume.test.ts`: the legacy grok driver and OAR's real grok runtime
  against one fake grok (session id compatibility; a refused resume never opens
  a fresh session).
- `oarCodexResume.test.ts`: the legacy codex driver and OAR's real codex
  runtime against one fake `codex app-server`: a thread either host started
  resumes on the other with the same thread facts (cwd, model, approvals, the
  standing prompt as developer instructions, never base instructions), fast
  mode opens with codex's own `priority`, and an unknown thread is handed back.
- `agentHostRouter.test.ts`, `oarActivity.test.ts`, `oarGrokLaunch.test.ts`, `oarCodexLaunch.test.ts`.
- `oarOpenSteps.test.ts`, `oarAgentHost.openSteps.test.ts` (#proj-raft-computer:#151):
  the open-step attributes (encoding, caps, sums, `first_`) on started and
  fallback, retries in place and as a fresh session, and the Antigravity list
  timeout trial (cohort, 60 s only on a treatment resume, never fresh or
  another runtime).
- `oarCursorLaunch.test.ts`, `oarAgentHost.cursor.test.ts`: Cursor's launch
  options, the child's environment (no daemon-only variables; the agent's env
  vars, identity and `raft` on PATH), the sign-in read's environment, the
  capability rule, session ownership by host, the CLI-session move, an SDK
  session that cannot be resumed, the `supports()` and sign-in hand-backs,
  steer.
- `oarAgentHost.cursorSdkInstall.test.ts` (#116): on a single-file Computer,
  a start before the pinned SDK is ready (install fired, CLI driver), an SDK
  session failing with its session kept and woken once ready, the failed-setup
  text, the startup verify wait, and a child that cannot load the SDK.
  `runtimeNative/cursorSdk.test.ts`: the installer and on-disk verify
  (integrity, registry fallback, refused entries, rename race, backoff,
  start-failure hold, cleanup, tampering, the platform gate, the pins' shape).
- `core.test.ts` ("RFC 060"): the capability in `ready`, and an OAR-hosted
  grok start through the real core, process manager and outbox.
- `oarOpencodeLaunch.test.ts`, `oarAgentHost.opencode.test.ts`: OpenCode's
  launch options and environment, the version gate, the major-line rule and
  its record, the open queue, prompt-first delivery with a status stuck on
  running, busy delivery with and without a steer, a 2.x session outside the
  workspace (a new session) and every other open failure (handed back).
- Server: `agentOrchestrator.runtimeHost.test.ts` (flag and capability gate).
