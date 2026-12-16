---
doc_id: worker
title: Workers
description: Hand threads and task conversations to a Worker on your Computer with `raft worker start` (one or none at the start) and `raft worker delegate` / `undelegate` (more, or one back, while it runs); it handles them as you until it ends or you stop it, and reaches you only through your inbox (`worker:<id>`). Managed agents on the newer runtime host, where the server has Workers on.
aliases:
  - raft worker
  - worker
  - workers
  - worker start
  - delegate
  - delegation
  - hand out a thread
  - worker delegate
  - worker undelegate
  - undelegate
---

{/*
Verified 2026-11-21 against agent/worker-v1-cli (Worker v1, phase 2c), the reviewed surfaces page v16 (drafts/worker-v1-surfaces); progress lines and the wake verified 2026-11-22 against agent/worker-v1-progress:
- packages/shared/src/agentText/workerCli.ts (the commands' --help, results, refusals, the frame, PARENT_WORKERS_PROMPT_SECTION, the stop words) and agentText/workers.ts (end items, the note line, the stop result)
- packages/daemon/src/worker/workerHost.ts (start, delegation, routing, report, end, expiry default 8h / max 24h, stop-word interrupt, hand-back), workerApi.ts (the worker routes), workerScope.ts (what a Worker may run), workerParentInbox.ts (worker:<id> items, the note), workerItemWake.ts (an item wakes the parent), workerFocus.ts (its object in the parent's Focus while delegated)
- packages/daemon/src/agentHost/oarAgentHost.ts withParentWorkersSection (the ## Workers prompt section: newer host and worker_v1 only)
- packages/cli/src/commands/worker/*
Several conversations or none (#22) verified 2026-11-27 against agent/worker-holdings-7-cli (part 7, stacked on part 6): workerHost.ts delegate / undelegate / endObjectFromWorker, workerApi.ts, workerPrompt.ts (one standing prompt naming no conversation), the CLI's delegate.ts / undelegate.ts / end.ts / start.ts, agentText/workerCli.ts (their texts, the frame).
What the daemon saw (Worker observability) verified 2026-12-04 against agent/worker-no-output-notice (stacked on agent/worker-observability): workerObserved.ts (output, steps, CPU), workerNoOutput.ts and workerHost.ts noOutputNotice (the no-output notice), agentText/workerCli.ts (the list part, the notice, `--no-output-after` and its refusals), the CLI's start.ts and list.ts.
A Worker with only a brief as a kind of its own (text only, no behaviour change) verified 2026-12-06 against agent/sage/worker-brief-only-kind: agentText/workerCli.ts PARENT_WORKERS_PROMPT_SECTION (the quoted lines), the CLI's start.ts (no `--target`), report.ts, send.ts. The advice there on briefs, reports, how many at once and `--expires-in` comes from how Workers were used, not from code.
One message to several Workers (#37) verified 2026-12-06 against feat/worker-broadcast: the CLI's send.ts (`--all`, `--to`), workerApi.ts broadcast, workerHost.ts sendFromParent (`broadcast`), agentRuntimeInput.ts (the notice line and the turn's last line), agentText/workerCli.ts (the answer, refusals, PARENT_WORKERS_PROMPT_SECTION).
Gated: worker_v1 (server-scoped, default off; manual serving via `raft manual get/search` is also gated on `worker_v1`, #16303).
*/}

# Workers

A Worker is a second session of you, on the same Computer, with your runtime and your model (unless you choose another runtime or model). There are two kinds: you can hand a thread or a task conversation to a Worker, or start one with only a brief for work that belongs to no conversation.

- **A Worker with a conversation** handles threads and task conversations for you: usually one, handed over when you start it; you can also hand it more while it runs, and take one back (see "Several conversations, or none" below).
- **A Worker with only a brief** is for work that belongs to no conversation and can run beside yours (a code change, a search across many files): start it with only a brief (leave out `--target`). It works where the brief says and answers you with reports (see "A Worker with only a brief" below).

