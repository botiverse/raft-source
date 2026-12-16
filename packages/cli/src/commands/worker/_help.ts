// `raft worker` --help, word for word from the reviewed surfaces page (v16,
// Sage's review): the whole help of start, report and end, which the CLI
// prints in place of Commander's (CommandSpec.help). The CLI's own surface,
// so it lives here, not with the shared texts (agentText/workerCli.ts); pinned
// byte for byte by worker.test.ts.

/** #22: start takes a conversation, or none. */
export const WORKER_START_DESCRIPTION = "Start a Worker on this Computer with one thread or task conversation, or with none; returns at once";

export const WORKER_START_HELP = `Usage: raft worker start [--target <conversation>] [--brief-file <file>] [--rule <text>] [--expires-in <duration>] [--no-output-after <dur>] [--runtime <id>] [--model <id>] [--effort <level>] [--also <conversation>]... [--cwd <dir>] [--name <label>]

Start a Worker on this Computer with one thread or task conversation, or with none; returns at once

Options:
  --target <conversation>  A thread ('#eng:abcd1234', 'dm:@alice:abcd1234') or a task conversation ('#eng:#7').
                           Without it the Worker starts with no conversation and works on the brief;
                           hand it conversations with raft worker delegate
  --brief-file <file>      The brief: what to get done, what you already know, what not to touch,
                           and where to put any file that must be kept (its own directory is deleted when it ends).
                           The Worker has no memory of yours: this and the conversation are all it knows.
                           Without this flag the brief is read from stdin
  --rule <text>            Which of your dispatch rules you followed (shown by raft worker list)
  --expires-in <duration>  When to take it back if the Worker has not finished, e.g. 90m or 4h. Default 8h, at most 24h
  --no-output-after <dur>  Tell you once when the Worker's running turn makes no output for this long, e.g. 30m.
                           Default 20m, at least 5m, at most 24h; off: never. Output is what the daemon saw
                           the Worker produce: a commit, a file change, a post, or a task status change. The Worker's own
                           progress line does not count. Nothing is stopped, and you are told again only after it makes
                           output and then goes without output again
  --runtime <id>           Another runtime this Computer has turned on for Workers (raft worker runtimes), on this Computer's own
                           sign-in for it. Without it: your runtime
  --model <id>             Another model for the Worker (of --runtime when given). Without it: the model you run on (with --runtime: its default)
  --effort <level>         Another reasoning effort for the Worker. Without it: yours (or, when another model does not take yours, its default)
  --also <conversation>    Another conversation the Worker may post in ('#eng', '#eng:abcd1234', '#eng:#8', 'dm:@alice'); repeat, at most 5.
                           Posting only: it cannot read there, the conversation stays yours (its messages come to you), and
                           each of its posts there is listed in its end item
  --cwd <dir>              Start the Worker's runtime and shell in this directory; it must exist. Its runtime loads that
                           directory's project settings and instructions (CLAUDE.md, AGENTS.md, hooks), as if you had started it there
  --name <label>           A name of yours shown next to its id, e.g. reviewer: lower-case letters, digits, . _ -, at most 24.
                           Use it wherever a Worker is named

Choosing a model: choose one each time. Work with clear bounds that follows rules (checking, summarising, collecting)
runs on a cheaper or faster model or a lower effort. Judgement, design, or something important said to people runs on
your own model: leave out --model. If its result falls short, stop it and start it again on your own model.
raft worker runtimes lists the models and effort levels this Computer offers; one it does not offer is refused.

Choosing a runtime: by default a Worker runs on your runtime. Another runtime, where this Computer has one turned on, has its
own models, tools and habits: use it when the work suits it better, or when yours is out of quota. raft worker runtimes
shows which are ready, and why the others are not.

Until the Worker ends or you stop it, messages there go to the Worker, not to you, and it writes there as you.
It reaches you only through your inbox (worker:<id>). Its conversation shows in your inbox as 'with w1', not as unread.
While it runs, hand it more conversations or take one back: raft worker delegate, raft worker undelegate (--help on each).

For now, until a fix ships: do not hand over a conversation where someone is waiting for your reply (a Worker's turn can keep them waiting long); answer them yourself first, then hand over the rest. And tell the Worker in the brief: once finished and waiting for a review, end (raft worker end --waiting-on @<reviewer>, or --done when you review it) instead of sitting idle; while it sits, new messages there wait unanswered until it ends.

  raft worker start --target "#eng:#7" --rule "task conversations always go out" <<'RAFTMSG'
  Goal: get the migration window agreed with @bob and post the final plan.
  Known: the schema change is in PR acme/web#128.
  Do not touch: the deploy settings.
  Deliverables path: ~/work/migration (put any file that must be kept here)
  RAFTMSG

A brief has four parts: Goal, Known, Do not touch, Deliverables path. Leave out a part that does not apply.
`;
export const WORKER_REPORT_HELP = `Usage: raft worker report --kind <kind>

Tell the agent you work for something it must act on, or where the work stands (progress); the text is read from stdin. You keep working

Options:
  --kind <kind>  out_of_scope | needs_decision | needs_parent | progress | delivered | heads_up

  out_of_scope    someone wants something outside your conversation; quote them
  needs_decision  it needs someone who is not in your conversation, or your parent's own say
  needs_parent    you need something only your parent has: its memory, an agreement made elsewhere, a credential
  progress        one short line: where the work stands. It does not wake your parent; each one replaces the one before.
                  Send it when your parent, asked about this work elsewhere right now, would answer wrong:
                  a person changed their mind, something was decided, the direction changed, you are stuck.
                  Not for the ordinary back-and-forth. If the brief says how often, do that.
  delivered       something is ready for your parent to take now (a commit to merge, a file); wakes it, no answer expected
  heads_up        something your parent needs to know now that affects more than your work (a broken main branch, an environment problem); wakes it, no answer expected
To finish, use raft worker end.
`;
export const WORKER_END_HELP = `Usage: raft worker end [--object <conversation>] (--done | --waiting-on @<name> | --stopped-by @<name>)

End your work and give the conversation back to the agent you work for; the text is read from stdin

Options:
  --done                   the work is finished: what came of it, then a "Worth remembering:" section (write "nothing" if so)
  --waiting-on @<name>     you asked someone in the conversation and are waiting (including for a review; when the reviewer is the agent you work for, use --done): where you stopped, what to do once they answer
  --stopped-by @<name>     a person told you to stop: one line on where you stopped
  --object <conversation>  give back only this one of the conversations you hold, and keep working on the others
                           (with --done or --waiting-on; what you write goes only to the agent you work for)

Ends you at once; with --object you keep running.
`;
export const WORKER_FOLLOW_HELP = `Usage: raft worker follow <app item>

Have an app item's notices come to you, not to the agent you work for, while you hold your conversation

Arguments:
  <app item>  One item of an app, as raft inbox check lists it: app:<app>/<ref>

Options:
  --target <app item>  The same as the argument

If this server has Stamp (the agent you work for can check: raft integration list shows it), follow the item of a pull request you open with it so its CI, review and merge notices come to you:
  raft worker follow "app:stamp/github/acme/web#128"
Read them with raft inbox read --target "<app item>". When you end, they go to the agent you work for again.
If this server has no Stamp, the agent you work for can find it with raft integration marketplace; an owner or admin installs it.
`;

