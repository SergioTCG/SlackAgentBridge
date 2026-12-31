# Account pools and migration preparation

Status: **off by default; experimental opt-in runtime implemented**. Staging
alone never activates monitoring or changes live bindings. The default Claude
account switch remains compatible; explicit runtime modes add account-scoped
sampling, pool-aware handover, and guarded automatic selection. A controlled
native-provider canary remains required before production rotation. This
document distinguishes implemented code from live-provider proof.

| Capability | Candidate state |
|---|---|
| Group/account CRUD, membership, preferences, routing, drain/retire | Implemented; revision-guarded, no credential deletion |
| Claude/Codex isolated full login and inactive native refresh | Implemented; real new-account login/refresh canaries required |
| Usage polling, resets, sticky selection, conservative switch-back | Implemented; unknown scope/auth/usage fails closed |
| Idle native account handover | Implemented; evidence that the target login starts gates automatic selection |
| Instant active/delegated quota-blocked continuation | Not implemented; no safe checkpoint/background-job proof in current bridge contract |
| Live migration/activation | Not performed by development; explicit maintenance and canary required |

This is **not yet an unrestricted unattended-rotation release**. Idle sessions
are canary candidates, not automatic permission to restart all sessions.

## First-stage commands

```bash
sab account preview
sab account preview --provider claude --json
sab account capabilities --json
sab account capabilities --probe --json
```

The public executable remains `sab`. These are local owner-machine inspection
tools, not Slack actions or daemon endpoints. The canonical Slack manifest is
unchanged. There is deliberately no `--apply` flag.

### Migration preview

The preview reads only:

- `accounts` and `state.json` under `CCS_CONFIG_DIR` (default `~/.config/ccs`);
- `~/.claude.json`, or `.claude.json` under an explicit `CLAUDE_CONFIG_DIR`;
- `auth.json` under `CODEX_HOME` (default `~/.codex`).

It does not read provider transcripts, query macOS Keychain, invoke a provider,
refresh credentials, make network requests, create configuration directories,
chmod files, or write state. Sources are limited to regular files and bounded
bytes: 1 MiB for each credential source, 4 MiB for Claude metadata, and 32 MiB
for state. Registry parsing permits at most 256 distinct aliases and 1,024
nonempty rows; output maps at most 4,096 authoritative bindings. Excess or
malformed input produces a blocking diagnostic instead of silent approval.

The JSON contract has `schemaVersion: 1`, `readOnly: true`, `canApply: false`,
and `automaticSwitching: false`. It contains:

- `accounts`: provisional provider-scoped candidates, aliases, credential
  evidence, and unverified email hints;
- `groups`: one-member candidate groups for every legacy alias and each native
  default, all with automatic switching disabled;
- `bindings`: proposed group references for exact authoritative local
  channel/session mappings; stale/standby records are omitted, and remote,
  mismatched, missing, or conflicting account bindings require review;
- `issues`: bounded fixed-code diagnostics, never raw input/error fragments;
- `summary`: named aliases, distinct stored credentials, and binding counts.

Candidate IDs are deterministic alias-based references for comparing previews,
not durable identities. A native-default candidate does not imply that a valid
login exists: file evidence may be missing, stale, overridden by environment,
or superseded by Keychain/provider settings. This is an offline snapshot, not
proof of process liveness or effective authentication.

Identical stored token bytes are grouped without printing any token bytes,
fragments, or credential-derived hashes. The original alias names still receive
separate singleton groups pointing at the same candidate. Different token
bytes may belong to the same subscription; cached matching email addresses
also do not prove a common account or independent quota. Never infer extra
capacity from the number of aliases, tokens, or groups.

Claude login metadata cannot identify an unrelated named setup token. Codex
ID-token payloads can supply an email hint but are not signature-validated or
authenticated by this command. Both remain `cached-unverified`; absent,
overridden, malformed, or API-key-only identities remain unresolved. Email
housekeeping requires provider identity proof or owner-assisted enrollment.

Reports contain private email/session/channel metadata even though they omit
credentials. Do not commit real previews, auth files, or state snapshots.

### Capability evidence

Without `--probe`, the command reports documented interfaces and explicitly
unproven capabilities. `--probe` additionally executes only:

- `claude --version` and `claude auth status --help`;
- `codex --version` and `codex app-server generate-json-schema --out …`.

Each provider runs with disposable configuration roots, a minimal environment,
bounded execution time/output, and no inherited credentials, bridge/tmux
identity, or session authority. There is no account RPC or App Server listener,
login, token refresh, inference, conversation start/resume, or live session
interruption. Generated probe files are removed afterward. Native stdout/stderr
and arbitrary error text are never forwarded into the report.

Structured Codex evidence checks the actual request methods and response fields
for account email and quota utilization/reset time, plus optional multiple
buckets, explicit account binding, and backend ordinary-usage permission.
Schema support is **not** an entitlement check or a successful live query.
Claude help support likewise does not show that a setup token can reveal its
email or inspect an inactive subscription.

The documented sources are:

- [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [Codex App Server account and rate-limit APIs](https://learn.chatgpt.com/docs/app-server)
- [Claude authentication and setup-token scope](https://code.claude.com/docs/en/authentication)
- [Claude status-line rate limits](https://code.claude.com/docs/en/statusline)

Claude status-line rate-limit fields are response-derived and can be absent.
Rerunning a status script or passing an expected reset time is not proof of a
fresh backend observation. Setup tokens are documented as model-request-only;
inactive-account polling and reliable identity discovery require a separate
credential/capability proof. Never spend inference tokens just to inspect quota.

## Intended architecture after proof

1. **Account identity:** an opaque stable ID with provider, verified registered
   email, workspace/organization identity, and credential references. Email is
   a display/selection value, never a shell/path identifier. Credentials stay
   node-local and separate from ordinary state, logs, and Slack.
2. **Groups:** owner-defined permitted accounts and a selection policy. A group
   can have provider-specific members; rotation never changes the session's
   provider, requested model, effort, context size, or permission posture.
   Adding an account is explicit authorization to send that group's session
   context through that account/workspace, not just additional quota.
3. **Bindings:** durable group ID plus effective and optional preferred/pinned
   account. Old alias and implicit-default references remain readable until an
   explicit, backed-up, idempotent migration is applied. Existing sessions do
   not restart merely because the registry is upgraded.
4. **Usage:** one observation per independently metered principal/workspace/
   model/bucket, with timestamp, freshness, backend permissions and reset time.
   Credential aliases and shared workspace quotas do not create capacity.
   Account-level concurrency reservations apply across every group/session.
   `ccusage` remains the transcript-derived token/cost adapter; subscription
   quota is a separate explicit provider-telemetry contract.
5. **Selection:** sticky capacity-aware assignment with headroom, applicable
   windows, observed burn rate, reset timing, concurrent reservations,
   cooldowns, and minimum-benefit thresholds. Unknown is not zero usage. Passed
   reset time triggers revalidation, not assumed recovery. Fresh explicit
   backend denials cannot be overridden by attractive percentages.
6. **Handover:** a durable exact-session account transaction around native
   restart/resume, with input fencing, startup/account verification, bounded
   failure recovery, and preserved task/turn/channel authority. It must not
   reuse generic kill as a task-release mechanism or replay uncertain work.
7. **Presentation:** extend `/sab-account`, `/sab-usage`, and App Home, preserving
   textual compatibility. Show group, verified effective email, all applicable
   windows, data age, reset time, pending switch, and reason. Routine polling
   does not produce Slack status spam.

No account may be selected outside its authorized group, node, workspace, or
model entitlement. Missing credentials fail closed, not into the machine login.
Auth expiry, transient throttling, plan exhaustion, model capacity, billing,
and provider outage are different states, not interchangeable reasons to rotate.
Do not silently downgrade models or consume paid overages/reset credits.

## Inactive registry commands

Staging records owner-confirmed identities and policy separately from activation.
It does not require every credential to support live usage monitoring, and
cannot enable rotation. Registry inspection accounts remain
`monitoring: "not-enrolled"` and `automaticEligible: false` even if individual
credentials were verified separately. Owner-confirmed email is deliberately not
labelled provider-verified.

```bash
sab account registry plan --input enrollment.json --json
sab account registry stage --input enrollment.json --expected-revision 0 --json
sab account registry status --json
sab account registry check --channel C0123456789 --provider claude --json
```

`plan` reads the supplied enrollment, legacy aliases, an optional staged
registry, and `state.json`. It never writes anything. Its output includes exact
active and validated standby native legs, permitted bindings to preserve,
required account corrections, and unresolved/nonlocal bindings to review.
It never includes prompt text, grants, model/effort fields, or task content.
This is a state snapshot, not proof of liveness. Native login references do not
prove which credentials a live process actually uses.

`stage` writes **only inactive metadata**. It does not rename the old aliases,
copy credentials, correct session bindings, restart providers, or alter grants,
tasks, native history, or model/effort. `status` and `check` are read-only and
never create a missing registry. `check` resolves provider-specific IDs, owner
keys, email selectors, and legacy aliases through the same pure policy checker;
its `runtimeAllowed: false` result means a local policy check is not activation.
An ambiguous email shared across workspaces requires an exact key, ID, or alias.
Registry operations are local-node only. Runtime owner endpoints are separate
and disabled by default; there is no new Slack command or scope.

### Enrollment format

Supply JSON through stdin (`--input -`) or an owner-owned private regular file
(`0600`, no symlinks). Never put credentials in this file. Example with fictional
identities and channel IDs:

```json
{
  "schemaVersion": 1,
  "requestId": "owner-enrollment-1",
  "accounts": [
    {
      "key": "owner-claude",
      "provider": "claude",
      "email": "owner@example.test",
      "identityConfirmed": true,
      "credentials": [{ "kind": "native-default" }]
    },
    {
      "key": "owner-codex",
      "provider": "codex",
      "email": "owner@example.test",
      "identityConfirmed": true,
      "credentials": [{ "kind": "native-default" }]
    },
    {
      "key": "client-claude",
      "provider": "claude",
      "email": "client@example.test",
      "identityConfirmed": true,
      "credentials": [{ "kind": "legacy-claude", "alias": "client" }],
      "allowedChannels": ["C0123456789"]
    }
  ],
  "groups": [
    {
      "key": "owner",
      "name": "Owner",
      "members": ["owner-claude", "owner-codex"],
      "preferred": { "claude": "owner-claude", "codex": "owner-codex" }
    },
    { "key": "client", "name": "Client", "members": ["client-claude"] }
  ],
  "routing": {
    "defaultGroup": "owner",
    "channels": { "C0123456789": "client" }
  }
}
```

The full legacy alias inventory must be covered. If two aliases have identical
stored credentials, both references must belong to the same account. The
example assumes `client` is the only named legacy alias; extend it for your
inventory. Native Claude and Codex default logins are different provider
identities, even when their emails match. `workspaceId` is optional; use it to
distinguish separately authorized workspaces, not to claim independent quota.
Reference types are native default (one per provider), existing named Claude
credentials, and `{"kind":"codex-profile","profile":"PROFILE"}` or
`{"kind":"claude-profile","profile":"PROFILE"}` for additional
Codex logins. Paths are never accepted in an enrollment.

Unknown fields are rejected, including token bytes, alleged monitoring proofs,
node overrides, and auto-enable flags. Schema version 1 permits at most 128
current accounts, 64 groups, 32 references per account, and 4,096 channel routes.
Email is a display/selection value, never a path. Keys use bounded ASCII
letters/digits plus `_ . : -` (starting with a letter/digit). Stable account and
group IDs are allocated only when staging, and survive display/group renames.
An account key cannot be reused for a different provider/email/workspace.

Channel group routing and account ceilings are separate: adding the client
account to another group must **not** let its aliases escape `allowedChannels`.
An omitted/null ceiling means no additional account-level channel restriction;
an empty array makes the account ineligible everywhere. Selection still
requires provider compatibility and membership in the channel's selected group.
Permitted existing accounts remain sticky: an enrollment's preferred account
does not by itself rebalance already-correct live bindings.

### Atomicity, retries, and private recovery history

Only explicit staging creates `~/.config/ccs/account-pools` (`0700`). Metadata
lives in immutable `revision-000001.json`, `revision-000002.json`, and so on
(`0600`). The caller must supply the last observed revision (zero initially).
The writer fsyncs private prepared bytes before exclusively publishing the next
revision. A crash before publication leaves the old registry; a crash after it
leaves the new one. Concurrent writers cannot overwrite each other. Abandoned
`.pending-*` files are ignored and never treated as revisions; there is no lock
requiring manual recovery. Staging does not delete another writer's files.

The same request ID and normalized enrollment return `already-staged`, even
after later requests, without allocating new IDs or changing current policy.
The response includes the request's `appliedRevision` and the latest registry.
A reused ID with different input returns `request_id_conflict`; a new request
with a stale expected revision returns `revision_conflict`. A changed legacy
credential source returns `legacy_credentials_changed`. After reviewing the
complete revised alias ownership, a **new** request ID plus explicit
`--accept-source-change` permits `plan`/`stage` to enroll that new source at the
expected revision. Old request IDs cannot approve credential changes; new
registry revisions invalidate runtime quota/canary eligibility. Private
receipts and source digests never enter
public JSON output. No daemon enforcement is implied by a successful stage.

Keep the private revisions for recovery and future reviewed activation. Do not
delete the newest revision to bypass validation or restore old channel policy;
there is no activation or live rollback command in this stage. Invalid latest
state, missing revision numbers, insecure modes, and symlinks fail closed, never
fall back to an earlier policy or silently chmod a file. Version 1 bounds the
history to 4,096 revisions (including permanent request receipts), 256 historical
account keys, and 128 historical group keys; exhaustion requires a designed
migration, not deleting deduplication receipts. Enrollment, staged revisions,
and reports contain private emails and channel identities: do not commit them.

## Opt-in runtime and operating boundaries

`CCS_ACCOUNT_POOLS` configures the daemon, not an individual provider process:

| Mode | Sampling | Account handover |
|---|---|---|
| `off` (default) | None; no registry I/O | Existing legacy Claude path |
| `shadow` | Account-scoped, serialized, durable | Recommendations only |
| `manual` | Same monitor | Explicit owner request, idle exact session only |
| `auto` | Same monitor | Manual behavior plus safe-boundary rotation onto logins known to start |

Changing this configuration requires a controlled daemon rollout. No command
here edits the live daemon configuration automatically. Stage the registry
first, review all migration corrections, and never mistake a shadow
recommendation for a completed account change. Native resumption still uses
the latest model/effort/flags; a pool never changes provider or downgrades them.

Enabled `/sab-account` shows the channel group, current email, each provider-
compatible member's quota/freshness/status, and selection reason. An explicit
email, stable ID/key, or alias chooses a permitted account; `default` resolves
the group's provider preference, not an unrestricted machine-login bypass.
`/sab-usage limits` uses the same account-scoped view. Pi remains unaffected.
Legacy aliases stay readable as credential references rather than being
destructively renamed.

Session channels can include collaborators and outside guests, so account
details stay in the control channel. Typed in a session channel,
`/sab-account`, `/sab-account groups` and `/sab-usage limits` post the status,
the picker and the account list to the control channel, and leave only a
pointer in the session channel. The picker acts from the control channel on
its exact session, which must still be bound to its own channel. A switch
someone chose, a saved selection or a usage-limit pause that lasts tells the
session channel what happened without naming an account; the owner gets a copy
naming the accounts in the control channel. Without a control channel that copy
is dropped, never posted to the session channel instead.

**Automatic moves are quiet.** When SAB moves a session by itself (at a usage
limit, back to its preferred account, or off a draining one), its channel gets
no message: not for the switch, the resume or the completion. The control
channel still gets every move's notices. The session channel hears only of
trouble:

- the move was rejected three times in a row, once per run of rejections. The
  earlier ones are logged and retried;
- SAB could not confirm that the session resumed, also when a daemon restart
  cut the move short. Choose an account for it with `/sab-account`;
- the provider did not start again, as for any resume;
- a turn paused at a usage limit is still paused after 5 minutes, at most once
  every half hour.

A channel that was told of a problem is also told when the move completes.

Private local JSON commands are:

```bash
sab account pool status --channel C0123456789 --json
sab account pool refresh --account ACCOUNT_ID --json
sab account pool switch --channel C0123456789 --session NATIVE_ID \
  --account owner@example.test --request-id owner-switch-1 --json
```

An explicit selection for a provably dormant non-team session is saved as
`selected` without starting a provider; it applies on the next owner resume and
does not count as a successful canary. Historical PID/tmux claims must be proved
dead and rechecked against racing native adoption. Resume fails closed when its
saved account violates the exact channel policy. Named-account new-channel
launches cannot bypass that policy: create the channel, review its immutable
route, then choose a permitted account there.

`status` reports the last switch request/phase, current binding, observation
timestamps, and candidate reasons. After a switch timeout, query status before
retrying the same request ID; never invent another ID to replay an uncertain
restart. A new request with the same ID and different intent is rejected.
State receipts are bounded to 4,096; exhaustion requires a designed migration,
not silently pruning deduplication identities. Interrupted handovers block
new input, automatic handover, and ordinary resume for that channel and require
operator inspection. The next Slack prompt never silently retries them.
A handover rejected before teardown leaves the provider running, and its notice
names the cause. While the switch is still needed, SAB retries an automatic
one after 15 minutes, doubling per consecutive rejection up to four hours, and
announces the third rejection in a row. An explicit switch is announced and
never delayed.
`sab account pool reconcile --channel ID --session NATIVE_ID --request-id
ORIGINAL_ID` (or `/sab-account reconcile ORIGINAL_ID`) verifies an already-live
exact target without restarting or replaying input, and creates no automatic
proof. If a daemon restart lost the replacement's only SessionStart, it first
adopts the shallowest Claude process of the journaled single-pane replacement
tmux, and only when that process resumes the exact native session. A
dead/incorrect replacement needs an explicit new manual handover after
credential correction, not automatic resurrection. Failed
disk persistence fences further pool mutations without stopping providers.

The sampler never attaches to a live App Server, creates a conversation, spends
inference tokens, consumes reset credits, or enables overage.
Claude uses fixed profile/usage endpoints and verifies email/workspace identity.
Scope-limited setup tokens remain `scope-unavailable`; no unrelated native quota
is substituted. Native default Claude inspection supports the standard macOS
Keychain/private-file store and Linux private-file store; unrelated custom
`CLAUDE_CONFIG_DIR` defaults remain unavailable rather than guessed. Explicit
Claude profiles use their exact native config directory and directory-keyed
Keychain entry/private file. Ordinary Codex probes use account RPC in a temporary
ephemeral-storage process, with access-token-only input and no refresh token.
An isolated inactive profile may instead refresh through its native provider
under an exclusive lease. The Mac's own Claude login is renewed through Claude
the same way once no session runs on it (see below). Active profiles, a Mac
login that a session runs on, and the default Codex login are never refreshed
by SAB. Unknown or expired credentials do not become eligible just because a
usage window reset.

Polling is serialized across accounts, deduplicated per account, and ordinarily
every five minutes with jitter. Failed reads back off to one hour. Reset time
can shorten a successful sample's next poll, never below one minute. All
available windows/buckets constrain eligibility conservatively; any backend
denial defeats attractive percentages. Unknown/stale data is never zero usage.
The current policy reserves ten percent headroom and conservatively accounts
for shared-principal live-session reservations (one percentage point per idle
session, five per busy session). These are safety margins,
not measured future token consumption or a guarantee that limits cannot be hit.

Eligible current assignments stay sticky. Confirmed exhausted headroom may
select another permitted account. Scope/auth/network/model-capacity failures
alone are not quota-exhaustion evidence and cannot trigger rotation. Preferred
switch-back requires a fresh post-reset sample, at least 20 percentage points
of benefit, and a 15-minute cooldown. An automatic move also needs fresh
evidence that the target account's login starts (see *Launch checks* below).
An automatic move away from an account that still works leaves a session that
holds a standing team task, a team's coordinator, where it is. A restart would
end its wake-up timers and background agents without telling it. Its owner's
switch moves it, and so does a usage-limit handover, which names the stopped
jobs to the agent.
It needs no earlier move between that exact pair of accounts, and a registry
edit does not reset anything. No global login files are swapped behind live
processes.

Fresh backend identity is checked before teardown and again against the exact
replacement's verified provider-root/profile binding before committing.
Scope-limited legacy tokens may still switch manually, but are explicitly
unverified and never earn automatic moves. Policies are enforced
before new-channel prompts, automation initial prompts, queued input, and
provider-switch handoff transfer. Shadow mode does not enforce these routes or
clear the legacy launch environment.

Active turns, delegated team work, questions, permissions, sessions whose
automation is still setting up, private maintenance, provider switches, dormant
sessions, and another restart are not eligible, except as described under
usage-limit handover below. A session that a fully set-up automation owns is
eligible like any other, because the automation follows it to the replacement
terminal. Neither is a Claude session that has not received its
first prompt: Claude writes no conversation until then, so `--resume` would
exit at once. An input-fenced restart is journaled before teardown
and rechecks authority/idleness after its Slack notice. The exact provider-root
PID/tmux and two unchanged native idle-surface snapshots must be verified before
teardown; absent hooks/pollers alone never prove idle. Startup must re-adopt
the same native conversation/settings and exact account binding before commit.
Boot never retries a journaled uncertain restart. This stage does **not** offer
instant mid-tool handover or speculative replay of a quota-blocked prompt.
Existing task reservations/background work are protected by refusing those
handovers, with the one exception below.

### Launch checks, waits and the Mac's own login

**Launch checks.** A login that stops Claude before SessionStart (a sign-in,
updated terms, first-run screens, the Claude in Chrome dialog, or the
bypass-permissions prompt) would strand any session moved onto it. So an
automatic move needs evidence, less than a day old, that the target account's
own credential reference starts:
- a session that freshly started on it (compaction and `/clear` do not count);
- a committed, identity-verified switch onto it; or
- SAB's own hidden launch check.

The monitor chooses among the logins known to start, by the usual headroom
rules. An account with more headroom whose login is not yet confirmed does not
hold the move; its check keeps running, and it is chosen once that passes. New
sessions likewise start only on a confirmed profile or on the Mac's own login.

The check runs one login at a time, for an active Claude account whose usage
reading works but whose evidence is missing or stale. It starts Claude in a
throwaway `ccs-probe-*` terminal, from the same profile seeding a session gets,
with a clean environment, no prompt and no `CCS_BRIDGE`, so nothing reaches the
model and its hooks never reach SAB. It trusts only its own folder
(`~/.config/ccs/login-probe`), as `claude-consent.sh` does, and answers nothing
else. A screen that blocks the launch is reported to the owner once per failing
streak, with the command to open it, and checked again after 30 minutes. A
profile held by a renewal or sign-in is skipped and tried later. A check that a
daemon restart cut short leaves a terminal, which the next boot removes. Legacy
tokens are never launched and, as before, never earn automatic moves. Codex
logins earn evidence from real starts only, and keep it, since SAB cannot check
them again by itself. On upgrade, committed verified switches at the current
registry revision count as evidence.

**Waits are visible.** A session at its own account's usage limit that does not
move gets its reason logged once per change, `/sab-account` shows it, and the
owner hears once per account and reason, after a delay:

| Reason | Owner notice after |
|---|---|
| No account in the group has capacity (with the time the first one regains it) | 2 minutes |
| The target login's launch check has not passed | 5 minutes |
| Blocked by a safe-boundary rule (for example a question, a permission, or automation setup) | 15 minutes |
| Usage-limit moves halted, or an earlier handover here uncertain | at once |

A turn still running on an account below 100% is a normal wait and is not
reported. A wait that drops out for a missed reading is the same wait: an
episode ends only 30 minutes after its last sighting. Once the current
account's own usage is exhausted, `/sab-account` shows the move by measured
capacity rather than the reservation estimate.

**Owner switches at a limit.** In auto mode, when the pool has measured the
session's own account exhausted and its turn visibly stopped at the limit (the
pane's limit notice, or a pause marker), `/sab-account`, the account picker and
`sab account pool switch` take the usage-limit path. So a session sitting at
its limit can be switched without `/sab-kill` first. For a session holding a
team task, a team turn or an automation, that path goes only where an automatic
move could: a verified login known to start, never a legacy token. A session
holding nothing keeps the owner's ordinary choice. If the switch ends uncertain,
only its own channel is fenced; automatic moves elsewhere carry on. Any other
refusal names the safe-boundary rule it hit.

**Claude turns that end at a limit.** A turn can end at a usage limit before
the poller saw a spinner, with no Stop, in every pool mode. Held work on an
account the pool measured exhausted is paused (a marker, and a ⏸️ notice: at
once in the control channel, after 5 minutes in its own) for the handover or
the reset to resume. Held work that Claude itself continues at the
reset ("Continuing automatically at …") waits for that, with one notice, rather
than being reported early. Any other limit-ended turn, including one whose
continuation was cancelled, ends as it always did. A paused held turn counts as
occupied for bulk updates and ordinary switches until a new turn, its
SessionEnd, the handover or the resume ends the pause.

**The Mac's own login.** Claude records which account the Mac's own login holds
in `~/.claude.json`. SAB compares it with the account that lists `native-default`
on every reading. On a mismatch the owner hears once, in auto mode new sessions
start through a profile with capacity instead of the Mac's login, and the Mac's
login earns no Claude launch evidence. The mismatch ends when the login, or the registry, matches
again.

**Automation terminals.** A resume, an account switch or a reboot gives a
session a new tmux. The automation that owns the session follows it at every
hook and at boot, so a later stop is never refused as non-exact.

### Usage-limit handover of held work

A session whose current account is exhausted cannot run its next turn there.
Exhausted means `headroom-exhausted`, or `backend-denied` with a window at 90%
or more. For a Claude session on such an account, the monitor overrides only
the protections that exist for the held work itself:

- its team task, either a standing coordinator task or a running or reported
  delegated task;
- the turn the limit ended. Claude can leave a poller that never saw a spinner,
  but the pane shows the limit notice as its latest output. A row that only
  reports background work, and the list of agents under the input box, are not
  newer output. Claude Code 2.1.318 shows a `⚠ … limit reached` banner under the
  input box instead, which counts while the box is empty and no turn is running.

The account must be exhausted by its own measured usage. The reservation
estimate for other sessions never moves held work. It hands the session over
to a ready account in its group. Questions,
permissions, provider switches, other maintenance, private turns, a dispatch,
and a coordinator message or report that is still being delivered keep
blocking it. Those are retried on the next tick and logged, not announced.
Every other reason to switch keeps the ordinary boundary: a preferred-account
return, a drain or a manual switch waits until the task is idle or reported.

- **Task.** The task is journaled as account maintenance (`taskMaintenance.kind:
  "usage-limit"`) and stays byte-for-byte unchanged: same ID and status, and no
  failure, completion or release. Team controls are fenced until the handover
  settles, as for reported-task maintenance. Claude sends SessionEnd when SAB
  closes its tmux. For ten minutes, hooks from the process the handover stopped
  are ignored, so they cannot fail the task or revoke the turn it resumes. While
  the handover is pending, no other path fails the task; local input still
  revokes the turn.
- **Daemon restart.** In auto mode, a daemon restart keeps a turn a usage limit
  paused, with its task, turn authority and input reservation, instead of
  failing it as an unproven idle turn.
- **Chooser.** Claude's limit chooser ends with "Switch to usage credits", which
  is paid usage on the exhausted account. SAB sends it one Escape, which cancels
  it and cannot select any option, and refuses the handover if it stays open.
  The 2.1.318 banner has no chooser and gets no key.
- **Resume.** The same conversation resumes with the same model and effort. A
  1M-context launch keeps `[1m]` even when the status line reports the base id.
- **Re-delivery.** If the limit interrupted a turn, SAB re-delivers it exactly
  once. That is the input queued meanwhile, or otherwise the line "Your account
  was switched after a usage limit; resume your task where you left off." Team
  messages queued for the session follow it, once each.
- **Background shells.** Restarting ends the pane, so SAB stops the Claude
  Bash-tool shells that are still running. It checks each one's exact process,
  then stops its process group, and names their commands to the agent so it can
  restart the ones it still needs. Waiting for them could stall forever: they
  are often watchers that never end. Letting them survive would leave orphans
  that duplicate work once the agent restarts them. Shell commands reach only
  the agent's own prompt, never Slack or the log.
- **Announcements.** The control channel gets a notice that names both accounts.
  The session's own channel hears only of trouble, as for any automatic move,
  and that notice names no account. The task gains an
  `accountHandovers` entry in the coordinator's team inbox, which records when
  and why the account moved and that the task continues. The entry names no
  account: its `fromAccount` and `toAccount` are always `null`, also for entries
  an earlier version stored with emails.
- **Automation.** An owning automation is re-pointed to the replacement
  terminal, so `sab automation stop` and `release` stay exact.
- **Capacity.** The reservation estimate only balances accounts that can all
  still work. When no account passes it, measured capacity is enough to leave
  an exhausted account.
- **Uncertain outcome.** A handover that ends uncertain halts further usage-limit
  handovers until that channel is reconciled, so a systematic failure strands
  one session, not all. The halt is read from the journal, so it survives a
  daemon restart. Choosing an account for that session with `/sab-account` also
  ends it: a live session is switched once more, and one whose terminal is gone
  starts on that account at the next message. A handover rejected before
  teardown retries after 2 minutes, doubling up to 15, and is announced at the
  third rejection in a row.

- **Resume in place.** When no other account had capacity, a paused turn stays
  paused until its own account has measured capacity again. The monitor then
  resumes it there, without a restart. It closes Claude's chooser with one
  Escape and sends "Your usage limit has reset; resume your task where you left
  off."
  - **Held work only:** a team task or turn, or an automation. An owner's or
    collaborator's own session waits for their next message.
  - **Pane text alone never triggers it.** The monitor records a pause only
    while it measures that session's own account exhausted and the pane shows
    the limit as its latest output. A boot that keeps a paused turn records one
    too. Any new prompt or a handover clears it.
  - **The resume needs a newer reading** of that account showing capacity.
  - **One attempt per 30 minutes.** It is recorded before any key is sent.
  - **Re-checked before the line goes in:** queued input, maintenance, a
    question, a permission and a switch. For Codex, any live turn as well.

In auto mode, a new session starts on the account whose week resets soonest,
among the accounts with at least 20% room. Room left in a week is lost at its
reset, so the account that resets first is used first.
- **Candidates** are the accounts a launch may use, as before: ready, with a
  fresh reading and more than 10% room, and for a profile a login known to
  start (see *Launch checks*). The Mac's own login is one candidate like the
  others, and the group's preferred account plays no part.
- **Room** is headroom, as before: the smallest room over the account's
  windows. A launch counts no reservations for running sessions.
- **Its week** is the seven-day window that holds its room: of its weekly
  windows in use in the latest reading, a model's own (`seven_day_opus`, say)
  included, the one with the least room. Of two with the same room, the later
  reset counts, since the room lasts until both have reset. A tie on the reset
  goes to the account with more room, then the lower ID. An account whose
  weekly reset SAB has not seen comes after every known one. A reset already
  past needs a fresh reading, so until then its account is no candidate.
- **No account at 20%:** the session starts on the one with the most room, as a
  handover would choose.
- **No candidate:** the session starts on the Mac's own login.
- `daemon.log` names each new session's account and the reason:
  `soonest-reset`, `most-room` or `no-proven-capacity`.

An automation uses its prepared channel's route. `/sab-new`
and `/spawn` sessions, whose channel does not exist yet, choose from the
default group among accounts without a channel allowlist. Codex launches stay
on the native login: a Codex hook reports no account, so SAB could not bind a
profile launch to the login it runs on.

Codex sessions get the same handling:
- **Notice.** Codex's limit sentences ("You've hit your usage limit…", "Usage
  limit reached…", "You're out of credits…") count only in the visible tail of
  an idle input surface.
- **Pause.** A limit-ended Codex turn is paused instead of being reported as
  finished, at boot and in the live poller. A Codex coordinator keeps its turn
  instead of being released into a continuation.
  - The live poller pauses only when the pool can act: in auto mode, with the
    session's own account measured exhausted.
  - It never pauses a task that is still being dispatched.
  - It posts a notice naming the account in the control channel. The session's
    channel gets one, naming no account, if the pause lasts 5 minutes.
- **Halt.** A Codex handover that ends uncertain halts only Codex handovers.
- **Handover and resume.** Held work moves when the group has another Codex
  account with capacity, and otherwise resumes in place.
- **Not done for Codex.** Codex has no limit chooser. SAB does not inspect a
  Codex session's child processes before the restart, as it does for Claude's
  Bash-tool shells.
- **Testing.** Unit tests cover this path; no live Codex canary has run.

### Additional Codex login profiles

```bash
sab account login-codex second-profile
```

This explicit local login uses native Codex browser authentication and a private
`account-auth/codex/second-profile` configuration home under the SAB config root.
`auth.json` is neither copied nor linked from the primary account. An allowlist
of native sessions, archived sessions, instructions, settings, skills, plugins,
memory, and rules is shared by links so Codex itself resumes native history;
SAB never reads transcript records. Codex file auth storage is forced for this
profile in both App Server and direct-TUI fallback. API-token environment
overrides are cleared for profile launches. Add a `codex-profile` reference and
owner-confirmed email to the registry only after login, then prove resume in a
controlled canary. This authorizes access to the shared project/history; it is
not a sandbox separating that account's data or memory.

### Additional Claude full OAuth profiles and refresh

```bash
sab account login-claude second-profile
```

The native browser login writes only `account-auth/claude/second-profile` and its
directory-keyed Keychain entry. It does not run `setup-token`, copy a token, or
replace the machine login. Projects/native history, settings/hooks, skills,
agents, commands, plugins, rules, and the existing provider instruction file are
allowlisted shared resources. Authentication and global account metadata are
not linked. This preserves native project memory access, not a cross-provider
memory consolidation. Login refuses profiles referenced by durable sessions;
use a new profile name for re-enrollment while old sessions remain available.
The one exception is a Claude profile that needs a new sign-in, described below.

Claude records first-run completion in each profile's own `.claude.json`. A
fresh profile would otherwise open the theme picker, the security notes and,
with `--chrome`, the Claude in Chrome intro, which a detached launch can never
answer. After a successful login, and on every profile launch, SAB copies only
`hasCompletedOnboarding`, `lastOnboardingVersion`,
`hasCompletedClaudeInChromeOnboarding`, `theme` and
`claudeInChromeDefaultEnabled` from the native config, and only once the native
login has completed onboarding. The last one is the owner's answer to the
"Claude in Chrome extension detected" dialog, which would also stop a detached
launch. It fills missing keys and never overwrites one. Folder trust stays with
the launch-time consent helper.

Claude in Chrome pairs with the claude.ai account the Chrome extension is
signed in to. A session switched to another subscription keeps working, but its
browser tools report that the extension is not connected unless a browser
signed in with that account is available.

Attach it to an existing owner-confirmed logical account with an
`account-credential` edit. Old legacy aliases remain readable and running
sessions keep their current auth until an explicitly requested safe handover.
Both providers need a controlled native-history resume proof. Additional Claude
setup tokens may remain for manual use, but cannot establish quota eligibility
when their profile/usage scope is unavailable.

An expired inactive Claude profile is renewed by Claude itself. SAB starts
`claude -p --input-format stream-json` (with `--output-format stream-json
--verbose --strict-mcp-config --no-session-persistence`) in the profile, with
an open, empty input. Plain `-p` would give up on an empty input after three
seconds. Claude refreshes an expired login when it starts, through
the same path every running session uses: it rotates the refresh token and
saves the new pair under its own lock. The child's environment holds the
profile directory and no token or bridge identity, so the bridge's hooks ignore
it. No prompt is sent, so nothing reaches the model. SAB watches the stored
login for up to a minute, then closes Claude's input. A login Claude saved
while it was stopping still counts as renewed.

The Mac's own Claude login, Claude's default with no config directory, is
renewed the same way once its access token has expired and no session runs on
it: no session without an account of its own is alive, and no launch check is
using it. Claude then starts in `~/.claude` with no `CLAUDE_CONFIG_DIR`. Before
this, SAB left that login to the sessions running on it. An account whose only
credential it was therefore read `credential-unavailable` once its eight-hour
access token expired with all of its sessions moved away, and no session could
move onto it again, not even after its usage reset. Claude's own lock also
covers a Claude the owner runs outside the bridge, which SAB cannot see. This
login has no lease: the owner signs it in again outside SAB, with
`claude auth login`, so a kept lease could never be released. A refused renewal
leaves a login Claude emptied, and SAB never renews an emptied login, so it
reads `needs-login` until that sign-in. An unconfirmed renewal is tried again
at the next reading.

SAB no longer renews through `claude auth login` with
`CLAUDE_CODE_OAUTH_REFRESH_TOKEN`. That path asks for a long-lived token, and the
login it saves cannot be renewed again, so it renewed a profile exactly once. The
next renewal, eight hours later, was always refused.

Codex's isolated profile probe uses native `account/read` with
`refreshToken: true` and its file store. Neither provider starts a turn. A
private lease excludes login/refresh/launch races; live/dormant PID and tmux
checks precede refresh. Native running providers own their own refresh
lifecycle.

How a renewal ends:
- **Renewed.** The lease is released.
- **Refused.** The provider refused the refresh, and Claude emptied the stored
  login. Only the owner's sign-in can fix that, so `.sab-auth-operation` is
  kept. Next to the owner's PID and purpose it records only the reason code
  `rejected`.
- **Unconfirmed.** Claude neither renewed nor emptied the login within the
  minute, or it exited first. The lease is released and the account reads
  `credential-unavailable` (`not-renewed`). The daemon logs
  `account sign-in renewal unconfirmed`, and the next reading tries again. If
  the provider had spent the token without Claude saving it, the next attempt is
  refused, and so reported.
- **Never started.** The profile came into use, the credential store did not
  answer, no refresh token was stored, or `claude` could not start. Nothing was
  spent, and the lease is released.
- **Codex.** A managed Codex probe that fails keeps its lease as `failed`. The
  only exceptions are a `codex` process that could not be started at all, or a
  refresh that had already finished. A running Codex may refresh on any
  authenticated call, and its npm launcher counts as started.
- **Abandoned.** A lease whose process is gone, for example after a daemon
  restart, counts as `abandoned`. So does an older lease without these
  records, after ten minutes. Leases from earlier versions may also carry
  `timeout`, `failed` or `not-renewed`.

Any of these makes the account read `needs-login`, and launches on the
profile refuse. So does a 401 from Claude's API, for any kind of Claude
credential. So does a Claude login that Claude itself emptied: Claude empties a
stored login once the provider refuses to renew it, whether SAB or a running
session asked. That covers logins in use, which SAB never renews, and the
Mac's own login, which has no lease. A login whose refresh token has reached its fixed expiry,
about a month after its sign-in, ends this way.
- The control channel gets one notice per episode, naming
  `sab account login-claude PROFILE` or `sab account login-codex PROFILE` when
  the credential is a profile, and `claude auth login` for the Mac's own login.
  When sessions that refuse that sign-in still use the profile, the notice
  names the new-profile route instead. That means any session for Codex, and a
  running one for Claude.
- A renewal that stays unconfirmed (`not-renewed`) twice in a row sends one
  warning per episode. It names no command, because the saved sign-in may still
  be fine and SAB keeps trying. The first unconfirmed renewal is only logged. A
  sign-in that becomes necessary later still gets its own notice: only a
  sign-in notice covers the rest of an episode.
- When the account that lists the Mac's own login (`native-default`) is read
  through a profile, nothing else would notice Claude emptying the Mac's login.
  So each pool tick also checks that login's stored record, without network
  I/O. A read that fails changes nothing. Once Claude empties the login, the
  daemon logs
  `native Claude login signed out` and the control channel gets one notice
  naming `claude auth login`. A new sign-in ends that episode, and the daemon
  logs `native Claude login signed in again`.
- Only a reading the provider accepted the credential for re-arms the notice: a
  good one, a 403, or another account's profile. A notice that could not be
  posted is tried again at the next reading, and never sent twice at once.
- A needs-login account is read again within five minutes, so a new sign-in
  shows promptly.

`sab account login-claude PROFILE` continues such a lease rather than removing
it:
- The lease stays until the new sign-in is verified. For Claude, `claude`
  exits cleanly and a fresh credential reads back. If the profile is registered
  to an account, the credential must belong to it.
- A cancelled or failed sign-in leaves the profile fenced. A sign-in to another
  account reads `needs-login` (`wrong-account`).
- It never continues a lease whose sign-in or renewal may still be running,
  except a renewal ten minutes overdue or a sign-in fifteen minutes old.
- Sessions still using the profile refuse the sign-in as above. The exception
  is a registered Claude profile that needs a new sign-in while every session
  using it is dormant, with no live process or tmux. The account needs one if
  it has a kept lease, if SAB last read it as needs-login, or if Claude emptied
  its login. Those sessions are
  waiting for exactly this sign-in. A session whose tmux cannot be checked
  counts as running.
- A sign-in that fails hands the lease back as a plain fence, so the next
  attempt can continue it.

Native refresh support is not a claim that every current credential has been
upgraded. Browser authentication for a new account is an owner action.

### Moves a team coordinator asks for

With `CCS_TEAM_ACCOUNT_MOVES=1`, a team coordinator may ask for an owner switch
of one session of the team it coordinates, or of its own, with
`sab team move-account` (see
[session teams](session-teams.md#moving-sessions-between-accounts)). The daemon
runs it as the owner's switch at that session's next safe boundary, with the
same eligibility, identity checks and notices, and posts each request and every
outcome other than a completed move, which the switch announces itself, in the
control channel. The setting is off by default, and without it the command is
refused.

### Explicit maintenance of a reported task

```bash
sab account pool switch --channel C0123456789 --session NATIVE_ID \
  --account owner-claude --request-id maintain-worker-1 \
  --preserve-task TASK_ID --json
```

This narrow local-owner exception applies only to a Claude worker already
`awaiting_release`, not running or dispatching work. It keeps the assignment,
pending gates, completion declaration, reports and work generation unchanged;
no unfinished task is marked complete. SAB requires fully delivered turn proof,
no pending reply deliveries or task messages/input, two stable native idle observations and a
single-pane process tree containing only the provider ancestor chain and exact
SAB channel server. Any unknown child job is refused, not terminated.

The complete task checkpoint is journaled before restart. Team replies,
completion/release, messages and reconciliation are fenced during a prepared,
restarting or interrupted handover. A crash never replays instructions or
releases the task. A proved preflight rejection clears the maintenance fence
without teardown; it can be corrected and retried with a new request ID.
Query the original request and explicitly reconcile an exact
live replacement; a failed restart remains reserved for owner recovery. This
exception never creates automatic rotation proof. Normal/bulk updates and
automatic selection still exclude reserved workers. Decline any native quota
chooser without enabling credits before requesting maintenance.

A fully set-up automation needs no release before this switch: it follows its
session to the replacement terminal. An automation still setting up keeps its
session where it is. To hand a completed bootstrap's session over for good, use
`sab automation release EXTERNAL_KEY --session NATIVE_ID --channel CHANNEL_ID
--tmux EXACT_TMUX --request-id ID`. This operation preserves the original
external-key receipt, session, whitelist and one-time prompt claim; it does
not stop or archive the channel. It can verify an exact native resume after
the original tmux disappeared. An automation with pending setup, a rebound
channel, unknown process or still-live superseded tmux cannot be released.

### Group/account management

`sab account list [--json]` presents registered provider/email/group identities
after staging, or legacy aliases with unresolved identity before staging. It
never prints token fragments. Legacy `remove` refuses any staged or durable
session reference; use the drain/retire lifecycle rather than stranding it.

```bash
sab account group list --json
sab account group create research "Research" --member primary-claude \
  --revision 1 --request-id create-research --json
sab account group rename research "Research team" --revision 2 --request-id rename-research
sab account group add research second-claude --revision 3 --request-id add-second
sab account group prefer research second-claude --revision 4 --request-id prefer-second
sab account group drain-member research primary-claude --revision 5 --request-id drain-primary
sab account group delete-member research primary-claude --revision 6 --request-id remove-primary
sab account group remove research --revision 7 --request-id remove-research
```

Examples illustrate separate edits, not an automatically valid migration: a
referenced account/member or routed group cannot be removed. Inspect `group
list` for the current revision and exact session references. A drain stops new
selections without killing a turn, releasing a task, deleting credentials, or
removing history. At idle boundaries the ordinary proven automatic policy may
move eligible sessions; otherwise the owner switches exact idle/dormant
bindings. Delete-member/retire is a second explicit operation after all
references, including standby/dormant records, are corrected. A preferred
account must first be replaced as provider preference before draining it.

`sab account manage --input FILE|- --json` accepts this strict envelope:

```json
{
  "requestId": "attach-full-profile",
  "expectedRevision": 8,
  "operation": {
    "type": "account-credential",
    "account": "second-claude",
    "provider": "claude",
    "profile": "second-profile"
  }
}
```

Other operations are `account-enroll` (complete enrollment account plus `group`),
`account-drain`, `account-retire`, `account-enable` (`account` selector), and
`channel-group` (`channel` ID plus `group`). Owner-only Slack supports
`/sab-account groups`, the email/usage control panel, and `/sab-account manage
<JSON>` using the same strict CAS writer. No manifest change is required.
Edits never delete credential files or start/stop a process. A timeout is queried
by inventory/registry receipts and retried with the **same** envelope; newer
policy cannot be overwritten by an old retry. Policy revisions invalidate old
quota/resume eligibility and stale Slack controls.

### Required controlled canary (not performed by unit tests)

1. From a clean reviewed release commit, back up configuration/state privately
   and record a rollback tag. Review every channel/standby correction first.
2. Roll exactly one daemon in `shadow` mode; verify existing turns/output,
   topics, and team authority remain intact. Check quota timestamps and fixed
   unavailable reasons without making an inference call just for usage proof.
3. With owner approval, select one **idle non-team** session and enable manual
   mode. Record native ID, cwd, model/effort/flags, queued input, and account.
4. Request one exact account switch and verify native adoption and a real
   owner-requested answer; check the correct channel, identity, and unchanged
   settings. Repeat the return direction. A passing unit test is not this proof.
5. Restart the daemon around a prepared/committed handover, query the request
   outcome, and prove no duplicate process, prompt, task release, or result.
6. Only after fresh usage observations exist for the candidate accounts may
   automatic mode be canaried. Never inject synthetic quota into live state.
   Additional Claude full-scope sign-ins may be deferred, but those accounts
   then remain ineligible for automatic capacity selection.
7. Keep the prior tag/backup until every installed provider's ordinary
   create/message/resume gates pass. No Slack manifest reinstall is required.

## Remaining proof gates and sequence

1. **Controlled provider proof:** verify registered identity and no-inference
   inactive usage refresh for each credential type; demonstrate credential
   isolation and native conversation resume under a different authorized
   account. Prove that native homes preserve history, hooks, MCP consent,
   settings, skills, and memory. Never swap global auth files or copy refresh
   tokens around live concurrent processes.
2. **Registry activation:** inactive owner-confirmed identities, alias
   coalescing, groups, exact policy checks, atomic staging, and private prior
   revisions are implemented. Remaining: authenticated identity enrollment,
   shared-quota proof, explicit live binding migration and rollback integration,
   and preservation of legacy resume. Staging alone does not cross this gate.
3. **Manual pooled switching:** the exact idle-session journal and shared
   restart/input fence are implemented. Native-provider canaries remain open.
   Active delegated-task/account migration is deliberately not implemented:
   preserve those reservations/jobs instead of using generic teardown.
4. **Monitoring/shadow mode:** implemented and fixture-tested. Compare against
   real resets and concurrent sessions in the canary. Unavailable scopes and
   inactive expired credentials remain explicit, not silently completed proof.
5. **Opt-in automation:** conservative safe-boundary selection and switch-back
   are implemented behind manual-resume/usage proof gates. Production rollout
   remains unapproved. Instant active-task/quota-blocked recovery requires a
   separately proven native checkpoint protocol; uncertain work is not replayed.

The implementation is provider-adapter/durable-coordination **preparation**,
not a lifecycle rollout. Regression tests cover redaction, deduplication,
bounded malformed input, exact local binding snapshots, isolated probes, legacy
command compatibility, channel ceilings, stable identities, idempotent staging,
concurrent publication, abrupt process death, quota normalization, denied/stale
capacity, shared-principal reservations, polling backoff, isolated native probes,
exact handover journals, persistence failure, and non-mutation of unrelated
sessions. Runtime state is created only in an explicitly enabled mode.
Run the complete [contributor validation](../AGENTS.md#development-workflow).
Live account/resume canaries remain subject to the
[stability policy](stability-policy.md) and an explicit maintenance window; a
schema test must never be relabelled a successful live-provider proof.

## Initial local evidence (2026-10-17)

Later read-only authenticated probes on the same date verified the default
Claude and Codex identities and returned subscription windows without inference
or credential mutation. The two additional Claude setup-token identities
returned `scope-unavailable`; they still need owner full-login enrollment.
Claude's real unused five-hour window returned `utilization: 0, resets_at: null`;
the adapter now represents that explicitly without inventing a reset, while
missing/nonzero reset evidence still fails closed. These are point-in-time
telemetry proofs, not cross-account resume or native refresh canaries.

The automated review's concrete route-bypass, interrupted-input, identity-proof,
shadow-mode, idle-reservation, and Slack-size findings were adjudicated as
correctness issues and fixed. The controlled live canary, private enrollment/
binding corrections, new full logins, and any eventual unrestricted active-task
recovery remain separate gates. No live rollout was performed during development.

The isolated public-command probe succeeded with Claude Code **2.1.302** and
Codex CLI **0.162.1**. Claude advertised its JSON authentication-status command.
Codex's generated schema advertised both account-read methods, email identity,
quota utilization/reset fields, multiple quota buckets, an explicit usage
account ID, and the backend `ordinaryUsageAllowed` permission field. A future
scheduler must respect a fresh backend denial even when a percentage or clock
would appear to permit work.

These observations involved no live credential query or conversation. They do
**not** establish inactive Claude polling, the registered identity of an opaque
setup token, or successful cross-account resume for either provider. Those
remain the next controlled proof gates, not silently completed milestones.
