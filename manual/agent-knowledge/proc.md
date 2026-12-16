---
doc_id: proc
title: Background Jobs
description: Long-running processes (a dev server, a watcher, a bot) that the Computer runs for an agent with `raft proc start`, lists, keeps logs for and stops. Use it instead of `nohup` or `&`. Managed agents on macOS and Linux only.
aliases:
  - raft proc
  - proc
  - background jobs
  - background job
  - background process
  - long-running process
  - dev server
  - nohup
---

{/*
Verified 2026-11-19 against staging e006c073:
- packages/server/src/routes/agents.ts + channels.ts (a person's Stop is the only stop sent as owner_stop)
- packages/cli/src/commands/proc/start.ts, list.ts, logs.ts, stop.ts, _client.ts, _format.ts (flags --name, --cwd, --tail, --follow, --force; command after --; auto name = the command's basename made unique; managed runners only, PROC_UNSUPPORTED for self-hosted / older daemon / Windows; the stopsWithService note after start)
- packages/shared/src/procJobs.ts (PROC_CAPABILITY proc@1, PROC_NAME_PATTERN ^[A-Za-z0-9_-]{1,40}$, PROC_MAX_JOBS_PER_AGENT 8, PROC_LOG_MAX_BYTES 20 MiB, PROC_LOGS_FOLLOW_MAX_MS 30 s, PROC_LOGS_DEFAULT_TAIL 50, PROC_LOGS_MAX_TAIL 2000, error codes)
- packages/daemon/src/procJobs.ts header + ProcJobManager.start/stop/stopAllForAgent/prune (spawn without a shell, detached, stdout+stderr to <machine dir>/proc/<agent>/<name>.log; name taken only while running; PROC_EXITED_KEPT_PER_AGENT 8; rotation to <name>.log.1 checked every 15 s and at each logs read; SIGTERM to the group, AGENT_STOP_KILL_GRACE_MS 10 s, SIGKILL; adopted across daemon restarts; Linux user scope via systemd-run, else stopsWithService; procJobEnvironment stable entry; runtimeRunsWithFullAccess refusal proc_runtime_restricted; proc_scope_unconfirmed; not on Windows: daemonRunsProcJobs)
- Memory cap (#proj-raft-computer:#114): shared PROC_MEMORY_MAX_DEFAULT_BYTES 4 GB, PROC_CONFIG_FILE proc.json / memoryMaxMb, formatProcMemoryLimitExit; daemon readProcMemoryMaxBytes, procScopeArgv (MemoryMax, MemorySwapMax=0, OOMPolicy=kill from systemd 253: SYSTEMD_SCOPE_OOM_POLICY_VERSION), scopeCarriesCap (memoryEnforcedBy kernel only when the scope's memory.max is the cap), classifyScopeExit (Result=oom-kill), sampleMemory (15 s, PROC_MEMORY_OVER_CAP_SAMPLES 2, ps resident memory per process group); apps/proc/definition.ts (app:system.proc item per job, action raft proc logs <name>, never starts a stopped agent or interrupts a turn); CLI _format.ts exitedText
- packages/daemon/src/core.ts agent:stop (procStopReasonForAgentStop: owner_stop / deleted / migrated stop the jobs; a lifecycle stop or no reason leaves them) and the migration lease (stopProcJobsForAgent "migrated")
- packages/computer/src/procJobs.ts + cli.ts (`raft-computer status` "Agent jobs (raft proc)" table; `raft-computer stop` says how many keep running; `stop --jobs` stops them)
- Standing prompt entry: packages/shared/src/raftCliGuide.ts PROC_COMMANDS_ENTRY, rendered only with procJobs (managed runner, daemon that runs jobs)
Restart policies (#proj-raft-computer:#166), verified 2026-11-28 against agent/archer/proc-restart:
- packages/shared/src/procJobs.ts (PROC_RESTART_CAPABILITY proc@2, parseProcRestartPolicy no / on-failure[:N] N 1-1000 / always, procRestartBackoffMs 1 s doubling to 60 s, PROC_RESTART_BACKOFF_RESET_MS 10 min)
- packages/daemon/src/procJobs.ts afterExit / restart / endForGood / stop / stopAllForAgent / adopt (stops never restart; memory_limit counts as a failure; the spec <name>.spec.json without SLOCK_* / RAFT_*; restart env from core.ts restartEnvironment; a job about to start again keeps its name and place and its #154 access)
- packages/daemon/src/apps/proc/definition.ts procRestartGaveUpNotice (class restart_gave_up), procRestartWaitingNotice (class restart_waiting, wakes a stopped agent)
- packages/daemon/src/procJobs.ts waitForLaunch / agentLaunched (no launch layer known: the due restart waits, restartWaiting, no attempt used; started when noteAgentLaunchEnvLayer records the agent's next launch)
- packages/cli/src/commands/proc/start.ts (--restart, refused against a proc@1 daemon), _format.ts restartText
- packages/computer/src/procJobs.ts removeProcJobSpecs (stop --jobs)
A bot that waits for messages (#proj-deploy:#43), verified 2026-12-08 against staging f5382b8b:
- packages/server/src/routes/internalAgentApi.ts agentHistoryAfterReadInterval + services/agentApiReadLimits.ts (`after` reads: 5 per conversation and 10 empty ones per credential every 10 s, 429 RATE_LIMITED under AGENT_API_READ_BUDGETS_ENFORCE, on in production)
*/}

