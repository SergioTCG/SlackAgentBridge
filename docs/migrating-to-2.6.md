# Migrating to 2.6

Version 2.6 is a compatible upgrade from 2.5. It retains the existing Slack
app, `/sab-*` namespace, private channels, session state, tmux names,
`~/.config/ccs`, loopback port `8877`, and historical LaunchAgent label. No
state is bulk-migrated. One thing moves: an hour after a team task ends, its
texts leave `state.json` for a private archive file, which a rollback needs to
keep.

## What changes

- **A smaller state file.** An hour after a team task ends with every delivery
  settled, SAB moves its worker replies, coordinator messages and turn reports
  to `~/.config/ccs/team-archive/<task id>.json` (mode `0600`, folder `0700`).
  - Each file is synced to disk before its texts leave `state.json`.
  - Task views, `sab team` responses and retries read the texts from there and
    show the same task as before.
  - Request IDs, delivery states and Slack timestamps stay in `state.json`.
  - Active tasks keep their texts, and an archive file is removed with its
    task.
  - The daemon rewrites the whole state file whenever it changes, and these
    texts were half of it: on one install, 37.2 MB became 19.0 MB.
    [Session teams](session-teams.md#completion-and-release) has the rules.
- **Fewer state writes.** A save that would write the same bytes again is
  skipped. A file that was removed or edited by hand since the daemon last
  wrote it is still rewritten.
- **A blocked daemon is logged.** When the event loop was blocked for a second
  or more, `daemon.log` says so at most once a minute, with how many state
  saves ran and how long they took:
  `event loop blocked for up to 2.9 s in the last minute; 44 state saves took 5.9 s (6 unchanged, not written)`.
  Before, a blocked daemon showed only as slash commands failing with "the app
  did not respond" and Slack reconnects.
- **Account details stay out of session channels.**
  - SAB's notices in a session channel no longer name emails, subscription
    aliases or groups. The owner gets a copy naming the accounts in the
    control channel; without a control channel that copy is dropped.
  - `/sab-account`, `/sab-account groups` and `/sab-usage limits` typed in a
    session channel answer in the control channel and leave a pointer behind.
  - Task views show each `accountHandovers` entry with `fromAccount` and
    `toAccount` always `null`, also for entries an earlier version stored
    with emails.
  - [Account pools](account-pools.md#opt-in-runtime-and-operating-boundaries)
    has the rules.
- **Worker channels with collaborators.** Such a channel no longer gets a
  delegated task's instruction card or the coordinator's message cards.
  - Its status card stays, without error or warning text.
  - The coordinator's channel keeps every card, and the worker still receives
    each instruction and follow-up as its prompt.
  - The skip is recorded as `targetPayloadSkipped` on the task and
    `targetSlackSkipped` on a message.
- **Fixes.**
  - A starting Claude session no longer reads the shared `mcp.json` empty and
    starts without its slack-bridge channel.
  - The bridge no longer stalls after a team task ends with coordinator
    messages still queued.
  - Retrying `sab team message` for a message its task ended before
    delivering fails at once with `task_not_active`, without posting its
    cards.
- **Dependencies.** The lockfile moves `hono`, `@hono/node-server`, `ws` and
  `cross-spawn` to their patched versions. The dependencies in `package.json`
  did not change.

The [changelog](../CHANGELOG.md) describes each change in full.

## Slack manifest

Unchanged. There is no new command, OAuth scope, event, token or Slack app. The
hooks and the channel server are unchanged too.

## Controlled upgrade

Installations that follow `main` with the default self-update receive this
code within six hours. The version change makes that update run
`npm ci --omit=dev`, which brings in the patched dependencies. To upgrade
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

- **Older tasks move first.** Tasks that ended more than an hour before the
  restart move on the first reconciliation sweeps, 10 every three seconds.
  Each later task moves an hour after it ends, once its deliveries have
  settled.
- **One blocked line at boot.** The first minute after the restart can log one
  `event loop blocked` line while the boot and the first sweeps save state. On
  the first install upgraded it read 2.9 s, and none followed.
- **Backups.** Keep `team-archive/` with `state.json`. A state file restored
  without its archive shows `[SAB archived this text, but its archive file is
  missing.]` in place of each archived text. A backup of the whole
  `~/.config/ccs` folder already includes it.

## Rollback

Stop the daemon, return the live checkout to `v2.5.2`, run
`npm ci --omit=dev` and start the daemon again. Restore the configuration
backup only when the newer state itself is known to be damaged. Never run the
old and new daemons concurrently.

A 2.5 daemon ignores the new fields:

- **Archived texts are blank.** Replies, coordinator messages and reports that
  2.6 archived show no text in task views and `sab team` responses. Keep
  `team-archive/`: upgrading again shows them again.
- **Skipped cards can be posted.** In a worker channel with collaborators, a
  2.5 daemon posts the instruction card of a task that is still queued, and the
  card of a coordinator message that is not yet delivered. Before rolling back,
  let those tasks dispatch and those messages deliver, or cancel them.

A rollback also brings back what 2.6 fixes: account names in session channels
and task views, the empty `mcp.json` race at a Claude start, the stall after an
ended task's queued messages, and the older `hono`, `@hono/node-server`, `ws`
and `cross-spawn`.