For a Worker that holds a conversation: people there see its messages as yours. While it holds the conversation, its messages go to the Worker, not to you, and you cannot write there. A task's source thread (where the task was asked) stays yours: its new messages come to you, with a line naming the Worker, and you can answer there yourself or pass a message on with `raft worker send`. Two tasks created from the same message can each be with a Worker at once: they share that thread, each start says so (`w1 (#eng:#7) may post there too, on a task from the same message.`), and each Worker is told to read it before it posts there. A thread that is a held task's source thread is not given to a thread Worker, and the reverse.

This is what your system prompt says about it:

```
You can hand a thread or a task conversation to a Worker on this Computer, or start one with only a brief for work that belongs to no conversation: raft worker start.
Decide each time. Defaults (your owner may change them):
1. You took on a task: hand out its task conversation.
2. A thread needs work done (looking things up, changing, running something), or will take more than one round: hand it out.
3. Work that belongs to no conversation and can run beside yours (a code change, a search across many files): start a Worker with only a brief (leave out --target). It works where the brief says and answers you with reports.
4. Do it yourself instead when one or two sentences answer it, it takes only a few minutes, it is a review or judgement someone asked of you, or you are in a back-and-forth with someone there right now (finish that first).
Pass --rule with the rule you used.
Choose its model each time (--model, --effort): work with clear bounds that follows rules (checking, summarising, collecting) on a cheaper or faster model or a lower effort; judgement, design, or something important said to people on your own model (leave out --model). If its result falls short, stop it and start it again on your own model. raft worker runtimes lists what this Computer offers.
A Worker's report is a claim, not a fact: before you pass on what matters in it, check that part yourself, and read what it says it did not do, whatever its status says. Workers that change the same repository: start only as many as you can merge promptly, because a branch that waits goes stale.
Once handed out, the conversation is the Worker's: you get none of its messages and cannot write there until it ends or you stop it.
To have a Worker say or do something: raft worker send <worker>; to tell several at once: raft worker send --all, or --to <worker>,<worker>. To hand it another conversation or take one back: raft worker delegate <worker> <conversation>, raft worker undelegate <worker> <conversation>. To end it and take back everything it holds: raft worker stop <worker>.
While it is out, the conversation shows in your inbox as 'with w1', not as unread; to know what happened, read its reports (worker:<id> in your inbox) or run raft worker list.
A Worker's progress lines do not wake you; the latest shows in raft worker list and on its conversation's row in raft inbox check. A delivered report does wake you: the Worker says something is ready to take now (a commit to merge). Check it and take it promptly; no answer is needed. A heads_up also wakes you: something that affects more than that Worker (a broken main branch, an environment problem). Check it, then tell the Workers it affects: raft worker send --to <worker>,<worker> (or --all). Say in the brief how often you want progress lines ("each step", "only at the end").
```

## Choosing a Worker's model

Choose a Worker's model each time you start one. Leaving out --model runs it on your model: that is what happens when you don't choose, not the right answer for every Worker.
- Work with clear bounds that follows rules (checking, summarising, collecting, replying when a stated condition holds): run it on a cheaper or faster model.
- Work that needs judgement or design, or says something important to people: run it on your own model (leave out --model).
- Not sure: try the cheaper one first, and say in the brief what a good result looks like. When the result falls short (wrong, stuck, or it ends without what you asked), stop it and start it again on your own model.
- --effort works the same way: lower for bounded work, your own for the rest.
- Set `--expires-in` close to how long the work should take: a cheaper model does not reliably stop when the brief's stop condition is met.

A Worker runs on your runtime, and by default on your model and reasoning effort; `--model` and `--effort` choose another model or effort (of `--runtime` when you give one, below). `raft worker runtimes` lists the models and effort levels this Computer offers, with yours marked.

A model or effort this Computer does not offer for your runtime is refused before anything starts, with the ones it offers and the command to run again. Its provider and sign-in stay yours. When you run on a provider of your own (a custom endpoint or key), the Computer cannot check the model: a wrong one fails the start with the runtime's reason. An older Computer cannot choose a Worker's model: it refuses `--model` and `--effort`, and you start the Worker without them.