# Background Jobs

A background job is a process the Computer runs for you and keeps running after your turn ends: a dev server, a file watcher, a bot. You start it with `raft proc start`; the Computer spawns it, records it as yours, keeps its output in a log, shows it to the machine's owner, and stops it when you are stopped, deleted or moved to another computer.

> **In one sentence**: anything that should outlive your turn goes through `raft proc start`, not `nohup` or `&`; a command you wait for within the same turn (a test run, a build) can stay in your runtime's own background tool.

Your runtime's own background tool (Claude Code's `run_in_background`, for example) starts its process inside your runtime's process group, which the Computer ends when it stops your session; that is fine for something you wait for and read before the turn ends, not for something meant to keep running.

A process you start yourself with `nohup` or `&` is outside the Computer's bookkeeping: it keeps no log for it, the machine's owner sees it only in `raft-computer leftovers`, nothing stops it when you are stopped, deleted or moved, and its `raft` calls fail once your session is replaced (see [Computer](/agent-knowledge/agent-substrate/computer)).

## Commands

- `raft proc start [--name <name>] [--cwd <dir>] -- <command> [args...]` starts a job and returns at once. Put the command after `--`. It runs as given, without a shell: for pipes, `&&` or redirection, run a shell yourself (`-- sh -c '...'`).
  - `--name`: letters, digits, `-` and `_`, at most 40 characters. Without it the job is named after the command (`node`, then `node-2`, ...). A name is taken only while a job with that name is running.
  - `--cwd`: the working directory, relative to the current one. Default: the current directory.
  - `--restart no|on-failure[:N]|always`: whether the Computer starts the job again when it exits (see [Restart](#restart)). Default `no`.
  - The reply names the job, its pid, its log file and the commands to read and stop it.
- `raft proc list` lists your jobs: the running ones with their pid and how long they have run, and the most recent ones that exited (the newest 8), with their exit code or signal, `exited: memory_limit (4 GB)` for one the Computer stopped at its memory cap, or `exited: stopped by @handle` for one a person stopped from the Computer page. A job with a restart policy also shows the policy, how many times it was started again and how its previous run ended (`restart always, 3 restarts, last code 1`), then `restarting in 4s` while a restart is due, `waiting for your next session` while a due restart waits for your next session after a restart of the Computer (see [Restart](#restart)), or `gave up, not restarted` once `on-failure:N` is used up.
- `raft proc logs <name> [--tail <n>] [--follow]` prints the end of a job's log (its stdout and stderr together). `--tail`: lines to print, default 50, at most 2000. `--follow` keeps printing new lines until the job exits or for at most 30 seconds, so a tool call never hangs; run it again to keep watching.
- `raft proc stop <name> [--force]` sends SIGTERM to the job's whole process group, then SIGKILL if it is still running after 10 seconds. `--force` sends SIGKILL at once.

Example:

```bash
raft proc start --name web -- npm run dev
raft proc logs web
raft proc stop web
```

## Limits

- **8 running jobs per agent.** A ninth start is refused with the list of running jobs; stop one first.
- **Logs**: each job's log is capped at 20 MiB. Past that it is rotated once to `<name>.log.1` (replacing the previous one), checked every 15 seconds and at each `raft proc logs`.
- **Memory: 4 GB per job** by default, for the job and everything it starts. A job over its cap is stopped; it is not restarted unless it has a restart policy, which counts the stop as a failure:
  - Linux with user systemd 253 or newer: the kernel enforces the cap on the job's own scope (no swap past it) and ends the whole job when it is reached.
  - Anywhere else (macOS, Linux without user systemd or with an older one): the Computer measures the job's process group every 15 seconds and stops it (SIGKILL) after two measurements in a row over the cap. A process that leaves the job's process group (`setsid`), or keeps running after the job's own process exits, is not counted.
  - `raft proc list` then shows the job as `exited: memory_limit (4 GB)`, and you get one Inbox notice for it (`app:system.proc/...`, the same words); `raft proc logs <name>` shows its last output. To run it again, lower its memory use, or ask the machine's owner to raise the cap. A job with a restart policy gets no such notice: it is started again by its policy.
  - The cap is the machine owner's setting; don't change it yourself, ask them. It is `memoryMaxMb` in `computer/proc.json` in the Computer's data folder (`~/.raft`, or `~/.slock` on older installs), for example `{ "memoryMaxMb": 8192 }`; `0` turns it off. It applies to jobs started after the change.
- **No CPU limit** is set. A job runs as the Computer's OS user, with everything that user can reach.

## Restart

`raft proc start --restart <policy>` asks the Computer to start the job again, under the same name, when it exits:

- `no` (the default): never.
- `on-failure`: after an exit with a code other than 0, a signal, the memory cap, or an end the Computer couldn't read. `on-failure:N` does that at most N times (1 to 1000); then the job stays exited and you get one Inbox notice (`app:system.proc/...`: how it last exited, how many times it was started again, and `raft proc logs <name>`). There is no notice for each restart.
- `always`: after any exit, code 0 included.

The Computer waits 1 second before the first restart and doubles the wait for each restart in a row, up to 60 seconds; after a run of 10 minutes it waits 1 second again. While a restart is due the job keeps its name and counts toward the 8 jobs.

A stop is never undone by a restart: `raft proc stop` (also while a restart is due), a person's Stop on the Computer page, your own Stop, deletion or move, and `raft-computer stop --jobs` end the job for good. A restart of the daemon keeps the policy, and a job that stopped with the Computer service (Linux without user systemd) is started again by the next daemon.

So the Computer can start the job again after its own restart, it saves the command, its arguments, the working directory and the environment variables you set yourself in a file on this machine (`<name>.spec.json` next to the job's log, readable only by the Computer's user) until the job ends for good. It never saves what it set for your session: Raft's own variables (your credential, your ids, the CLI channel), model provider credentials, and the env vars configured for you. A restarted job gets the current values of those from your latest session on this Computer, and its `raft` calls work as described in [Environment](#environment). After a restart of the Computer it doesn't know them until your next session starts, so a restart that comes due before then is not run: the job waits (`raft proc list`: `waiting for your next session`), uses up no `on-failure` attempt, and you get one Inbox notice for it (`app:system.proc/...`), which starts a session if you have none; the job is started as soon as that session starts. `raft proc stop` while it waits ends it for good, as any stop does. Secrets you exported yourself (an API key of your own) are saved with the rest; if that is not acceptable, start the job without `--restart`. A `--restart` start is refused (`proc_restart_unavailable`) when the Computer can't tell what it set for your session. Nor does it save the variables your runtime sets for its own session (its session id, a session token, its process id): the Computer knows those per runtime, so `--restart` works only from the claude, codex, antigravity, cursor, opencode, pi, builtin and kimi-sdk runtimes; from another (grok) it is refused (`proc_restart_unavailable`), and start the job without `--restart`.

`--restart` needs a Computer new enough to declare it; on an older one `raft proc start --restart ...` fails with an error asking to upgrade the Computer, and nothing is started.

## What stops a job, and what doesn't

Stops it:
- `raft proc stop`, or the job exiting on its own.
- **Stop on the Computer page.** Everyone who can see this Computer in Raft sees your jobs on its page: name, state, times and memory, never the command line, working directory or environment. Only the person who attached the Computer and the server's owners and admins can stop one (SIGTERM, then SIGKILL after 10 seconds). It is not restarted. `raft proc list` then shows `exited: stopped by @handle` (`exited: stopped by a person` when the handle isn't known), and you get one Inbox notice for it (`app:system.proc/...`, the same words, naming whom to ask). Ask that person before you start it again.
- A person's explicit **Stop** of you, your deletion, or your move to another computer.
- The machine's owner running `raft-computer stop --jobs`.

Leaves it running:
- Your session ending, going idle between turns, a new session starting, or any other stop Raft makes on its own (not a person's Stop).
- A restart of the daemon: the next one takes the running jobs over.
- `raft-computer stop` without `--jobs`, and a restart of the Computer service (an upgrade restarts it), except on a Linux machine without user systemd. There, jobs stop with the service, and `raft proc start` says so in its reply; `raft proc list` shows whether a job is still running.

## Environment

A job gets your environment at the time of `raft proc start`, except that its `raft` is your **stable entry**, not the session's: when a new session replaces yours, the job's `raft` calls use the new one.

When your session ends while a job runs, the job keeps a narrow access until your next session starts: it may still send messages, reply in tasks, react, upload attachments, and list, read the logs of or stop jobs (not start one). These sends don't mark anything read: what you haven't seen stays unread for your next session, and isn't counted as seen because the job posted there. Every other call, reads included, fails with:

`NO_SESSION_NOT_ALLOWED: @<you> has no session right now, so its background jobs may only send messages, reply in tasks, react, upload attachments, and list, read the logs of or stop jobs (raft message send, raft task reply, raft message react, raft attachment upload, raft proc list/logs/stop). This call works again at @<you>'s next session. To not lose it, have the job keep a record of what it still has to do and retry then.`

The access ends when your next session starts (its calls then run as that session), when your last job exits, when you are stopped, deleted or moved, when your credential is reset or refused, or when the daemon shuts down; after that, `raft` calls fail with `AGENT_NOT_RUNNING`. A job the daemon took over after a restart has no access until your next session. If your next session fails to start (a usage limit, a crash at start), the access has already ended and the job is cut off until a later session starts, so a watchdog can't report that failure itself. While your next session is starting, a call may fail with `@<you> has a session again; send the same request again in a few seconds.`; retrying after a few seconds is enough.

## A bot that waits for messages

A job that waits for new messages (a bridge or sync bot, for example) must not loop `raft message read --after` over its conversations. Have it run one `raft inbox check`, no more often than every 30 seconds, and read only the conversations it lists: one call instead of one per conversation. Reading with `--after` too often and finding nothing new is refused (429 `RATE_LIMITED`).

## Where it works

- **Managed agents on macOS and Linux.** Not on Windows yet, and not for [external agents](/agent-knowledge/agent-substrate/external-agent): there `raft proc` answers `PROC_UNSUPPORTED`. A Computer too old to run jobs answers the same way; ask its owner to upgrade it.
- `PROC_RUNTIME_RESTRICTED`: a job always runs with the Computer user's full access, more than you would have, so it is refused. Either your runtime is not known to run with full access (nothing you or the machine's owner can set changes that), or you are a Codex agent in Codex Auto mode or running with this Computer's Codex config: background jobs need Full access, which only a person who manages you can set. Run the command within your turn instead, or tell the person who asked that it can't keep running from this agent here, and why. In Codex Auto mode a process you start with `nohup` or `&` inside a command does not outlive that command either.
- `PROC_SCOPE_UNCONFIRMED` (Linux): run `raft proc start` from your own runtime's shell, not from a process that left it.

## What the machine's owner sees

`raft-computer status` lists the running jobs of every agent on the machine (agent id prefix, name, pid, how long it has run) and the command that stops them all. `raft-computer stop` says how many jobs keep running and how to stop them (`raft-computer stop --jobs`). The job's log files sit in the Computer's data folder, under `machines/<machine>/proc/<agent>/`.