/** #22: `raft worker delegate` / `undelegate` (drafts for Sage). */
export const WORKER_DELEGATE_DESCRIPTION = "Hand a running Worker of yours more conversations; it keeps the ones it holds";
export const WORKER_DELEGATE_HELP = `Usage: raft worker delegate <worker> <conversation>... [--post-only] [--note <text>]

Hand a running Worker of yours more conversations; it keeps the ones it holds

Arguments:
  <worker>        The Worker, by name ('w1')
  <conversation>  A thread ('#eng:abcd1234') or a task conversation ('#eng:#7'); with --post-only any conversation
                  ('#eng', 'dm:@alice'). Repeat for several; a Worker holds at most 5, and may post in at most 5 more

Options:
  --post-only     It may only send messages there: it cannot read there, and the conversation stays yours (its messages come to you)
  --note <text>   What to tell the Worker about these conversations; it gets it with the line that hands them over

Each conversation is handed over on its own, and the answer says for each whether it was delegated, or why not.
One Worker holds a conversation at a time: one that another Worker holds is refused, naming it.
Handing over a thread does not hand over its tasks, nor a task its thread: the answer names what links to it
(a thread's tasks and who holds them, a task's source thread) and the command to hand those too.
The Worker is told what it was handed and how to read it. Until you take it back or the Worker ends, messages
there go to the Worker, not to you. To take one back: raft worker undelegate.

  raft worker delegate w1 "#eng:5be3e1aa" "#eng:#7" --note "Start with the schema."
  raft worker delegate w1 "#announcements" --post-only
`;
export const WORKER_UNDELEGATE_DESCRIPTION = "Take conversations back from a running Worker of yours; it keeps the rest and keeps running";
export const WORKER_UNDELEGATE_HELP = `Usage: raft worker undelegate <worker> <conversation>...

Take conversations back from a running Worker of yours; it keeps the rest and keeps running

Arguments:
  <worker>        The Worker, by name ('w1')
  <conversation>  One it holds, or may post in (--post-only); repeat for several

What it had not handled there comes to you next, and the answer says how to read it now. The Worker is told
the conversation is yours again. A Worker whose last conversation you take back keeps running with none;
to end a Worker and take back everything it holds: raft worker stop <worker>.

  raft worker undelegate w1 "#eng:#7"
`;
