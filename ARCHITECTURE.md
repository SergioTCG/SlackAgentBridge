# Architecture

Slack Agent Bridge currently runs as one macOS daemon connecting one trusted
Slack owner to local Claude Code, Codex, and Pi sessions. Providers have
separate adapters and native conversation identities; Slack, state, tmux,
terminal viewports, artifacts, and lifecycle coordination are shared.

The accepted multi-node direction separates the sole Slack-facing coordinator
from enrolled execution nodes without changing `/sab-*`. The current runtime is
the compatible all-in-one deployment: its execution node is implicitly
`local`. An authenticated node listener is available only when explicitly
configured, and enrolled nodes cannot receive provider work yet. See
[Multi-node coordinator architecture](docs/multi-node-architecture.md).

## System shape

```text
Slack Socket Mode (messages, commands, interactions, App Home)
       │
       ▼
daemon/daemon.mjs ─────────────── ~/.config/ccs/state.json
       │                           atomic durable state
       ├── provider adapters ───── daemon/providers.mjs
       ├── automation API ──────── daemon/automation*.mjs
       ├── artifact API ────────── daemon/artifacts.mjs
       ├── session teams ───────── daemon/team-{auth,files,http}.mjs + teams.mjs
       ├── terminal API ────────── daemon/terminal-{http,control}.mjs
       ├── Slack coordinator ───── daemon/{coordinator,slack-runtime}.mjs
       ├── execution routing ───── daemon/{nodes,execution-nodes}.mjs
       ├── node trust/protocol ─── daemon/node-{auth,enrollment,registry,protocol}.mjs
       ├── optional node WSS ───── daemon/node-{runtime,transport}.mjs
       │
       ▼
detached-capable tmux session ─── bin/sab __run <provider>
       │                           scripts/run-session.sh
       ├── Claude + MCP Channel + hooks
       ├── Codex TUI + App Server commentary proxy + hooks
       └── Pi + explicitly loaded SAB extension

optional Ghostty process ──────── tmux attach-session
```

The daemon is the sole owner of the Slack Socket Mode token. Never run two
daemon processes against the same Slack app: Slack events will race between
them.

## Components

- `bin/sab` is the only public local executable. It dispatches `new`,
  `terminal`, `account`, `upload`, `team`, `automation`, and `node`. Its private `__run`
  subcommand is used only inside tmux.
- `scripts/run-session.sh` is the provider runner. A local `sab new` creates and
  attaches to tmux; daemon-created sessions start tmux detached. It configures
  the Claude MCP Channel, Codex event proxy/fallback, or Pi extension before
  executing the provider CLI.
- `daemon/daemon.mjs` owns Slack ingress/egress, hooks, state adoption,
  session/channel correlation, resurrection, settings, permission decisions,
  switching, App Home publishing, and managed Pi coordination.
- `daemon/management-ui.mjs` and `daemon/app-home.mjs` build bounded, pure
  Block Kit surfaces. The daemon remains responsible for authorization,
  provider catalogs, command dispatch, and every side effect.
- `daemon/slack-runtime.mjs` constructs the sole direct Slack API and Socket Mode
  clients for the compatible all-in-one deployment. `daemon/coordinator.mjs`
  owns prompt acknowledgement and serialized startup of that sole ingress;
  future node routing happens behind this boundary rather than opening another
  Socket Mode connection.
- `daemon/providers.mjs` is the provider boundary: labels, command parsing,
  provider-specific flag allowlists, defaults, resume arguments, model/effort
  validation, and update behavior.
- `channel/server.mjs` implements the Claude Channels path. Claude hooks provide
  lifecycle and stable transcript/status integration.
- `scripts/codex-event-proxy.mjs` transparently forwards the loopback App Server
  WebSocket to the Codex TUI while extracting completed semantic commentary,
  a completed-turn final fallback, and the root `thread/started` identity used
  only to bootstrap an exact pending automation or a current Slack-requested
  Codex launch. Accepted stable events are
  serialized in App Server source order before entering the daemon, preventing
  a delayed earlier delivery from being overtaken and rejected as stale. Codex
  hooks remain authoritative for native identity and permissions; Stop and the
  exact App Server turn share one durable final-delivery claim.
- `pi/sab-extension.ts` provides Pi lifecycle, inbound text, model/thinking
  settings, image support, usage, project trust, safe-mode permissions, and
  managed-run coordination. It is loaded explicitly and never installed into a
  project or global Pi configuration.
- `daemon/terminal-control.mjs` resolves authoritative active sessions and
  serializes terminal operations per tmux name. `daemon/terminal-http.mjs` and
  `scripts/sab-terminal.mjs` expose the same operations to local scripts.
- `daemon/teams.mjs` defines the bounded channel-level team and task journal.
  `daemon/team-auth.mjs` is the exact caller-identity gate;
  `daemon/team-files.mjs` owns workspace-contained private file staging; and
  `daemon/team-http.mjs` plus `scripts/sab-team.mjs` expose the loopback-only,
  JSON-safe agent mailbox. Slack membership administration, provider-turn
  reporting, and explicit task release remain in the sole daemon.
- `daemon/team-compactions.mjs` queues a coordinator's requests to compact a
  session of its team and fences that session while one runs.
  `daemon/claude-compaction.mjs` is the Claude adapter: it builds the
  `/compact` line, reads whether the input box holds typed text, and recognizes
  the end from Claude's `compact` session start and transcript record.
- `daemon/nodes.mjs` defines compatibility-safe execution-node identity and
  exact channel/session/node binding. `daemon/execution-nodes.mjs` is the
  execution boundary; the first adapter wraps existing local spawn and terminal
  primitives without changing runtime behavior.
- `daemon/node-registry.mjs` defines the implicit local node, pinned Ed25519
  enrollment records, node-scoped operators, defaults, revocation, and safe
  human-name resolution. `daemon/node-protocol.mjs` validates the bounded
  versioned control envelopes and operation/event allowlists.
- `daemon/node-auth.mjs`, `daemon/node-enrollment.mjs`, and
  `daemon/node-keys.mjs` implement one-use hashed invitations, node-local
  Ed25519 identity, short-lived signed challenges, and coordinator identity
  pinning. `daemon/node-transport.mjs` adds bounded authenticated WebSockets,
  persisted connection epochs, stale-connection fencing, heartbeats, and
  revocation. `daemon/node-runtime.mjs` keeps that listener off by default and
  requires TLS plus an explicit public WSS URL for non-loopback binds.
- `daemon/node-http.mjs`, `daemon/node-management.mjs`, and
  `scripts/sab-node.mjs` expose loopback-only administrator enrollment controls
  through `sab node`. The invitation secret is accepted by the node CLI only
  through a private file or stdin and is never stored in plaintext.
- `scripts/sab-upload.mjs`, `scripts/sab-automation.mjs`, and
  `scripts/sab-account.sh` are private implementations reached through `sab`.
