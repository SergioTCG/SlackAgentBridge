# Migrating to 2.7

Version 2.7 is a compatible upgrade from 2.6. It retains the existing Slack
app, `/sab-*` namespace, private channels, session state, tmux names,
`~/.config/ccs`, loopback port `8877`, and historical LaunchAgent label. No
state is bulk-migrated, and nothing moves out of `state.json`.

## What changes

- **Quieter account moves.** An automatic account move that works no longer
  posts in the session's channel. The control channel still gets every move's
  notices, with the accounts.
  - The session's channel hears of a move only when something goes wrong: a
    move rejected three times in a row, a move SAB could not confirm had
    resumed, a provider that did not start, or a turn still paused at a usage
    limit after 5 minutes. A channel told of a problem is also told when the
    move completes.
  - A switch that someone chooses still announces itself.
- **New Claude sessions start on the account whose week resets soonest.** In
  auto mode, a new session starts on the account whose weekly window resets
  first, among the accounts with at least 20% room, because room left in a
  week is lost at its reset.
  - The Mac's own login is one candidate like the others. With no account at
    20% room, the session starts on the one with the most room.
  - `daemon.log` names each new session's account and the reason:
    `soonest-reset`, `most-room` or `no-proven-capacity`.
  - Moves of running sessions, and Codex launches, which stay on the Mac's own
    login, are unchanged.
  - [Account pools](account-pools.md) has the rules.
- **Approval questions.** A card closes by itself when its question was
  answered or cancelled in the terminal, so the session no longer counts as
  waiting for a permission. A question still open after an hour gets one
  reminder in its channel, with a link to its card.
- **Claude starts and resumes without stopping at a question.**
  - SAB starts Claude with `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`, so a
    conversation resumed on another login continues in place under the same
    session ID.
  - SAB also sets `CLAUDE_CODE_RESUME_TOKEN_THRESHOLD=1000000000`, so a large,
    idle conversation resumes in full without asking about its summary.
  - An operator who sets either variable keeps their own value.
  - SAB answers both wordings of Claude Code's question about trusting a
    folder or repository, since 2.1.353 reworded it. A question about more,
    such as a whole home folder, is left for you. When Claude stops at a
    question SAB does not answer, the channel notice and `daemon.log` name it.
- **Teams.**
  - A team worker whose channel was archived leaves its team at the hourly
    archive sweep, once no session of its channel runs and it has no
    unfinished task. Nothing is cancelled, and its coordinator's channel gets
    one message. [Session teams](session-teams.md) has the rules.
  - A restart of the daemon no longer fails the tasks of workers still at
    work.
- **Fixes.**
  - Background work that reports while a Claude session is stopped at its
    usage limit no longer keeps the session from moving.
  - An automation keeps its session when Claude continues the conversation
    under a new session ID in a subfolder. A record that failed this way is
    restored when the daemon starts.
  - The notices about a move with an uncertain outcome point to
    `/sab-account`.
  - `/sab-new codex` creates its channel when Codex defers its `SessionStart`
    hook.
- **Development.** `npm test` runs the suite without a SAB session's
  environment, in an empty home folder and with a tmux socket folder of its
  own. When `sab new` or `sab account` finds a provider missing from `PATH`, it
  adds the usual install folders after `PATH` instead of before it.
- **Dependencies.** The lockfile moves `hono` to 4.13.28. The dependencies in
  `package.json` did not change.

The [changelog](../CHANGELOG.md) describes each change in full.

## Slack manifest

Unchanged. There is no new command, OAuth scope, event, token or Slack app. The
hooks, the channel server and the Pi extension are unchanged too.

## Controlled upgrade

Installations that follow `main` with the default self-update receive this
code within six hours. The version change makes that update run
`npm ci --omit=dev`, which brings in the updated `hono`. To upgrade
deliberately instead:

1. Let provider switches, team dispatches and automation launches reach a safe
   boundary.
2. Record the current release tag and create a private, permission-preserving
   backup of `~/.config/ccs`.
3. Fast-forward the one checkout named by the loaded
   `si.sergej.claudeslackproxy` LaunchAgent, then run `npm ci --omit=dev`,
   because the lockfile moved.
4. Restart that LaunchAgent and confirm that sessions are re-adopted.

## After the upgrade

- **Archived workers leave.** The first archive sweep runs two minutes after
  the start. A team worker whose channel is archived leaves its team then, if
  no session of its channel runs and it has no unfinished task.
- **Older cards and questions.** An approval card posted before the upgrade
  still needs a button. A session already waiting at Claude's account chooser
  or summary question stays there, because SAB sends that screen no key.
  Answer it once; its next launch continues without asking.
- **The next new session** logs `new session account <account> <reason>`.

## Rollback

Stop the daemon, return the live checkout to `v2.6.0`, run
`npm ci --omit=dev` and start the daemon again. Restore the configuration
backup only when the newer state itself is known to be damaged. Never run the
old and new daemons concurrently.

A 2.6 daemon ignores what 2.7 adds to `state.json`: an approval record's
`calls` and `remindedAt`, a session's `usageLimitPauseNoticeAt`, and the
`since` time in its `usageLimitPause`. Approval cards then need a button
again, and no reminder is posted. Workers that left their team because their
channel was archived stay out of it.

A rollback also brings back what 2.7 fixes: account-move lines in session
channels, the account chooser and the summary question on resume, the
unanswered trust question, failed tasks after a restart, archived workers that
stay in their team, and the older `hono`.