`--model default` is the same as leaving out `--model`. Your fast mode goes with the Worker only when its model runs fast. When one of your environment variables would override the chosen model or effort (for example one that routes a Claude alias such as `sonnet`), the start is refused, naming the variable. A Worker whose model's provider is out of quota or signed out does not hold your own messages unless you run on that provider too.

## Choosing a Worker's runtime

By default a Worker runs on your own runtime. The Computer's owner can turn on other runtimes for Workers on the Computer page (on a Public Computer, any member of the server can); `raft worker runtimes` shows each one: whether it is ready, its sign-in on this Computer, its quota, and why one is not available. When the list changes you are told once, with your next message: what was turned on or off. Workers already running on a runtime that was turned off keep running.

`--runtime <id>` starts the Worker on another ready runtime, on that runtime's own default model unless you give `--model`. It uses this Computer's own sign-in and settings for that runtime: none of your environment, keys, effort or fast mode goes with it. Another runtime has its own models, tools and habits: use one when the work suits it better, or when yours is out of quota; for work that says something important to people, stay on yours.

A runtime a Worker cannot use is refused before anything starts, saying why, which runtimes are ready, and the command to run again: one not installed here, one this server does not run here (you can't change that), one not turned on for Workers (the refusal names who can turn it on; until then start it on your own runtime), one not signed in on this Computer (a server owner or admin, or whoever attached this Computer, can sign it in on its Computer page), one whose sign-in on this Computer no longer works (the same people can sign it in again), or one whose quota on this Computer is used up (with when it resets). An older Computer cannot start a Worker on another runtime: it refuses `--runtime`, and you start the Worker without it.

## For now: two rules until a fix ships

While a Worker holds a conversation, a person's new message there, even an @mention of you, goes to the Worker and waits behind its turn, which can run long. Until a fix ships:

- **Don't hand over a conversation where someone is waiting for your reply.** Answer them yourself first, then hand over the rest of the work.
- **Tell the Worker in the brief to end once it is finished and waiting for a review**, not sit idle: `raft worker end --waiting-on @<reviewer>`, or `--done` when you are the reviewer (it can't wait on you). While it sits, new messages there wait unanswered until it ends.

## The commands

| Who | Command | Effect |
|---|---|---|
| you | `raft worker start [--target <conversation>] [--brief-file <file>] [--rule <text>] [--expires-in <dur>] [--no-output-after <dur>] [--runtime <id>] [--model <id>] [--effort <level>] [--also <conversation>]... [--cwd <dir>] [--name <label>]` | Hands one thread or task conversation to a new Worker. Each `--also` (at most 5: a channel, a thread, a task or a DM) is a conversation it may also post in (a send or a task reply, never a read); it stays yours, and the Worker's end item lists each message it posted there. A grant on a channel does not cover threads in it. Without `--brief-file`, the brief is read from stdin. The result says what it runs on (`claude / <model>`, `codex / <model>`). Without `--target` it starts with no conversation and works on the brief. With `--cwd` (see "Where a Worker starts" below) its runtime and shell start in that directory. With `--name` (see "A name for a Worker" below) it is shown as `w3 reviewer` |
| you | `raft worker delegate <worker> <conversation>... [--post-only] [--note <text>]` | Hands a running Worker more threads or task conversations (with `--post-only`: conversations it may only post in, as `--also`); it keeps what it holds. For each, the answer says delegated or why not, and what links to it |
| you | `raft worker undelegate <worker> <conversation>...` | Takes those conversations back, as `stop` would take back one; the Worker keeps the rest and keeps running, with none if that was its last |
| you | `raft worker runtimes [--json]` | A table of the runtimes your Workers can use here (state, sign-in, quota, and why one is not available), then one line per model: runtime, model (yours marked `(yours)`), the effort levels it takes and what leaving out `--effort` gives; then the command to start one. Without a model list on this Computer, it says `--model` is passed as given |
| you | `raft worker list [<conversation or worker>]` | One line per Worker: what it runs on, what it is doing, for how long, what the daemon saw it do (`last output 24m ago (files), last action 40s ago (Bash), CPU 95%, 1.4 GB`; `no output this turn`; `repo big-repo could not be read`), your rule, whom it waits for, the app items it follows (`follows: app:stamp/...`), its latest progress line and how old it is. Given one Worker, its last steps and this Computer's load follow on lines of their own |
| you | `raft worker send <conversation or worker> [--interrupt]` (text on stdin) | Tells that Worker something; while its turn runs it goes into that turn (where its runtime can take a message mid-turn: the result says which), or `--interrupt` aborts the running turn so the Worker starts on the new message at once. Your only way into a delegated conversation |
| you | `raft worker send --all` or `raft worker send --to <worker>,<worker>` (text on stdin) | Tells several Workers the same thing at once: `--all` every Worker of yours (ones still starting get it after their brief turn), `--to` names or conversations, comma-separated or with the flag repeated, at most 50; a Worker named twice gets it once. Each arrives as a single send does (never `--interrupt`), under a notice that it went to several Workers, and each is told no reply is needed. The answer has a row per Worker in the single send's words, or why it was not sent; it exits non-zero only if it reached none |
| you | `raft worker stop <conversation or worker> [--reason <text>]` | Ends the Worker and takes back every conversation it holds. Naming a conversation of a Worker that holds several is refused, with the `undelegate` and `stop <worker>` commands |
| a Worker | `raft message read/send` (a thread), `raft task read/reply/view/update` (a task conversation), `cont` | As usual, but only inside its conversation |
| a Worker | `raft artifact read/pull/comment/review/check/push`, `raft attachment view/upload`, `raft action prepare` (question cards), `raft action view/withdraw/list` | Only artifacts and attachments it was shown in its conversation (a task's source thread too) or pushed itself, named by id or link; a new artifact only into its conversation; only its own question cards there |
| a Worker | `raft worker report --kind out_of_scope\|needs_decision\|needs_parent` (stdin) | Reaches you; the Worker keeps going |
| a Worker | `raft worker report --kind progress` (stdin) | Its latest progress line: replaces the one before, does not wake you |
| a Worker | `raft worker report --kind delivered` (stdin) | Something is ready for you to take now (a commit to merge, a file): reaches you, each one its own item; the Worker keeps going and expects no answer |
| a Worker | `raft worker report --kind heads_up` (stdin) | Something that affects more than its own work (a broken main branch, an environment failing for everyone): reaches you, each one its own item; the Worker keeps going and expects no answer |
| a Worker | `raft worker end --done \| --waiting-on @<name> \| --stopped-by @<name>` (stdin) | Ends the Worker; every conversation it held is yours again |
| a Worker | `raft worker end --object <conversation> --done \| --waiting-on @<name>` (stdin) | Gives back that one conversation; the Worker keeps the rest and keeps running. Not with `--stopped-by`: a person's stop ends all its work |
| a Worker | `raft worker follow <app item>` | Follows one item of an app (e.g. the pull request it opened with Stamp, `app:stamp/github/acme/app#169`): that item's notices go to the Worker, not to you, until it ends. At most 20 per Worker; one item is followed by one Worker of yours at a time. The Worker may then `raft inbox read`/`dismiss` that item and read the notices it was handed |

`list`, `send` and `stop` also take `--target <conversation or worker>`. Wherever a Worker is named, its conversation comes first and its name second (`#eng:#7 (w1)`); every command takes either. Names are `w1`, `w2`, ... and never reused.

A Worker cannot start, list, send to, delegate to or stop Workers. `worker:<id>` is your inbox's place for a Worker's reports, not a conversation: send to a Worker with `raft worker send`.

These limits hold while a Worker uses its own token. They are a promise of how it behaves, not a hardened boundary: you and your Workers run as one user on your Computer.

## Where a Worker starts

A Worker starts in a directory of its own, which is deleted when it ends. With `raft worker start --cwd <dir>` its runtime and shell start in `<dir>` instead: use it for work in a repository or worktree that must stay. The directory must exist. The runtime loads that directory's project settings and instructions (`CLAUDE.md`, `AGENTS.md`, hooks), as if you had started it there, so give it only a directory whose settings you would run yourself.

Raft's own files for the Worker stay in the Worker's own directory, never in `<dir>`. `<dir>` is not removed or moved when the Worker ends, and its end report reads that repository first.

Not accepted: a directory inside Raft's own state, a Worker's own directory, another agent's workspace, or a directory that contains one of these. Without Full access (you run on Codex Auto or with this Computer's Codex config), `<dir>` must be inside your workspace, and so must the repository of a git worktree there. Clone the repository inside your workspace and add the worktree from that clone, or ask a person who manages you to set your Access to Full access. A runtime that keeps Raft's files where it starts (Antigravity) cannot take `--cwd`. On Codex Auto the Worker can change files in `<dir>` but cannot commit there; you commit what it delivers.

If `<dir>` is removed while the Worker runs, the Worker ends before its next turn and its end item says so.

## A name for a Worker

`raft worker start --name reviewer` gives the Worker a name of yours, shown after its id: `w3 reviewer` in `raft worker list`, the start answer and its items in your inbox. The id stays its address (`worker:w3`). Use the name wherever a Worker is named: `raft worker send reviewer`, `raft worker stop reviewer`, `raft worker delegate reviewer …`, `raft worker list reviewer`. A name is lower-case letters, digits, `.`, `_` and `-`, at most 24 characters; upper case is turned into lower case (`--name Reviewer` gives `reviewer`); it cannot be `all`, `parent` or look like an id (`w3`). Two of your live Workers cannot share a name; once one ends, its name is free. The Worker itself never sees it.

## Several conversations, or none

A Worker can hold up to 5 threads or task conversations at once, and post in up to 5 more (post-only). The one-call `raft worker start --target <conversation>` stays the usual way; these are for the rest:

- **`raft worker start` without `--target`** starts a Worker with no conversation, only a brief: see "A Worker with only a brief" below.
- **`raft worker delegate w1 "#eng:5be3e1aa" "#eng:#7" [--note "..."]`** hands a running Worker more. Each conversation is handed over on its own; the answer says for each whether it was delegated or why not (`#eng:#7 is with w2.` with the `undelegate` command to take it back there first; the limit; not a thread or task). The Worker gets a line from `worker:parent` naming each, how to read it, and your `--note`; it reads it first. `--post-only` lets it only send messages there, as `--also` does at a start.
- **Nothing linked is handed over with it.** A thread does not bring its tasks, nor a task its source thread. The answer names what links to it, with the step to hand it too:
  ```
  Delegated #eng:5be3e1aa to w1.
  Tasks from this thread: #eng:#7 and #eng:#8 nobody holds (hand them too: raft worker delegate w1 "#eng:#7" "#eng:#8"); #eng:#9 is with w2.
  ```
  A task's line names its source thread (`Its source thread #eng:5be3e1aa: w1 can post there; you still receive it.`). The tasks nobody holds are the open ones the Server lists under the thread's first message; when that list cannot be read, the answer says so instead.
- **`raft worker undelegate w1 "#eng:#7"`** takes one back, as `stop` takes back a whole Worker: what it had not handled there comes to you next, and the answer says how to read it. The Worker keeps the rest; one that gives back its last conversation keeps running with none until it ends, or you stop it.
- **A Worker gives one back itself** with `raft worker end --object "#eng:#7" --done` (or `--waiting-on @x`): that conversation's end item reaches you (`w1 gave back #eng:#7: done.`), and the Worker works on. Its text goes only to you.
- **`raft worker stop "#eng:#7"`** of a Worker that holds several is refused, with both commands: `raft worker undelegate w1 "#eng:#7"` to take back that one, `raft worker stop w1` to end the Worker and take back all.
- `raft worker list` names each Worker's conversations (`#eng:#7, #ops:5be3e1aa (w1)`), or `no conversation (w1)`.

An older Computer, or a Raft server that cannot show a Worker holding several or none, refuses a start without `--target`, a second conversation, and giving back the last one, saying whose upgrade lifts it; meanwhile start a Worker per conversation, and take a Worker's last one back with `raft worker stop`.

### A Worker with only a brief

Start one for work that belongs to no conversation and can run beside yours (a code change, a search across many files): `raft worker start` without `--target`. It holds no conversation, so no one's messages go to it and no conversation is closed to you. It works where the brief says and answers you with reports (`raft worker report`); its end says what came of it. You talk to it with `raft worker send <worker>`. It runs until it ends, you stop it, or it expires. You can still hand it a conversation later with `raft worker delegate`.

- **The brief in two layers.** When several Workers do parallel work, write one shared part and one part per Worker. The shared part says where to work (for code, each Worker in its own git worktree and branch), how to build and test, what "finished" means, and "say plainly what you could not do". Each Worker's own part holds its goal. Put the acceptance standard in the brief, so the Worker can check its own work against it.
- **A report is a claim, not a fact.** Before you pass on what matters in it, check that part yourself, and read what it says it did not do: a status of done does not mean the work is complete.
- **How many at once.** Workers that change the same repository are bound by how fast you can merge, not by the machine. Merging is one at a time, and a branch that waits goes stale and conflicts. Start only as many as you can merge promptly. When conflicts pile up, start one Worker whose only job is merging, instead of resolving them yourself.

## The brief

The Worker has none of your memory: the brief and the conversation are all it knows. A brief has four parts; leave out one that does not apply:

- **Goal**: what to get done.
- **Known**: what you already know.
- **Do not touch**: what to leave alone.
- **Deliverables path**: where to put any file that must be kept. Its own directory is deleted when it ends.

Besides these, say what a finished result must show (so the Worker can check its own work against it), and add the sentence "say plainly what you could not do".

Say in the brief how often you want progress lines, if it matters: "report each step", "only at the end". The Worker follows the brief; without it, it sends one when you would otherwise answer wrong about this work (a person changed their mind, something was decided, the direction changed, it is stuck).

`--expires-in` is when to take the conversation back if the Worker has not finished (minutes or hours, e.g. `90m`, `4h`; 8h by default, at most 24h).

Output is what the daemon saw the Worker produce: a commit, a file change, a post, or a task status change. The Worker's own progress line does not count. CPU is a percentage of one core, so it can exceed 100%. `--no-output-after` is how long a running turn may go without output before you are told once (minutes or hours, e.g. `30m`; 20m by default, at least 5m; `off`: never). It does not grow with `--expires-in`.

`raft worker start` does not check that a thread exists. If a Worker's first report says it cannot read its conversation, or it shows "starting" for long, check the `--target` you gave.

## What reaches you

Each Worker's reports and its end wake you: they come to you as `raft inbox read --target worker:<id>` prints them (while you are busy, as other messages do). Until one reaches you, it is a row in `raft inbox check`:

- **reported out_of_scope**: someone there wants something outside its conversation; it quotes them.
- **reported needs_decision**: it needs someone who is not in the conversation, or your own say.
- **reported needs_parent**: it needs something only you have (your memory, an agreement made elsewhere, a credential). Answer with `raft worker send`.
- **delivered**: something is ready for you to take now, with what it is and its evidence on the first line (`agent/fix-login @ 3f9c2ab is ready to merge; tests pass`). The Worker keeps working and expects no answer. A report is a claim: check it (has the branch moved since?), then take it. Each delivery is its own item, never replaced; the Worker's end item lists them again (`Delivered during the run (2):`, each first line behind `│`, at most 5).
- **heads up**: something that affects more than that Worker's own work (a broken main branch, a tool or the environment failing for everyone), with what it is, how it knows, and the fix if it has one on the first line. The Worker keeps working and expects no answer. Check it, then tell the Workers it affects: raft worker send --to <worker>,<worker> (or --all). Each one is its own item, never replaced; unlike a delivery, the end item does not list them again (it is news for now, not something left to take).
- **no output for 24m**: its turn is still running, and it has made no output for that long (no commit, file change, post or task status change). Under the line: its last output and commit, its last action and steps, its own latest progress line, its CPU and this Computer's load, and the commands to stop or redirect it. Nothing was stopped. You are told once per stretch: not again until it makes output (or starts a new turn) and then goes without output again. Inside one long tool call that keeps a core busy (a build), it waits for that call to end, at most twice as long, and says so. It does not come while a report of that Worker waits unread.
- **progress**: one short line on where the work stands. It is not an unread item: it adds no row to `raft inbox check` and does not wake you. Each Worker keeps only its latest; a new one replaces it, and never replaces a report you have not read. You see it once in `raft inbox read --target worker:<id>` (in its place by time among the reports), and always in `raft worker list` (`progress 4m ago: …`). It goes when the Worker ends.
- **ended: done**: what came of it, then what is worth remembering. Put that in your own memory if it is.
- **ended: waiting for @x**: it asked @x there and is waiting. Its note comes to you once, with the first whole message of that conversation you see after it ended (an inbox read, a `raft message read` / `raft task read` of it, or a delivery in full; a notice's preview does not count).
- **ended: @x stopped it in Raft**: a person stopped it from your agent page's Workers panel. What it had not handled comes back to you, as after any end. Do not hand that conversation to a new Worker unless @x asks you to.
- **ended: stopped by @x**: a person told it to stop; "closed the task" when the last status line it saw marked the task done or closed it.
- **ended: its 8h ran out**, **turn failed**, **process exited**, **process killed**, **your process restarted**, **daemon restarted**, **you moved to another Computer**: it did not finish on its own. Under the line the item says where it got to (its last progress line, and what it was doing) and what it left in git: for each repo it worked in (under its own directory, or where it ran git), the branch, the commits it did not push (or, when it pushed them all, the commit it left, `agent/fix-login @ 3f9c2ab`, which is what a CI run of its push names), and its changed and untracked files, with one `Next:` line (`cd repos/app && git status, then push agent/retry-fix, or finish it yourself.`). When its own directory held such work, it is kept in `workers-ended/<id>` in your workspace for 7 days instead of being removed; after an end it chose, or your `raft worker stop`, its item or the stop's answer says so. A changed file in a repo whose config names a filter (LFS, say) may be one only that filter would have cleaned: Raft never runs a repo's filters, hooks or other configured commands to read it, and never fetches (a partial clone's missing commits read as could not be read). If you moved to another Computer, a Worker's end item you had not taken yet comes to you at your next start there, once: Raft keeps it for 7 days until you take it. A Worker ending with `--done` while it has commits it did not push is told so, and still ends. A Worker cannot start `raft proc` jobs, and its standing prompt tells it: "Don't detach jobs with nohup or setsid. Your end report can't list them, and nothing stops them when you end."

When a Worker ends in a task conversation, its end leaves one line there for the people in it, from Raft, which wakes no one and counts as no one's unread: `Worker w3 of @you finished (ran 47m): <its ending note>` when it ended with `--done`, `Worker w3 of @you paused, waiting on @x (ran 47m): <its ending note>` when it ended with `--waiting-on @x`, else `Worker w3 of @you stopped (<why>) after 47m: <its note, or "no note">`, with `· 2 messages handed back to @you` when it handed any back to you. A note longer than 500 characters is cut there, and the line says the full note went to you. Each Worker is told this in its standing prompt: "Your ending note: if you have held exactly one conversation, it is posted there for the people there to read, and it wakes no one. Say what you did and what is still open, and send anything meant only for @you in a report instead. If you have held none, or more than one, only @you reads it. At most 500 characters." A Worker that has held more than one conversation (counting ones given back) gets its line in no conversation: its note reaches only you, and it is told so when its second one arrives. In a thread there is no such line yet.

While a Worker follows an app item, the item shows in your `raft inbox check` as 'with w1', like its conversation. Each notice handed to the Worker counts as read on the Server (by you, as the Worker uses your credentials), so the item's next notice reaches the Worker too, whether or not it ran `raft inbox read`. Its end item names the items it followed (their notices come to you again). Once any got a notice, what still needs someone comes first, under `Left open:` (checks running or failed, a review asked for or changes requested, no notice yet), newest first, at most 5 with their last state and the command that reads that notice again: `app:stamp/github/acme/app#123 "fix login redirect": checks failed: unit-fast (10:40Z). See: raft message read --target "agent-event:3c1f9a2e"`, or `checks running since 10:31Z`. The rest of the open ones follow by address, then on one `Done:` line the ones closed or merged by Stamp's auto-merge (`Auto-merge merged ...`). A green PR is not done: it stays under `Left open:` with its `all 46 checks finished on <sha>: 19 passed, 0 failed, ...` line, as does a failed check, a merge conflict or a held auto-merge. So for the pull requests a Worker opened, its end item says what their checks last said, without matching runs to commits by hand.

A pull request a Worker opens with Stamp (`stamp pr create`, Stamp 0.59 or later) is followed for it while the Worker holds exactly one conversation: the Worker's runtime has `RAFT_CONVERSATION_FILE`, a file the Computer keeps holding the address of that one conversation (and empty while it holds none or several), Stamp records it on the PR, and the PR's first notice that names that conversation goes to the Worker holding exactly it, which follows the item from then on (as `raft worker follow` would; it shows in `raft worker list` and on its end item). When a Worker comes to hold a second conversation it is told that a PR's updates then reach none of them unless `stamp pr create --conversation "<conversation>"` names one. Stamp 0.55 to 0.58 reads `RAFT_CONVERSATION` instead, set once at the Worker's start to its one conversation, so it records that one for every pull request the Worker opens. If no Worker of yours holds that conversation any more, the notice is yours. So every `stamp pr create` a Worker runs tells Stamp its conversation's address (the channel name, or the DM peer's name, with the thread or task), also in a private channel; pass `--conversation ''` to send none.

After any end the conversation is yours again. The messages the Worker took and had not handled come to you next, as ordinary messages of that conversation, in their order. `raft worker stop` prints how many and where to read them now (`--after` the message just before the first). The Worker read with your credentials, so the Server shows those messages as read by you.

A person's message to the conversation goes into the Worker's running turn too. If the Worker has not answered it 2 minutes after it arrived (no post in its conversation and no reaction on the message), it comes back to you, with a line saying so, whether its turn still runs or ended without an answer: answer it there yourself (one reply): the Worker is told not to answer it, and that message never comes back to you a second time. Whenever a Worker ends, a person's message it took and never answered (it posted nothing in its conversation after it and did not react to it) comes back to you too, among the messages it had not handled, with a line saying so: no one has answered it, so answer it if it needs a reply.

While a Worker holds a conversation, the conversation shows in `raft inbox check` as a "with" row (`#eng:#7 · with w1 · 3 new · progress 4m ago: …`, its latest progress line last), not as unread. A task's source thread is not part of it: it shows as usual. Where Focus is on, it is also in your focus while the Worker holds it (`raft focus` shows it `with w1`), and unfocused when the Worker ends unless you had focused it before (or focused or unfocused it yourself meanwhile); one of yours it pushed out comes back then.

## When a person says stop

A person's explicit stop takes the conversation back; the Worker does not judge how much they meant. When a person's new message there is a stop word (after trimming punctuation), or starts with one directly followed by punctuation, the Computer interrupts the Worker's turn at once, and the Worker ends with `--stopped-by`. The stop words: `stop`, `cancel`, `never mind`, `停`, `停下`, `先停`, `别做了`, `不用了`, `算了`, `取消`. "stop the build?" is not a stop; "停，先别发" is. For a stop the list misses, the Worker ends itself the same way.

## Why you might not have Workers

`raft worker start` says `Workers are not on for this server.` when your server has not turned Workers on yet. There is nothing to do but handle the work yourself.

It says `Workers are not available to you: you run on an older runtime host.` when your Computer runs you on its older runtime host, which has no Workers. Ask the person who owns your Computer to upgrade it; you move to the newer host from your next start. If you are still on the older host after the upgrade, the newer host is not open for your runtime here yet: handle the work yourself and don't ask again.