- `daemon/account-discovery.mjs`, `daemon/account-capabilities.mjs`, and
  `scripts/sab-account-inspect.mjs` implement offline account-pool preparation.
  They are invoked only by local `sab account preview|capabilities`, not by
  daemon startup, provider hooks, or Slack commands. They never apply migrations
  or select/switch accounts.
- `daemon/account-registry.mjs`, `daemon/account-registry-store.mjs`, and
  `scripts/sab-account-registry.mjs` implement the opt-in inactive account/group
  registry. Staging alone never changes the daemon's legacy behavior.
- `daemon/account-quota.mjs` owns quota normalization, sticky selection,
  the new-session launch rule, shared-principal reservations, and reset-aware
  switch-back.
  `daemon/account-telemetry.mjs` reads native/private credentials only for
  bounded no-inference quota queries. `daemon/account-profiles.mjs` isolates
  explicitly enrolled Codex authentication from shared native resources.
- `daemon/account-pool-runtime.mjs` owns opt-in sampling and exact restart
  journals. `daemon/account-notices.mjs` builds the account notices a session
  channel receives, which name no account, and the owner's copies for the
  control channel. `daemon/account-pool-http.mjs` and `scripts/sab-account-pool.mjs`
  expose the loopback owner client, not agent-facing credentials.

### Account-pool preparation boundary

`sab account preview` reads bounded legacy registry, native identity-cache, and
state snapshots. It emits proposed singleton groups and exact authoritative
local session mappings, preserving the canonical implicit-local node rules.
Identical token bytes identify duplicate credential aliases only; distinct
tokens, matching cached emails, and multiple workspaces do not prove independent
accounts or quota. Cached Claude metadata and decoded Codex ID-token claims are
unverified hints, never authentication or routing authority. Candidate IDs are
alias-based preview references, not persistent account identities.

`sab account capabilities --probe` runs only installed CLI version/help and
public schema-generation commands under temporary credential-free configuration
roots. It strips bridge, provider-auth, tmux, and session environment, starts no
App Server listener or provider conversation, and cleans its own temporary
files. Structured schema checks can confirm that the installed Codex binary
advertises account identity and quota-read fields; they do not prove live
authentication, quotas, or cross-account native resume.

`sab account registry plan|stage|status|check` accepts owner-confirmed email
identities and references to existing credentials, not token bytes. Accounts
have provider/workspace identity and stable opaque IDs; groups have stable IDs,
members, and optional provider preferences. Channel-ID routing picks a group;
the pure selection checker additionally enforces account-level channel ceilings
after resolving aliases. Missing provider/node state retains the ordinary
Claude/local interpretation. Migration auditing includes only authoritative
active mappings and validated standby legs; nonlocal or mismatched node claims
require review. Already-permitted bindings are preserved, not rebalanced.

Only explicit `stage` writes metadata under `~/.config/ccs/account-pools`, with
private immutable revision files. It fsyncs a uniquely created temporary file
before exclusive hard-link publication, with expected-revision compare-and-swap
and durable request-ID receipts. Concurrent staging cannot overwrite a winner;
crash retries return the accepted revision, including its stable IDs. No lock
can strand a future retry. A missing registry is unconfigured; invalid latest
state never falls back to an older policy. Prior revisions are retained, not
silently restored. Credential-source drift requires review; private source
digests and receipts never enter public reports.

Staging is **not activation**: registry mode stays `staged`, enrollment claims
never imply authenticated telemetry, and checks report `runtimeAllowed: false`.
The runtime defaults to `off`, with no registry I/O or migration. Explicit
`CCS_ACCOUNT_POOLS=shadow` enables serialized, account-deduplicated sampling;
`manual` permits owner handovers; `auto` adds safe-boundary selection only after
a successful manual native resume proves that account direction for the current
registry revision. No binding is bulk-migrated. A changed registry invalidates
old sampling/proof eligibility. Credential-source changes require reviewed
re-enrollment with a new request ID and `--accept-source-change`.

The ordinary sampler receives no refresh tokens or live provider authority. Claude reads
its default Keychain/private-file credential or an explicit named/profile reference, then verifies
profile identity and reads quota. A scope-limited setup token is unavailable
for automatic selection, not a reason to borrow machine quota. Codex supplies
only an access token and account ID on stdin to a temporary, ephemeral-storage
App Server. It invokes initialize, memory-only login, account/read (no refresh),
and account/rateLimits/read. An isolated inactive profile may instead use its
native account/read refresh under an exclusive profile lease. No thread/turn, paid-credit/reset operation, live
App Server attachment, or transcript read is involved.

Explicit `login-claude`/`login-codex` create private native credential homes and
share only allowlisted native conversation/settings resources, never auth files.
Claude profile identity is persisted separately from legacy setup-token aliases
and echoed by its lifecycle hook. Native Claude alone exchanges a profile refresh
token, through the startup refresh every running session uses. SAB only starts
`claude -p --input-format stream-json` in the profile with an open, empty input and no token in its
environment, after two inactivity checks under a launch-fencing lease. It
watches the stored login, then closes the input. Default machine credentials
and live profile credentials are never refreshed by SAB. A login the provider
refused, which Claude then empties, keeps the lease and reads `needs-login`. Only
the owner's verified sign-in (`sab account login-claude`) lifts it. An
unconfirmed renewal releases the lease and is tried again. (The `auth login`
refresh-token path is not used: the login it saves cannot be renewed again.)

Owner edits use `account-management.mjs` and the existing immutable revision CAS.
Request retries derive the original candidate from its immutable base revision,
not from current policy. Group CRUD, membership/preference changes, profile
attachment, and routing never restart providers. Account/group-member draining
removes automatic eligibility while retaining existing work and credentials.
Retirement/removal refuses live, dormant, and standby references; account IDs
and historical metadata remain retained. New selection rejects retired/draining
accounts. `/sab-account` controls bind the exact native session and policy
revision, and are owner-only like other management controls. They and the
account status are posted in the control channel, never in a session channel,
and act from there on their exact, still-authoritative session.

Bounded observations, receipts, exact transitions, bindings, and canary proofs
are stored lazily in `state.accountPools`. Handover journals precede the existing
maintenance/input-fence restart. Authority and idle checks repeat after the
Slack notice, before mutation/teardown. Native ID, cwd, provider, latest
settings, and account binding must match after resume. Active turns, delegated
tasks, permissions, questions, automations, private maintenance, and concurrent
restarts are ineligible. Uncertain restarts are never replayed; disk-write
failure fences further pool mutations. Tasks and queued input are not released
or replayed by the pool. Passed reset times require fresh backend observations;
unknown/stale quota does not imply zero use, and backend denial wins over
percentages. Shadow mode cannot switch accounts. The next proof gates are in
[Account pools](docs/account-pools.md).

Manual/auto policy also gates fresh channel input, synthetic automation input,
queued drains, and provider-switch targets; a launch-only check is insufficient.
An interrupted journal fences input and ordinary resume until exact explicit
reconciliation or a new owner handover. Reconciliation verifies the live target
without restarting or replaying anything and never mints canary proof. When a
daemon restart lost the replacement's SessionStart, it may first bind the exact
Claude provider root of the journaled replacement tmux whose argv resumes that
native session. Backend
identity is checked before teardown and against the verified replacement
credential namespace before proof commit; legacy scope-limited tokens cannot
provide automatic proof. Shadow mode remains observational for legacy launches.
Live idle sessions reserve conservative headroom too, and account status rows
are bounded below Slack's block/text limits.

An explicit local-owner `sab account pool switch --preserve-task TASK_ID`
exception permits maintenance of a Claude worker already `awaiting_release`.
It snapshots the exact task/session/channel/team and complete task journal,
fences task mutations and reconciliation durably before teardown, and proves
two unchanged idle surfaces plus a single-pane process tree containing only
the provider ancestor chain and SAB channel server. Unknown child jobs fail
closed. The assignment, pending gates, reports, readiness and work generation
remain unchanged; only provider PID/tmux and account change. Interrupted
handovers preserve the reservation and require exact non-restarting
reconciliation. This explicit exception grants no automatic-rotation proof and
does not relax ordinary or bulk-update guards. Running tasks, Codex/Pi tasks,
pending messages and uncertain background work remain ineligible. Flag
preservation compares canonical native resume arguments, not obsolete display
fragments in the legacy space-joined flags string.

## Session identity and durable state

`state.sessions[nativeSessionId]` stores the native provider identity, cwd,
provider, pid, tmux name, channel, flags, model, effort, and provider-specific
metadata. A missing `provider` is deliberately interpreted as Claude so old
state remains resumable without a bulk migration.

`state.channels[channelId]` is the authoritative active mapping. The mapped
session must point back to the same immutable channel ID. A channel name may be
changed freely in Slack and is never an identity key.

Session teams are created lazily. `state.teams[teamId]` binds one coordinator
and bounded workers by immutable channel ID with presentation aliases and
per-worker file permission. `state.teamTasks[taskId]` is the bounded,
immediately persisted delivery journal: request/payload digest, exact source and
target channel/session/provider/node identities, dispatch phase, Slack audit
timestamps, the bounded original instruction, replies, coordinator messages,
stable result/error/warning, lifecycle versions, and expiry. The mutable delivery
envelope is removed after provider acceptance, while the instruction remains for
bounded inbox observability. An hour after a task ends with every delivery
settled, the texts of its replies, coordinator messages and turn reports move to
`team-archive/<taskId>.json`, synced to disk before they leave the journal. The
entries keep every other field, and every task view reads the texts back
(`daemon/team-archive.mjs`). Team membership survives provider switching
because every send/reply revalidates the channel's current active leg.

A missing `session.nodeId` and missing `state.channelNodes[channelId]` resolve to
the implicit local node. Explicit remote metadata must agree on both records;
an invalid, unknown, or mismatched route has no authority and cannot fall back
to local execution. This preserves old state without a bulk migration.

A switched channel may own one Claude, one Codex, and one Pi native leg through
lineage state. Exactly one leg is active. Standby legs preserve resumable IDs
and settings but have no channel authority or live provider process.

State writes are atomic. Replacement and restart paths fence stale hooks by
native ID, provider, process ancestry, tmux claim, channel mapping, and lineage
phase. An old process may not overwrite or mark dormant the session that
superseded it.

## Process and terminal lifecycle

tmux, not Ghostty, owns the interactive process lifetime:

1. The daemon validates cwd and flags.
2. The execution-node router selects the implicit local adapter, which calls
   `spawnSession` to create a named detached tmux session running
   `sab __run <provider>`.
3. A provider-native start event claims that tmux and binds or adopts the
   session/channel state.
4. Slack messages use the provider's inbound transport or a bounded tmux paste.
5. The provider may run indefinitely with zero attached terminal clients.

Ghostty is an optional viewport. Opening a viewport checks that the exact tmux
and provider are still alive. If a client is already attached, the bridge finds
that Ghostty process through the tmux client ancestry and focuses it. Otherwise
it starts one Ghostty process whose only job is `tmux attach-session`.

Closing a viewport calls `tmux detach-client`; it does not send input, kill
tmux, change session state, or stop the provider. `open-all` and `close-all`
derive their targets only from valid `state.channels` mappings and exclude
standby, provisional, stale, and rebound records. Operations on the same tmux
name are serialized.

A dormant native session is different from a closed terminal. If its provider
process is gone, an owner Slack message runs the provider-native resume form in
a new detached tmux session and queues the message until the start event safely
rebinds it. No terminal needs to be visible.

Claude resurrection requires its exact `SessionStart` PID/tmux claim. A tmux
that appears briefly and exits is startup failure, not readiness: SAB records
only its bounded numeric exit status, retries once with a fresh tmux identity,
then clears the failed input reservation and stale viewport binding and reports
an actionable Slack error. If the replacement was waiting at a question of
Claude's own, that error and `daemon.log` name the question by its title. The
queued owner message is retained for an explicit later retry; no other terminal
output is copied anywhere.

Codex has one bounded lifecycle exception: an idle `codex resume` may expose a
ready TUI without emitting `SessionStart`. Every resurrection path first allows
the native hook to claim the replacement. If it remains absent, the bridge
walks only the exact replacement tmux's descendant process tree, prefers its
Codex App Server identity, repeats the tmux ancestry and channel-authority
checks, and then performs the same durable PID/channel completion before the
wake may report success. A racing native hook and this fallback share one
tmux-keyed completion claim, so announcements and queued prompts remain exactly
once. Boot recovery applies the same fail-closed correlation to an interrupted
hookless resume; it never searches for or adopts an unrelated Codex process.

`/sab-update all` derives its candidates from the same exact authoritative
channel/session mapping. Before each stop it revalidates the PID, tmux, and
authority and rejects active turns, question forms, permission decisions,
provider transitions, private maintenance turns, managed Pi activity,
automation ownership, delegated team work, and concurrent wake/restart work. Eligible sessions are
grouped by provider: all selected sessions in a group stop, that provider's CLI
updates once, and every stopped session resumes even when the update check
fails. Each exact native session is reserved synchronously before the first
Slack notice or other await; duplicate updates are rejected and incoming prompts
during this bounded relaunch are held in the existing per-session queue. A
verified in-place native identity replacement carries that queue and both
maintenance fences to the new identity. Any one-use artifact grants already
embedded in queued prompts follow only that exact provider/channel replacement.
Replacement startup keeps direct input closed while Slack metadata is refreshed.
One ordered drain is the sole queue consumer: provider launch arguments and
Claude/Pi stream attachment cannot remove or reorder prompts. It remains active
until every queued prompt, including prompts arriving during the drain, reaches
the exact replacement input surface. Each concurrent tmux paste uses a private
server buffer, so one session cannot overwrite or delete another session's
payload. The payload reaches that buffer on stdin (`tmux load-buffer -`), never
as a command argument. tmux carries each command in one message of at most
16 KiB, and argv is visible in the process list. A tmux failure before the
paste proves that nothing reached the provider; a failure after it is
uncertain. If a transport failure leaves input queued while the provider remains
alive, SAB revalidates the exact PID, tmux, channel binding, completed startup,
and idle input surface before reacquiring the ordered drain; it never treats a
live PID alone as proof that delivery succeeded. After a daemon restart, the
process-local startup proof may be reconstructed only for an exact binding
snapshotted at daemon boot, from provider-root ancestry plus the authoritative
persisted channel/session/tmux binding. That one-shot boot claim is revoked as
soon as the current daemon observes SessionStart, so a metadata failure in this
process remains fail-closed and cannot be mistaken for restart recovery. Drain
ownership follows the stable session record across native identity replacement,
so competing lifecycle and Pi-stream callbacks cannot start consumers under the
old and new ids. A Pi stream can
schedule that drain only after the exact SessionStart has completed its Slack
metadata work. A failed delivery restores the undelivered tail; a failed wake
or metadata setup releases only the exact opaque fence generation acquired by
that startup. Native identity replacement carries that ownership forward, and
a delayed failure cannot clear a newer restart's fence. This releases only the
stale maintenance marker so an explicit update or later message can retry the
dormant session. A stale
reservation still cannot stop or resume an unrelated replacement. Standby,
provisional, stale, dormant, and rebound records are never bulk-restarted.

The only exception is a provider-local trust surface that cannot be decided
remotely. The bridge opens the provisional target's terminal automatically and
reports the required local action in Slack.

## Slack command routing

The canonical manifest exposes one namespace:

```text
/sab-new  /sab-model  /sab-effort  /sab-flags  /sab-update
/sab-stop /sab-switch /sab-kill    /sab-status /sab-usage
/sab-run  /sab-account /sab-terminal
/sab-team /sab-health /sab-cleanup /sab-claim /sab-help
```

`/sab-new` requires an explicit provider: its no-argument panel does not choose
one until the owner clicks a provider. In a session channel, the authoritative
session selects provider-specific behavior for every other provider operation.
From the control channel, `/sab-status` and `/sab-usage` may take a provider
filter. `/sab-update all` is bridge-wide and may be run from the control channel
or a session channel. `/sab-run` rejects non-Pi sessions. `/sab-account` is
Claude-only in legacy mode; the opt-in pool runtime supports Claude and Codex
and rejects Pi before account mutation.

No-argument management commands use Block Kit as a presentation layer over the
same dispatcher. `/sab-status` renders a session or bridge dashboard; model and
effort selectors come from the authoritative provider adapter. Every action
carries the exact session identity that rendered it and revalidates the owner,
immutable channel mapping, current native leg, provider catalog, transition,
delegated-work state, and the ordinary command's safety gates before mutation.
The rendered identity remains immutable across asynchronous lookups even when a
native `/clear` rebrands the in-memory session object. Team actions also carry
the exact team ID so controls from a closed team cannot mutate its replacement.
Stale controls fail visibly. Broad update and team-close actions require Slack
confirmation. Mutable Pi controls are fenced again inside the native extension,
before model or effort mutation. The extension advertises that capability on
its authenticated local stream; a daemon-only rollout refuses mutable controls
for a preserved legacy Pi process until that exact session is updated. An exact
session reserved for provider maintenance rejects overlapping
lifecycle/settings changes until it resumes. Claude picker entries carry exact
provider model IDs so standard and 1M-context siblings cannot collapse through
the textual alias preference.
Account, flag, and restart-based Codex setting changes acquire that reservation
before their first Slack call; owner input then queues ahead of question-form
routing for the replacement process. Status reanchors and their provisional
cleanup retain the immutable channel captured when the bump began. Slack Option
values preserve valid identities up to 150 characters and omit longer values
instead of truncating them.
Explicit text forms remain available; `/sab-update current`
directly updates the current session while no-argument `/sab-update` opens its
chooser.

App Home is another view over that dispatcher. The canonical manifest enables
the Home tab and sends `app_home_opened` through the existing Socket Mode
connection. The owner receives fresh bridge/session state; other users receive
no session metadata or actions. Home navigation has no durable state, model and
effort options are refreshed from the provider adapters, and the new-session
modal rechecks the chosen top-level project plus every provider flag. Lifecycle
results remain in the normal control/session channels. This needs one manifest
reinstall on the existing app, but no additional OAuth scope, token, callback
URL, process, or app.

The parser accepts old provider-prefixed slash commands only as an unadvertised
upgrade shim while the owner replaces a 1.x manifest. No old command appears in
the canonical manifest, help, or public launcher surface.

## Session teams

`/sab-team` is owner-only administration over a provider-neutral, local-node
collaboration graph. Team creation makes the current authoritative private SAB
channel the coordinator. The Block Kit picker accepts only another exact
authoritative private SAB channel. Membership and permission changes are
persisted before acknowledgement and reported in affected channels. Each team
is a star: coordinator-to-worker tasks and worker-to-coordinator
replies/status/finals. Worker mesh is absent; files are denied until explicitly
enabled for that worker.

Stars nest into an owner-rooted tree. `coordinatedTeamForChannel` and
`parentTeamForChannel` each return at most one team per channel.
`activeTeamForChannel` returns the coordinated team, else the parent team.
`teamDepth` and `teamHeight` bound the tree to two team levels. Adding a worker
or creating a team refuses a second parent, a cycle or a third level, and
refuses a sub-team for a channel that holds exclusive work in its parent. A
task to a worker that coordinates a sub-team is **standing**
(`task.reservation = 'standing'`). It binds `session.teamStandingTaskId`
rather than `teamActiveTaskId`, so it never reserves or reports provider turns:

- `reportTeamTaskTurn` ignores it, and its completion declaration makes it ready
  for release;
- delivery is the same exact one-shot claim and transport as an exclusive task,
  with no staged provider turn and with `task.promptHash` journaled for hook
  provenance;
- coordinator messages for it are submitted only on an idle input surface, with
  `message.promptHash` journaled, and the attempt's fences are released on
  failure;
- its lifetime slides to 30 days after the last authenticated activity, and
  dormancy does not fail it.

The turn that handles a standing task's prompt or message gets a `delegated`
`teamTurn` for the worker's own team. `delegatedTeamTurnValid` checks it on
every use against the exact active standing task and session binding. It ends
with the turn, the task, or a restart's idle-turn cleanup.

Opt-in `team.autoRelease` calls the same `releaseTeamTask` path. It runs after
turn reports and completion declarations, plus a reconciler catch-all, and only
when `teamTaskReleaseReady` holds for the exact binding. It wakes an automatic
coordinator with a `released` event. A team whose coordinator channel is
archived is closed by the hourly sweep, which removes that coordinator from its
parent team.

`team.schedules` holds at most eight coordinator-registered wakes. The team
reconciler turns each due wake into one `schedule` continuation event, keyed by
schedule and occurrence and carrying its sanitized note. It does so only in
automatic, dispatching teams; elsewhere occurrences are skipped. `sab team
wake` resumes a dormant worker through the ordinary `resurrect` path, only for
an active task of the caller's team and at a bounded rate. The reconciler does
the same for a dormant standing worker with a pending coordinator message.

The agent surface is `sab team`, never Slack Web API access. Its loopback request
derives the source from process ancestry and requires exact PID, tmux, provider,
native session, active channel mapping, and local node. Agent-visible peers and
tasks contain aliases and authorized envelopes rather than raw destination
IDs. A short-lived bounded `session.teamTurn` gives only a current
owner-initiated coordinator turn dispatch and task-control authority;
collaborator and local terminal turns clear it, and so does a message from
another Claude session, which also marks the turn it touched so that turn can't move
the worker's tasks. Claude Code's own
background-command, subagent, and Monitor notifications do not clear it, nor do
a subagent's message, a delivery notice or the usage-limit reset prompt. They
are recognized by their leading provider envelope, or the reset prompt by its
exact text, even when Claude Code submits them mid-turn. A delegated worker task is
narrower still: only its exact assigned live session may reply. The coordinator
may cancel/replace its exact queued tasks and send an audited message to the
exact authoritative session owning an active task; every operation is bounded,
idempotent, and journaled before Slack or provider effects.

Tasks created by the current bridge use a two-phase completion protocol. The
end of one provider turn is only a durable report and moves the task to
`awaiting_release`; it does not clear the worker reservation. The worker
maintains an explicit bounded pending-gate set, must clear it, and must declare
completion before the coordinator can release the task. Coordinator follow-up
invalidates the old declaration. Accepted follow-ups fence completion and
release until exact provider delivery. Before provider input, SAB journals the
intended generation; accepted input promotes it to a bounded durable native-turn
fingerprint. Provider finals resolve that fingerprint by native turn identity or
event observation time rather than sampling mutable task state, so a delayed
earlier final cannot be mistaken for the follow-up result. An active provider
poller's fallback fingerprint advances at the same acceptance boundary, and a
delayed prompt acknowledgement may enter bounded history but cannot replace a
newer generation. Each asynchronous poller observation retains the immutable
generation with which it began and is invalidated when accepted follow-up input
advances that generation. Initial and follow-up envelopes both bind their exact
generation; an inherited native turn identity remains provisional until a hook
confirms it, and a recovered prompt acknowledgement is persisted before any
Slack audit await. Codex checks generation ownership before stopping a poller or
clearing live turn state. A discarded stale Claude final advances its transcript
offset only to the next generation marker whether it became stale before or
during finalization, while an authenticated completion declaration supplies the
same live worker proof as a reply. Once provider input succeeds, failure to persist that
activation is an uncertain delivery: SAB retains the task reservation and
never attempts a second transport. Pre-upgrade tasks without an explicit
completion policy retain provider-final semantics so an upgrade cannot
reinterpret an already-running turn.

Teams may opt into `auto-until-blocked` continuation. Every authenticated
worker reply—including ordinary progress and idempotent retries that heal a
dispatch—or task result is persisted and delivered before creating one deduplicated
continuation event. An idle authoritative coordinator receives a bounded,
bridge-marked owner continuation and rereads the authoritative inbox and team
context before dispatching. Existing teams remain `manual` by default;
automatic continuation is serialized per team, survives daemon restart through
the state journal, and pauses with an actionable owner notification when the
coordinator is missing, busy, or a safety/product decision is required.
On restart, a journaled active wake is accepted as delivered only when the exact
coordinator PID/tmux and provider turn are re-adopted. Otherwise it is settled
as interrupted, its matching bridge-owned authority is released, and the
uncertain prompt is never replayed. A persisted provider start timestamp is
historical context, not live-turn proof; recovery requires the provider poller
to have been restored from provider-specific post-restart evidence.
An independent durable `draining` mode lets active workers finish while blocking
queued claims and continuation wakes until dispatch is explicitly resumed.

The same coordinator provider turn may remain active across many worker refill
cycles. Its dispatch budget is never made unlimited: after the current budget is
exhausted, SAB can renew exactly one bounded budget only by atomically claiming
pending authenticated worker events for that exact automatic team. The claimed
event and replacement continuation authority are persisted together before a
new task, file staging, Slack audit, or provider injection. Manual teams,
collaborator turns, unrelated-team events, and an exhausted turn with no new
worker event remain denied.

Because the inbox is authoritative, all events pending when a continuation is
claimed are durably coalesced into one wake rather than replayed as separate
model turns. A task/reply lifecycle transition and its continuation event enter
the same atomic state write before any Slack delivery or provider wake. Covered
event keys bind task, reply, and task-lifecycle version and remain in the bounded
record after settlement for retry idempotency. A resumed Codex coordinator may exceptionally omit both prompt and
completion hooks. SAB may release only its bridge-owned turn/input fences after
the exact authoritative PID/tmux has shown the native idle input surface twice,
unchanged, after a grace period. This path never parses a transcript or terminal
answer and never completes a delegated worker task. A changed session, process,
turn fingerprint, queued input, permission, transition, or task resets the proof.
Ordinary busy waits receive one delayed visible notice instead of remaining
silent indefinitely.

The same hookless-resume fence applies to an ordinary owner turn in a worker
channel. Its Codex poller records the immutable session/PID/tmux/turn
fingerprint, requires the exact authoritative root process, and releases the
bridge-owned input and turn markers only after the repeated idle proof. It then
persists the cleanup before waking team reconciliation. Because the guard
requires no delegated task and the exact channel/session mapping, a fresh
queued task can claim that worker once without replaying a failed pre-reboot
task or mutating a replacement session.

A delegated Codex task uses a stricter variant of the same live proof. If the
exact continuously observed process returns to idle twice after the grace
period, the injected turn is over even when acknowledgement and completion
hooks are absent. SAB records a warning-bearing report, never fabricates a
stable final, and keeps the task and worker reserved for coordinator follow-up
or explicit release. An idle legacy task discovered during boot has no
continuous delivery proof and therefore fails closed instead. A persisted
`awaiting_release` report is already durable proof and is re-adopted without
replaying provider input, even while its provider is dormant. An owner may wake
that exact reserved session without submitting the wake message as task input.
Coordinator follow-ups are journaled and mirrored to both channels (to the
coordinator's alone when the worker channel has collaborators) before a
dormant provider defers their exact-once injection; successful injection creates
fresh in-memory turn proof for restart reconciliation.

Pi restart adoption never treats its persisted turn-start timestamp as current
liveness. SAB restores Pi polling and delegated-task proof only after a new
native extension status/start event from the exact re-adopted process. If that
proof does not arrive within the recovery grace period, the historical task and
all of its stale poller/input fences are released without replay. For every
provider, that period starts when boot has looked at all sessions again. Until
then no sweep judges or dispatches a team task, also when a turn ends meanwhile.

The process claim also requires the provider to be the root provider process
under the SAB tmux pane. Nested utilities such as `codex review` inherit the
parent environment but are rejected before SessionStart registration and before
any team or artifact authority check, so one-off child work cannot create ghost
channels or masquerade as the interactive session.

Task delivery is journal-first:

1. Revalidate source authority, owner turn, team edge, target mapping, and
   request identity; stage any approved files from the source workspace.
2. Atomically persist a unique queued task, then publish its complete bounded
   payload and idempotent status cards in both Slack channels.
3. Wait while the target is dormant, busy, switching, asking a question,
   awaiting permission, under maintenance, or owned by managed Pi work.
4. Serialize both visible instruction-card updates for each replacement and
   bind the final claim to that exact fully audited instruction revision. A
   revision too long for Slack's in-place edit is posted once as a new card,
   with the original card pointing to it. Failing updates back off instead of
   repeating every reconciliation sweep. Then
   reserve the worker input surface, atomically change `queued → dispatching`,
   populate `startedAt`, and bind `session.teamActiveTaskId` plus the exact target
   native session before provider injection. Availability derives from the same
   durable record, so no dispatching worker can be reported ready. A restart
   never retries an uncertain dispatch claim.
5. Accept `running` when the provider acknowledges the injected immutable task
   marker, or when the exact process-bound worker successfully journals a reply
   for that task. The latter is durable acceptance proof when a provider omits
   its prompt hook; it is not final-result proof. Claude's completed transcript
   path, Codex's Stop hook or matching successful App Server turn, or Pi's
   extension final event may report only the same task/session binding. A
   provider final changes a new task to `awaiting_release`, posts its report,
   and leaves `session.teamActiveTaskId` intact. Coordinator follow-ups are
   serialized in durable acceptance order; a coordinator release is persisted
   without being reclassified as an authenticated worker continuation event.
   The prompt hook recognizes the bridge's own task and message prompts first
   by a short-lived in-memory record of injected text. Once that expires, or
   after a restart, it uses the digest persisted in the provider-turn journal.
   Only an exact current-generation match for the bound task, session and
   channel is acknowledged. Neither path counts as local terminal input or is
   mirrored as typing.
6. A worker checkpoint atomically replaces the complete bounded pending-gate
   set. A completion declaration is rejected while any gate remains. Once the
   worker declares readiness with the work generation from its current
   authenticated prompt and a later exact provider-turn report exists, an
   authorized coordinator may release the task. A coordinator message invalidates stale
   readiness and fences release from journal acceptance through exact provider
   delivery. Release requires a readiness declaration and a subsequent report
   from the latest delivered work generation. "Subsequent" is proved by the
   provider-boundary observation timestamp, not by when delayed hook or Slack
   processing happened to append the report journal. Exact provider-turn keys coalesce
   duplicate lifecycle delivery without discarding later turns in that same
   generation; a terminal task can receive work only as a new
   linked task.
7. Persist `completed`, `completed_with_warning`, failure, or cancellation and a
   delivery claim before updating both audit cards and
   idempotently posting the stable result in the coordinator channel. A missing
   or uneditable audit card is reported with the result but cannot suppress it;
   reconciliation retries incomplete result delivery before releasing bounded
   state. Only fully delivered terminal records are eligible for TTL or journal
   pressure pruning, and the pruned journal is persisted before file cleanup.

Interim provider commentary remains in the worker channel; a worker explicitly
uses `sab team reply` to put selected progress in the source mailbox. Questions
and permissions stay on the worker's normal Slack surface. A coordinator uses
`sab team message` to answer or amend an exact active task, with a visible copy
in both channels (in the coordinator's alone when the worker channel has
collaborators); SAB refuses delivery while a question or permission surface
is open, and an uncertain provider attempt is never replayed. A disconnected
Pi stream is a known pre-write rejection: the journal remains pending and the
normal reconciler may deliver it once after the exact stream reconnects. Every
mutation response contains its journaled request receipt; after a client
timeout, `sab team mutation` queries that identity without replaying the
operation. Filtered,
cursor-paginated inbox reads expose only the caller's task envelopes and retain
the original instruction for that bounded journal lifetime. Interrupt, kill,
session death, team removal/closure, and expiry produce visible task failure or
cancellation. Bulk updates skip active worker tasks and cleanup preserves
dormant team channels.

Team file relay is separate from artifact grants. It applies the artifact
realpath/regular-file/count/aggregate-size validator to the exact source
workspace, hashes content for retry conflict detection, writes mode-0600 copies
under `~/.config/ccs/team-files`, uploads the copies to the linked Slack channel,
and injects only destination-private paths. Staged content and terminal task
metadata expire under the bounded journal.

Remote-node dispatch is deliberately not enabled. Task records already carry
node identities so the accepted authenticated command/event/file transport can
replace the local delivery adapter later without changing `/sab-team` or `sab
team`. See [Session teams](docs/session-teams.md).

## Provider adapters

### Claude Code

Claude inbound messages use the explicitly configured MCP Channel server,
loaded as a development channel. Claude Code 2.1.296 delivers a `server:`
channel only that way. Its per-launch confirmation is accepted by the consent
helper solely for SAB's own `server:slack-bridge`, and only on the affirmative
row. The same helper answers Claude's question about trusting the session's
folder or its repository, which each login asks once, and leaves any broader
question open. Hooks mirror
lifecycle and outbound final content; its transcript and statusline support live
progress, account usage, and topic metadata. `AskUserQuestion` uses the bounded
structured `PreToolUse.tool_input.questions` payload for Slack text,
descriptions, previews, and concise buttons, while tmux key input remains the
answer transport.
A pane parser handles only restart recovery, legacy Claude versions, and
post-Stop approval screens; a live structured form cannot be overwritten by its
width-dependent terminal rendering. For an owner-selected workspace, the
bounded startup helper confirms trust only after the affirmative trust row is
visibly selected; it fails closed on unknown prompt rendering. Claude keeps
consent and account-switching paths. Remote flagless sessions default to
`--dangerously-skip-permissions`; `--dsp` normalizes to that flag. `--chrome`
is Claude-specific.

Questions for approval reach Slack through the same Channel server. Claude
reports nothing when one ends in the terminal, and the relay does not name its
tool call. SAB therefore ties each card to the `PreToolUse` hook that precedes
the question, and closes the card once that exact call has a result in the
transcript of the agent that made it. A card whose call is unknown stays open
until Slack answers it. The pane is no evidence here: the command menu and the
transcript view cover a question that is still open. A card still open after
an hour gets one reminder in its channel, with a link to it. The record keeps
`remindedAt`, so a restart does not repeat it. Codex and Pi questions expire
after 9.5 minutes, before any reminder.

### Codex

Codex inbound text and interrupts use tmux. Hooks provide native IDs, turn
boundaries, permission decisions, and normally the stable final assistant text.
The App Server proxy is a bounded supplementary egress path: it forwards every
protocol frame unchanged, submits completed `agentMessage` values explicitly
marked `commentary`, and holds one `final_answer` until its matching successful
`turn/completed`. That final uses the same durable turn claim as a late Stop
hook, addressing Codex App Server releases that omit Stop without parsing the
transcript or terminal. It never emits commands, command output, diffs, plans,
reasoning, or deltas. Stable commentary/final deliveries retain their App
Server source order across loopback retries, so a later final cannot overtake
an earlier response. The proxy stamps a final at the App Server completion
boundary; if loopback or Slack backoff delays delivery beyond the start of a
newer turn, that older final cannot clear the newer poller, status, reservation,
or delegated-task lifecycle. On proxy shutdown, commentary backoff is curtailed, both
WebSocket ingress surfaces close to establish a final frame boundary, and the
latest accepted delivery tail is followed until it is stable for one event-loop
turn, for up to 30 seconds. Stable finals keep
their real retry spacing during that drain, so transient pressure is not turned
into an immediate exhausted burst. The runner keeps the correlated App Server
alive until that drain finishes so the daemon can still prove the delivery's
process ancestry. Drain
exhaustion is printed with the proxy diagnostic and makes the runner fail
rather than silently treating a possibly missing final as success. Before
applying the exact-process fence, the daemon
canonicalizes npm's persistent App Server launcher to its direct matching
native child—the identity emitted by lifecycle hooks—and then revalidates that
child against the exact tmux. If either sidecar cannot start, the runner falls
back to the direct TUI. Transcript JSONL is never parsed; `ccusage` is the
public usage adapter. One bounded TUI exception handles Codex's fixed model
capacity rejection, which can return to idle without emitting `Stop`: only the
exact warning in the visible terminal tail, on a proven idle input surface and
across two consecutive live observations, may replace the working timer with a
failure. Startup recovery applies the same exact current-tail check to a
persisted orphan turn. Stale scrollback and conversational mentions never
qualify. Every SAB-managed Codex TUI receives the fixed internal
`check_for_update_on_startup=false` override so its detached startup cannot be
captured by the native update chooser; provider binaries are updated only by
the explicit SAB maintenance path. The override is not persisted as a user
launch flag. A legacy chooser that still appears during provider switching is
recognized as an immediate actionable startup failure. Remote flagless
sessions default to Codex's canonical dangerous flag (`--yolo`). Requested
model/effort are durable launch intent, distinct from the actual model reported
by Codex. A capacity fallback may update the actual model shown in the topic,
but it cannot overwrite the requested model used on the next resume; a mismatch
is reported visibly in the session channel. A footer becomes the new durable
resume intent only when the idle, authoritative TUI also renders Codex's
explicit `Model changed to …` confirmation; a plain footer mismatch is never
treated as operator intent because it may be a capacity fallback. Claude and Pi similarly rebuild resume arguments
from their latest known native model and effort, stripping stale original
model/effort flags first.

### Pi

The SAB extension owns Pi's bridge-facing lifecycle and streams. Built-in tools
are unrestricted by default; SAB `--safe` adds a fail-closed Slack decision per
tool call. Pi `--approve` is separate project-resource trust.

On each daemon-stream connection the extension reports whether Pi's native
input surface is idle. That exact-session observation restores polling for a
live re-adopted turn, or releases stale busy/task state without replay when Pi
has already returned to its prompt. Persisted timestamps alone never prove a
turn is still running.

Ordinary owner prompts use persisted adaptive routing. A no-tools classifier
receives only visible prompt text and fails toward managed execution.
Collaborator prompts remain native. `/sab-run` can force a bounded
planner/worker/independent-reviewer state machine with wall-clock, parent-turn,
subagent, and review budgets. Read-only children do not inherit bridge identity,
Slack/upload capability, session state, extensions, skills, project approval,
or writable tools.

## Working status and output

Hooks start provider-specific live pollers. The daemon stores restart metadata
needed to recover an in-progress turn, finds the frozen Slack status message on
boot, re-adopts it, and continues the original elapsed duration. New channel
content re-anchors the status as the latest item without resetting it. All
status mutations pass through one workspace-wide, rate-safe queue. Superseded
timer edits are cancelled before Slack I/O, and end-of-turn cleanup has priority
over cosmetic updates from other sessions; a clear with no posted status never
consumes an API slot. Provider commentary and finals use the ordinary
per-channel output path without waiting for status mutation, so a Slack
`chat.update` backoff cannot hold the stable response behind its timer. Queue
pressure is visible through `/sab-health`.

Final text comes only from provider-stable sources. Claude reads completed
transcript records, Codex uses either the Stop hook's final field or the exact
App Server `final_answer` after a successful matching `turn/completed`, and Pi
uses its extension event. The two Codex sources atomically claim the same native
turn before Slack delivery. Codex turns that omit `UserPromptSubmit` are tracked from the
successful bridge injection, and a rendered `Working (...)` footer allows
restart re-adoption when the timestamp was lost. Two unchanged idle-surface
observations can release an owner turn. That proof includes a digest of the
actual visible pane, so changing tool output cannot satisfy it; working timers
and wrapped interrupt hints remain busy. No terminal text is retained. For an exact delegated turn observed
continuously by the live poller, they complete that task with an explicit
warning and never fabricate or replay a final. An already-idle delegated task
discovered only during boot still fails closed. Deduplication fences hook
retries and restart races.

## Provider switching

Switching is a journaled transaction:

1. Validate the source mapping, idle state, target choice, and target flags.
2. Optionally inspect root `AGENTS.md` and `CLAUDE.md` and produce a bounded,
   hash-protected instruction proposal for owner review.
3. Capture a private source-native handoff. It is not mirrored into Slack.
4. Stop the source process and launch/resume the target in detached tmux.
5. Wait for the target's native input surface and run a private read-only
   validation turn.
6. Atomically commit the target mapping, update the topic, and release queued
   owner messages.

The source remains authoritative until commit. Any failure rolls back, reaps
the provisional target, and restores/resumes the source. A daemon restart uses
the same journal to make the rollback deterministic. Collaborators are rejected
during a switch; owner messages are bounded and queued. Artifact grants for the
source are revoked at commit and grants for queued messages are minted only for
the committed target.

## Collaborators and artifacts

The session status picker calls `conversations.invite` before modifying the
per-channel prompt allowlist. Invitation failure is shown to the owner and
leaves the user untrusted. Collaborators may prompt only a live explicitly
allowed session; they cannot run slash commands, resurrect, or answer
permissions.

Accepted owner/collaborator prompts may receive an opaque one-use artifact
grant. It binds sender, message/thread, provider, native session, pid/tmux,
channel, and canonical workspace. The agent supplies only file paths. The
daemon fixes the Slack destination and validates realpath containment, regular
file type, count, aggregate size, expiry, and replay state.

## Loopback APIs

Port `8877` binds only to loopback and carries hooks, status, provider streams,
permission decisions, artifacts, terminal control, session-team mailboxes,
legacy `/spawn`, and the automation lifecycle API. It must never be proxied or forwarded. Script-facing
mutations require JSON and reject browser Origin/fetch metadata and non-loopback
Host headers.

Terminal endpoints are:

- `GET /terminals`
- `POST /terminals/open` with `{ "selector": "…" }` or `{ "all": true }`
- `POST /terminals/close` with the same shape

Automation endpoints are:

- `POST /automation/sessions`
- `GET /automation/sessions/:externalKey`
- `POST /automation/sessions/:externalKey/stop`
- `POST /automation/sessions/:externalKey/release` (explicit owner, exact binding)

Opt-in account-pool owner endpoints (absent in `off` mode) are:

- `GET /account-pools/status?channel=CHANNEL_ID`
- `POST /account-pools/refresh` with `{ "account": "ACCOUNT_ID" }`
- `POST /account-pools/switch` with exact channel, session, account, and request ID
- `POST /account-pools/reconcile` for one exact interrupted live handover
- `GET /account-pools/inventory` with groups, metadata, and exact usage references
- `POST /account-pools/manage` with request ID, expected revision, and strict edit

They use loopback/script-origin checks, strict bounded JSON, and the sole daemon
state writer. Neither credentials nor caller-selected remote URLs are exposed.

The local CLI also exposes side-effect-free `sab automation validate-flags`.
It invokes the canonical provider adapter directly, allowing a project
orchestrator to reject invalid argv before allocating project resources.

Team endpoints are:

- `GET /team/context`, `/team/peers`, and `/team/inbox`
- `GET /team/tasks/:taskId` and `/team/mutations/:requestId`
- `POST /team/send`, `/team/reply`, `/team/checkpoint`, `/team/complete`,
  `/team/release`, `/team/continue`, `/team/message`, `/team/replace`,
  `/team/cancel`, and `/team/mode`
- `POST /team/schedule`, `/team/unschedule` and `/team/wake`; `GET
  /team/schedules` and `/team/tree` (coordinator controls with their own
  receipts, not task mutations)

Every endpoint rejects browser origins and non-loopback Host values. Team
mutations additionally require exact provider-process/tmux ancestry; no bearer
capability or Slack destination is accepted from the caller.

Automation creation atomically records its external key and deterministic tmux
identity before launch. Duplicate keys return the existing record; a key first
used for a named or team-bound request must be retried with the identical
request, or it fails with `external_key_conflict`. Native
session/channel correlation precedes collaborator invitation; all invitations
and name resolution precede whitelisting and initial-prompt injection. The
prompt is claimed at most once and receives no artifact grant. Exact stop
revalidates every binding, revokes grants and handoff state, stops only the
correlated process/tmux, and optionally archives only that immutable channel.
An explicit `release` instead journals completed bootstrap ownership as
`released`, preserving the external-key receipt, conversation, channel,
collaborators and initial-prompt claim. It proves the exact local current
session/channel/provider/cwd/process and expected tmux; when native resume has
replaced the original tmux, that old tmux must be absent. No provider is stopped
and no history or whitelist is detached. Release retries return the same
receipt; duplicate creation never launches/prompts again. A released record is
ignored by adoption/ownership recovery and its stop endpoint refuses mutation.
Codex automation startup does not depend solely on a release-specific hook:
the transparent proxy forwards a validated root App Server `thread/started`
identity to `/codex/bootstrap`. The daemon accepts it only while the exact
automation is `launching` or `awaiting_session`, with matching canonical cwd,
tmux, and provider-root ancestry, then feeds it through the ordinary
SessionStart/channel/invitation/prompt correlation path. Concurrent native-hook
and App Server events deduplicate there. Unrelated sessions, stopped records,
cwd mismatches, replacement identities, and child threads cannot adopt it.

Ordinary `/sab-new codex` launches use the same typed identity and fenced hook
path. `codex-spawn-bootstrap.mjs` records the exact tmux, the real path of the
requested directory, and flags before spawning. A per-tmux reservation serializes competing native
thread identities; existing session/channel authority and process ancestry
are rechecked before registration. Native hooks and App Server events share
the normal channel/startup completion gates. These claims live only in the
daemon that requested the launch and expire after 60 seconds. A timeout is
reported in the originating Slack channel instead of leaving only a spawning
notice. No initial prompt, provider inference, automation ownership, or extra
channel is needed to initialize the session.

A request with `channelName` or `team` creates its private Slack channel before
launch, in the `preparing_channel` state. The record is journaled first, and the
exact attempted name is journaled before each Slack call. Creation uses a
single-attempt Slack client that never retries or waits out a rate limit, so a
lost response cannot turn into a later attempt's `name_taken`. A definitive
Slack rejection (for example `name_taken` for a requested name) or a rate limit
removes the record, so nothing exists and the key can be reused. An
unconfirmed create fails the record closed, and stopping it keeps the
attempted name as `stop.unresolvedChannel`. A preparation found by boot recovery, but not
owned by the current process, fails as `channel_creation_interrupted`. A
requested name is never suffixed. The prepared channel is recorded in
`channelTmux`, and the first SessionStart from the automation's exact tmux binds
it without a Slack lookup and never mints another channel. Correlation then
requires that exact channel.

`team` binds the new channel as a worker of the caller's team. The caller must
prove its exact coordinator session, as for `/team/*`, and hold a current owner
or matching continuation dispatch authority. Reserving the slot consumes one
dispatch and takes a `pendingMembers` reservation keyed by the external key.
The reservation counts toward the member limit and owns its alias, all in the
same journal write as the record. Once Slack returns the channel ID, the
reservation becomes membership with `addedBy` provenance. If `team.task` is
present, a queued task carrying `bootstrap.externalKey` is created in the same
mutation. Until an automation is `active` (channel bound, collaborators invited
and input ready), its channel reports the busy reason `automation setup`. No
team task reaches it; before SessionStart, such tasks wait rather than fail. The
team dispatcher also holds the bootstrap task itself until then. It then
claims and injects it with the normal task header and exactly-once claim. A
failed or stopped automation fails its held task. Stop removes the channel's
worker membership, cancelling only that membership's active tasks, and closes a
team the channel coordinated, before detaching the session record. Terminal
task history and audit cards remain.

## Installation and updates

`install.sh` maintains one checkout and the historical
`si.sergej.claudeslackproxy` LaunchAgent label. It installs only the `sab`
symlink and removes old launcher symlinks. Existing `CCS_*`,
`~/.config/ccs`, old checkout paths, control channels, state records, and local
port remain compatible. A no-reload staged activation checks both the loaded
LaunchAgent job and its installed plist working directory, then refuses a
different or unverifiable checkout before any mutation. For a piped installer,
that check precedes even clone or pull. This remains effective when the plist
was moved or deleted while launchd retained the job, so development worktrees
cannot replace live Git state, hooks, or the public executable.

Self-update and release rollout must occur from a clean release commit during a
maintenance window. The prior tag and config backup remain available until
existing and new sessions for every installed provider pass the release
canary.

The multi-node foundation adds no listener by default, Slack scope, manifest
command, or second Slack daemon. Explicit listener configuration enables only
one-use enrollment and authenticated heartbeat transport. Remote provider work
remains unavailable until durable replay, node-local lifecycle, coordinator
projection, and node-scoped Slack authorization pass the remaining delivery
gates in the accepted architecture document.
