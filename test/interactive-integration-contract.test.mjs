import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { automationOwnsSession, automationSetupBlockReason } from '../daemon/automation.mjs'
import { claudeUsageLimitSurface } from '../daemon/claude-terminal.mjs'
import { codexUsageLimitSurface } from '../daemon/codex-terminal.mjs'
import { providerOf, targetStartupState } from '../daemon/providers.mjs'
import { bulkUpdateBlockReason, holdsUsageLimitWork } from '../daemon/session-update.mjs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')

test('argument-free management commands render controls through existing command paths', () => {
  assert.match(daemon, /name === 'terminal'[\s\S]*const interactive = rest\.length === 0[\s\S]*postTerminalManagement/)
  assert.match(daemon, /name === 'switch'[\s\S]*!rest\.length && !ingressProvider[\s\S]*postSwitchManagement/)
  assert.match(daemon, /name === 'model' \|\| name === 'effort'[\s\S]*postModelManagement[\s\S]*postEffortManagement/)
  assert.match(daemon, /name === 'update' \|\| name === 'restart'[\s\S]*!rest\.length[\s\S]*postUpdateManagement/)
  assert.match(daemon, /name === 'new'[\s\S]*!rest\.length[\s\S]*postNewSessionManagement/)
})

test('Claude interactive model controls carry exact provider model identities', () => {
  assert.match(daemon, /return claudeModelPickerOptions\(models\)/)
  assert.doesNotMatch(daemon, /value: model\.alias \|\| model\.id/)
})

test('textual management forms remain routed for automation and muscle memory', () => {
  assert.match(daemon, /\['current', 'here'\]\.includes\(rest\[0\]\.toLowerCase\(\)\)/)
  assert.match(daemon, /if \(all\) return updateAllSessions\(channel\)/)
  assert.match(daemon, /return setCodexSetting\(session, name, val, \{ expectedSessionId \}\)/)
  assert.match(daemon, /return setPiSetting\(session, name, val, \{ expectedSessionId \}\)/)
  assert.match(daemon, /return beginProviderSwitch\(channel, channelSession, \{ replaceMissing, targetProvider, expectedSessionId \}\)/)
  assert.match(daemon, /return spawnNew\(channel, rest\[0\], rest\.slice\(1\), commandProvider\)/)
})

test('a standby Claude leg whose conversation Claude Code deleted is replaced only with new', () => {
  const begin = /async function beginProviderSwitch\([\s\S]*?\n\}\n/.exec(daemon)?.[0] || ''
  assert.match(begin, /const savedTargetGone = !!savedTarget && claudeConversationGone\(savedTarget\)/)
  assert.match(begin, /\(!savedTarget \|\| savedTargetGone\) && !replaceMissing\) \{[\s\S]*?deleted its conversation[\s\S]*?return post\(/)
  assert.match(begin, /\(!savedTarget \|\| savedTargetGone\) && replaceMissing\) \{\s*if \(savedTarget\) delete state\.sessions\[savedTargetSid\]\s*lineage\.legs\[targetProvider\] = null/)
  const gone = /function claudeConversationGone\(session\) \{[\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(gone, /providerOf\(session\) !== 'claude'\) return false/)
  assert.match(gone, /resumeCwd\(session\)/)
})

test('a Claude session with no conversation yet is refused by every restart path before teardown', () => {
  // Bulk and scheduled updates, their revalidation and account-pool handover
  // all read the shared bulk-update context.
  const context = /function bulkUpdateContext\(\) \{[\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(context, /conversationMissing: claudeConversationGone,/)
  assert.match(daemon, /function accountPoolBlockReason\([\s\S]*?const context = bulkUpdateContext\(\)/)
  const guarded = [
    ['updateAndRestart', 'stopSessionForUpdate('],
    ['switchAccount', 'restartSessionWithMutation('],
    ['setFlags', 'restartSessionWithMutation('],
  ]
  for (const [name, teardown] of guarded) {
    const body = new RegExp(`async function ${name}\\([\\s\\S]*?\\n\\}`).exec(daemon)?.[0] || ''
    const check = body.indexOf('if (claudeConversationGone(session)) return post(session.channel, NO_CONVERSATION_NOTICE)')
    assert.ok(check > 0 && check < body.indexOf(teardown), `${name} must refuse before ${teardown}`)
  }
  const restart = /async function restartSessionWithMutation\([\s\S]*?\n\}\n\nasync function switchAccount/.exec(daemon)?.[0] || ''
  const refused = restart.indexOf('if (claudeConversationGone(session)) throw new Error(')
  assert.ok(refused > 0 && refused < restart.indexOf('reserveSessionMaintenance('))
  // Both owner-initiated pool switches explain the refusal instead of failing
  // generically, and go through the owner's switch rules.
  assert.equal(daemon.split('await accountPools.switchAccount(').length, 1, 'owners switch through ownerSwitch only')
  const switches = daemon.split('await accountPools.ownerSwitch(').slice(0, -1)
  assert.equal(switches.length, 2)
  for (const before of switches) {
    assert.match(before.slice(-200), /if \(claudeConversationGone\(session\)\) return post\(channel, NO_CONVERSATION_NOTICE\)\n\s*let result\n\s*try \{ result = $/)
  }
})

test('a SAB restart never ends the held work it is resuming', () => {
  // Claude sends SessionEnd when SAB closes its tmux. A usage-limit handover
  // remembers the stopped pid before teardown, for a bounded time, and every
  // later hook from it is ignored, so it cannot fail the running task or revoke
  // the turn it resumes. Other restarts keep the old rule.
  const stop = /async function stopReservedSession\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.ok(stop.indexOf('if (resumesTurn) rememberStoppedProviderPid(oldPid)') >= 0 &&
    stop.indexOf('if (resumesTurn) rememberStoppedProviderPid(oldPid)') < stop.indexOf('tmuxKill('))
  assert.match(daemon, /resumesTurn: Boolean\(options\.usageLimit\),/)
  assert.match(daemon, /function providerStoppedForHandover\(pid\) \{[\s\S]*?Date\.now\(\) - at < STOPPED_PROVIDER_PID_TTL_MS/)
  assert.match(daemon, /if \(session && ev !== 'SessionStart' && providerStoppedForHandover\(pid\)\) \{\n\s+log\('ignored hook from a provider SAB stopped'/)
  assert.ok(daemon.indexOf('providerStoppedForHandover(pid)') < daemon.indexOf("if (ev === 'SessionEnd') {"))
  // The liveness sweep leaves a restart's own stop to the restart.
  assert.match(daemon, /if \(s\.pid && !pidAlive\(s\.pid\)\) \{\n\s+\/\/ [^\n]+\n\s+if \(restarting\.has\(s\.id\) \|\| providerStoppedForHandover\(s\.pid\)\) continue/)
  // Daemon re-adoption keeps a turn a usage limit paused, with live-turn proof
  // for its running task, instead of failing it as an unproven idle turn.
  const idle = /if \(accountPools\.mode === 'auto' && claudeUsageLimitSurface\(pane\) \|\| accountMaintenanceHoldsTask\(s\)\) \{[\s\S]*?\} else if \(idleTask\) await releaseIdleReadoptedTeamTaskIfStillIdle\(s, idleTask, 'Claude Code'\)/.exec(daemon)?.[0] || ''
  assert.match(idle, /if \(s\.teamActiveTaskId\) teamTurnProof\.add\(s\.id\)/)
  // Every path that fails a worker's task first yields to pending account
  // maintenance: the task is kept, and only the turn is revoked.
  const fail = /async function failTeamTaskForSession\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(fail, /^async function failTeamTaskForSession\([^\n]*\n\s+if \(accountMaintenanceHoldsTask\(session\)\) \{\n\s+if \(clearTeamTurn\(session\)\) saveStateNow\(state\)\n[^\n]*\n\s+return false/)
})

test('a turn a usage limit paused is resumed, never reported, failed or released', () => {
  // Codex: the live poller pauses the limit-ended turn before its idle report,
  // boot keeps it, and an idle coordinator keeps its authority.
  const poller = daemon.indexOf("log('Codex turn paused at a usage limit'")
  assert.ok(poller > 0 && poller < daemon.indexOf("'Codex returned to idle without its lifecycle completion hook. The accepted worker turn completed"))
  assert.match(daemon, /if \(accountPools\.mode === 'auto' && usageLimitSurface\('codex', pane\) \|\| accountMaintenanceHoldsTask\(s\)\) \{[\s\S]*?\} else if \(idleTask\) await releaseIdleReadoptedTeamTaskIfStillIdle\(s, idleTask, 'Codex'\)/)
  const coordinator = /async function reconcileIdleCodexCoordinator\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.ok(coordinator.indexOf('codexUsageLimitSurface(pane) && accountPools.measuredExhaustion(coordinator)') > 0 &&
    coordinator.indexOf('codexUsageLimitSurface(pane)') < coordinator.indexOf('clearTeamTurn(coordinator)'))
  // The in-place resume: held work only, rate-limited, the chooser closed with
  // the one-Escape helper, then one bridge-injected line.
  const resume = /async function resumeSessionAfterLimit\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(resume, /!session\.usageLimitPause/)
  assert.ok(resume.indexOf('accountPools.assertInputAllowed(session)') < resume.indexOf('tmuxCapture('),
    'policy and handover state are checked before the terminal is touched')
  assert.ok(resume.indexOf('session.usageLimitResumedAt = Date.now()') < resume.indexOf('dismissClaudeUsageLimitMenu('),
    'the attempt is recorded before any key')
  assert.ok(resume.lastIndexOf('busy()') < resume.indexOf('injectText(session, USAGE_LIMIT_LIFTED_PROMPT)'))
  assert.match(resume, /repeated !== pane/)
  assert.match(resume, /provider === 'codex' && \(session\.codexTurnStartedAt \|\| codexPollers\.has\(session\.id\)\)/)
  assert.doesNotMatch(resume, /send-keys', '-t', expected\.tmux, '(?:[0-9]|Enter)'/)
  assert.match(daemon, /resumeAfterLimit: session => resumeSessionAfterLimit\(session\),/)
  // Pause markers come only from measured exhaustion (or boot), and any new
  // prompt or a handover clears them.
  assert.match(daemon, /markLimitPause: \(session, accountId\) => markSessionLimitPause\(session, accountId\),/)
  const prompts = fs.readFileSync(new URL('../daemon/prompt-submit.mjs', import.meta.url), 'utf8')
  assert.match(prompts, /if \(session\.usageLimitPause\) \{\n\s+delete session\.usageLimitPause/)
  assert.match(/function settleUsageLimitHandover\([\s\S]*?\n\}/.exec(daemon)?.[0] || '', /delete session\.usageLimitPause/)
  // The Codex pause acts only where the pool can, never on a dispatch, and says so.
  const pause = daemon.slice(daemon.indexOf('const exhaustion = idleDecision.action'), daemon.indexOf("log('Codex turn paused at a usage limit'"))
  assert.match(pause, /accountPools\.measuredExhaustion\(session\)/)
  assert.match(pause, /!session\.teamProviderTurnPending && heldTask\?\.status !== 'dispatching'/)
  // New sessions start on an account with capacity.
  assert.equal((daemon.match(/const launch = account \? null : newSessionLaunchAccount\(provider\)/g) || []).length, 2)
})

// Claude Code 2.1.318 ends a limited turn with this banner under the input box,
// and with no Stop, so the turn's poller never saw a spinner.
const BOX_RULE = '─'.repeat(80)
const LIMIT_BANNER_PANE = [BOX_RULE, '❯ ', BOX_RULE, '  ⚠ Usage limit reached · limit resets 8am',
  '    Continuing automatically at 8am · Esc to cancel', '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const IDLE_PANE = [BOX_RULE, '❯ ', BOX_RULE, '', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const AsyncFunction = (async () => {}).constructor

test('daemon re-adoption keeps a delegated task whose idle Claude worker shows the limit banner', async () => {
  const start = daemon.indexOf("if (accountPools.mode === 'auto' && claudeUsageLimitSurface(pane) || accountMaintenanceHoldsTask(s)) {")
  const release = "await releaseIdleReadoptedTeamTaskIfStillIdle(s, idleTask, 'Claude Code')"
  const end = daemon.indexOf(release, start)
  assert.ok(start > 0 && end > start)
  const branch = daemon.slice(start, end + release.length)
  const readopt = async pane => {
    const calls = []
    const deps = { accountPools: { mode: 'auto' }, claudeUsageLimitSurface, accountMaintenanceHoldsTask: () => false, log: () => {},
      teamTurnProof: { add: id => calls.push(`proof ${id}`) }, markBootLimitPause: s => calls.push(`pause ${s.id}`),
      releaseIdleReadoptedTeamTaskIfStillIdle: async s => calls.push(`release ${s.id}`),
      s: { id: 'worker', teamActiveTaskId: 'task' }, idleTask: { taskId: 'task' }, pane }
    await new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${branch}`)(deps)
    return calls
  }
  assert.deepEqual(await readopt(LIMIT_BANNER_PANE), ['proof worker', 'pause worker'])
  assert.deepEqual(await readopt(IDLE_PANE), ['release worker'], 'an idle worker without the banner is still failed closed')
})

test('the limit banner lifts a stale Claude poller\'s busy hold and marks the pause', async () => {
  const sources = ['usageLimitSurface', 'usageLimitBlockReason', 'recordLimitPause', 'markSessionLimitPause']
    .map(name => new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n\\}\\n`).exec(daemon)?.[0] || '')
  assert.ok(sources.every(Boolean))
  let pane = LIMIT_BANNER_PANE
  const session = { id: 'worker', channel: 'CWORK', tmux: 'sab-worker', pid: 4242, teamActiveTaskId: 'task' }
  const deps = { automationOwnsSession, automationSetupBlockReason, bulkUpdateBlockReason, claudeUsageLimitSurface, codexUsageLimitSurface, holdsUsageLimitWork,
    providerOf, targetStartupState, pidAlive: pid => pid === 4242, tmuxCapture: async () => pane, assertTaskMaintenance: () => {},
    state: { automations: {}, teamTasks: {} }, teamMessageDeliveries: new Map(), ownsAutomationRecord: () => false, saveState: () => {},
    bulkUpdateContext: () => ({ busySessionIds: new Set(['worker']), questionSessionIds: new Set(), pendingPermissionChannels: new Set(),
      transitionChannels: new Set(), internalSessionIds: new Set(), restartingSessionIds: new Set(), wakingSessionIds: new Set(),
      pausedSessionIds: new Set(['worker']) }) }
  const { usageLimitBlockReason, markSessionLimitPause } = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n` +
    `${sources.join('\n')}\nreturn { usageLimitBlockReason, markSessionLimitPause }`)(deps)
  const maintenance = { taskId: 'task' }
  assert.equal(await usageLimitBlockReason(session, maintenance), null)
  assert.equal(await markSessionLimitPause(session, 'account'), true)
  assert.equal(session.usageLimitPause.accountId, 'account')
  delete session.usageLimitPause
  // The same hold when a background command reported after the limit's notice,
  // in a session whose status area lists its agents.
  pane = ["  ⎿  You've hit your weekly limit · resets 8am", '', '⏺ Background command "Run the long tests" failed with exit code 1', '', IDLE_PANE,
    '', '  ⏺ main', '  ◯ fork  waiting on 2 shells'].join('\n')
  assert.equal(await usageLimitBlockReason(session, maintenance), null)
  assert.equal(await markSessionLimitPause(session, 'account'), true)
  delete session.usageLimitPause
  pane = IDLE_PANE
  assert.equal(await usageLimitBlockReason(session, maintenance), 'turn in progress', 'without the banner the poller still holds it')
  assert.equal(await markSessionLimitPause(session, 'account'), false)
  assert.equal(session.usageLimitPause, undefined)
})

test("a fully set-up automation's session moves accounts like any other; one still setting up does not", () => {
  const source = /\nfunction accountPoolBlockReason\([\s\S]*?\n\}\n/.exec(daemon)?.[0] || ''
  assert.ok(source)
  const idle = () => ({ busySessionIds: new Set(), questionSessionIds: new Set(), pendingPermissionChannels: new Set(),
    transitionChannels: new Set(), internalSessionIds: new Set(), restartingSessionIds: new Set(), wakingSessionIds: new Set(),
    pausedSessionIds: new Set() })
  let context = idle
  const automations = {}
  const deps = { automationSetupBlockReason, bulkUpdateBlockReason, assertTaskMaintenance: () => {}, pendingBySid: new Map(),
    pidAlive: pid => pid === 4242, state: { automations }, bulkUpdateContext: () => context() }
  const accountPoolBlockReason = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${source}\nreturn accountPoolBlockReason`)(deps)
  const session = { id: 'worker', channel: 'CWORK', tmux: 'sab-res-worker', pid: 4242 }
  assert.equal(accountPoolBlockReason(session), null, 'no automation')
  automations.key = { status: 'active', sessionId: 'worker', channelId: 'CWORK', tmux: 'sab-res-worker', initialPrompt: '',
    prompt: { status: 'team_task' }, collaborators: [], stop: { requestedAt: null } }
  assert.equal(accountPoolBlockReason(session), null, 'a fully set-up automation no longer blocks the move')
  context = () => ({ ...idle(), busySessionIds: new Set(['worker']) })
  assert.equal(accountPoolBlockReason(session), 'turn in progress', 'the ordinary safe-boundary rules still apply')
  context = idle
  automations.key.initialPrompt = 'Start the work.'
  automations.key.prompt = { status: 'pending' }
  assert.equal(accountPoolBlockReason(session), 'automation setup in progress')
  automations.key.status = 'released'
  assert.equal(accountPoolBlockReason(session), null, 'a released automation owns nothing')
  assert.equal(accountPoolBlockReason({ ...session, pid: 1 }), 'provider is dormant')
  // The usage-limit handover asks the same question.
  const usageLimit = /async function usageLimitBlockReason\([\s\S]*?\n\}\n/.exec(daemon)?.[0] || ''
  assert.match(usageLimit, /automationSetupBlockReason\(state\.automations, session\)/)
  // A coordinator's standing team task moves only on its owner's switch or at a usage limit.
  assert.match(daemon, /automaticMoveBlockReason: session => session\.teamStandingTaskId \? 'standing team task' : null,/)
})

test("a coordinator's account move is opt-in, needs an authorized coordinator turn and runs as the owner's switch", () => {
  assert.match(daemon, /enabled: accountPools\.enforcing && process\.env\.CCS_TEAM_ACCOUNT_MOVES === '1',/)
  assert.match(daemon, /ownerSwitch: \(session, selector, options\) => accountPools\.ownerSwitch\(session, selector, options\),/)
  const move = /async moveAccount\(caller, request\) \{([\s\S]*?)\n {2}\},/.exec(daemon)?.[1] || ''
  const authority = move.indexOf('assertCoordinatorTaskControl(session, coordinatorAuthority(team))')
  assert.ok(move.includes('requireCoordinatedTeam(session, request.team)'))
  assert.ok(authority > 0 && authority < move.indexOf('teamAccountMoves.request('), 'authority is checked before anything is recorded')
  assert.match(daemon, /if \(teamAccountMoves\.enabled\) \{\n\s+setInterval\(\(\) => teamAccountMoves\.run\(\)/)
})

test("a coordinator's compaction needs an authorized coordinator turn and fences its session wherever input could reach it", () => {
  assert.match(daemon, /enabled: process\.env\.CCS_TEAM_COMPACTIONS !== '0',/)
  const compact = /async compact\(caller, request\) \{([\s\S]*?)\n {2}\},/.exec(daemon)?.[1] || ''
  const authority = compact.indexOf('assertCoordinatorTaskControl(session, coordinatorAuthority(team))')
  assert.ok(compact.includes('requireCoordinatedTeam(session, request.team)'))
  assert.ok(authority > 0 && authority < compact.indexOf('teamCompactions.request('), 'authority is checked before anything is recorded')
  // Claude's SessionStart(compact) for the same session is its completion signal.
  assert.match(daemon, /if \(body\.source === 'compact'\) claudeCompactionSignals\.get\(sid\)\?\.see\(\)/)
  // Restarts, account moves and usage-limit handovers ask bulkUpdateBlockReason;
  // task dispatch, standing messages, input recovery and provider switches ask directly.
  assert.match(daemon, /compactingSessionIds: teamCompactions\.sessionIds\(\),/)
  for (const name of ['teamTargetBusyReasons', 'standingTargetIdle', 'liveSessionInputRecoveryBlocked', 'switchBlockReason']) {
    const source = new RegExp(`\\nfunction ${name}\\([\\s\\S]*?\\n\\}\\n`).exec(daemon)?.[0] || ''
    assert.match(source, /teamCompactions\.busy\((session|target)\)/, name)
  }
  assert.match(daemon, /if \(teamCompactions\.enabled\) \{\n\s+setInterval\(\(\) => teamCompactions\.run\(\)/)
})

test('a compaction waits for an account move\'s safe boundary and for anything that could reach the input box', () => {
  const source = /\nfunction teamCompactionBlockReason\([\s\S]*?\n\}\n/.exec(daemon)?.[0] || ''
  assert.ok(source)
  const idle = () => ({ busySessionIds: new Set(), questionSessionIds: new Set(), pendingPermissionChannels: new Set(),
    transitionChannels: new Set(), internalSessionIds: new Set(), restartingSessionIds: new Set(), wakingSessionIds: new Set(),
    pausedSessionIds: new Set(), compactingSessionIds: new Set(['worker']) })
  let context = idle
  let inputAllowed = true
  const automations = {}
  const teamTasks = {}
  const deps = { automationSetupBlockReason, bulkUpdateBlockReason, pidAlive: pid => pid === 4242,
    accountPools: { assertInputAllowed: () => { if (!inputAllowed) throw new Error('account_policy') } },
    bulkUpdateContext: () => context(), state: { automations, teamTasks }, teamMessageDeliveries: new Map(),
    pendingBySid: new Map(), switchingSids: new Set() }
  const teamCompactionBlockReason = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${source}\nreturn teamCompactionBlockReason`)(deps)
  const session = { id: 'worker', channel: 'CWORK', tmux: 'sab-res-worker', pid: 4242 }
  assert.equal(teamCompactionBlockReason(session), null, 'its own compaction does not block it')
  assert.equal(teamCompactionBlockReason({ ...session, pid: 1 }), 'its session is not running')
  assert.equal(teamCompactionBlockReason({ ...session, tmux: null }), 'its session is not running')
  assert.equal(teamCompactionBlockReason({ ...session, teamActiveTaskId: 'task_one' }), 'delegated team task in progress')
  assert.equal(teamCompactionBlockReason({ ...session, teamStandingTaskId: 'task_two' }), null, 'a standing task does not block it')
  assert.equal(teamCompactionBlockReason({ ...session, teamInputReservation: { source: 'provider' } }), 'input reserved')
  assert.equal(teamCompactionBlockReason({ ...session, usageLimitPause: { at: 1 } }), 'turn paused at a usage limit')
  context = () => ({ ...idle(), busySessionIds: new Set(['worker']) })
  assert.equal(teamCompactionBlockReason(session), 'turn in progress')
  context = () => ({ ...idle(), questionSessionIds: new Set(['worker']) })
  assert.equal(teamCompactionBlockReason(session), 'question awaiting an answer')
  context = idle
  deps.pendingBySid.set('worker', ['queued'])
  assert.equal(teamCompactionBlockReason(session), 'queued input')
  deps.pendingBySid.clear()
  deps.switchingSids.add('worker')
  assert.equal(teamCompactionBlockReason(session), 'account switch in progress')
  deps.switchingSids.clear()
  teamTasks.task_two = { targetSessionId: 'worker', messages: [{ id: 'message_one' }] }
  deps.teamMessageDeliveries.set('message_one', Promise.resolve())
  assert.equal(teamCompactionBlockReason(session), 'team message delivery in progress')
  deps.teamMessageDeliveries.clear()
  inputAllowed = false
  assert.equal(teamCompactionBlockReason(session), 'account policy or an interrupted handover')
  inputAllowed = true
  automations.key = { status: 'active', sessionId: 'worker', channelId: 'CWORK', tmux: 'sab-res-worker', initialPrompt: 'Start the work.',
    prompt: { status: 'pending' }, collaborators: [], stop: { requestedAt: null } }
  assert.equal(teamCompactionBlockReason(session), 'automation setup in progress')
  automations.key.prompt = { status: 'team_task' }
  automations.key.initialPrompt = ''
  assert.equal(teamCompactionBlockReason(session), null, 'a fully set-up automation does not block it')
})

test('interactive actions are owner-only and revalidate exact authoritative bindings', () => {
  const handler = /async function handleSocketInteractive\(\{ body \}\) \{([\s\S]*?)\n\}\n\nconst socketCoordinator/.exec(daemon)?.[1] || ''
  assert.match(handler, /body\?\.user\?\.id !== USER/)
  assert.match(handler, /handleAppHomeSubmission/)
  assert.match(handler, /parseAppHomeActionId/)
  assert.match(handler, /parseManagementActionId/)
  assert.match(daemon, /authoritativeManagementBinding\(state, channel, target\)/)
  assert.match(daemon, /authoritative\.id !== target/)
  assert.match(daemon, /request\?\.expectedSessionId/)
  assert.match(daemon, /managementTargetStillAuthoritative\(channel, session, request\)/)
  assert.match(daemon, /const expectedSessionId = request\?\.expectedSessionId \|\| null/)
  assert.match(daemon, /const expectedSessionId = parsed\.target === 'bridge' \? null : parsed\.target/)
  assert.doesNotMatch(daemon, /await managementModelCatalog\(session\)[\s\S]{0,600}expectedSessionId: session\.id/)
  assert.match(daemon, /terminalControl\.act\(operation, \{[\s\S]{0,160}expectedSessionId/)
  assert.match(daemon, /beginProviderSwitch\(channel, channelSession, \{ replaceMissing, targetProvider, expectedSessionId \}\)/)
  assert.match(daemon, /updateAndRestart\(session, \{ expectedSessionId \}\)/)
})

test('team management actions reject a panel rendered for a replaced team', () => {
  assert.match(daemon, /request\?\.expectedTeamId/)
  assert.match(daemon, /activeTeamForChannel\(state, channel\)\?\.id !== expectedTeamId/)
  assert.match(daemon, /expectedTeamId: parsed\.binding/)
})

test('team management actions redraw state-dependent controls after refresh and mutations', () => {
  const action = /if \(parsed\.kind === 'team'\) \{[\s\S]*?\n  \}/.exec(daemon)?.[0] || ''
  assert.match(action, /interactiveManagement: true/)

  const handler = /async function handleTeamCommand\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(handler, /request\?\.interactiveManagement/)
  assert.match(handler, /sub === 'status'[\s\S]*postTeamManagement\(channel, session, team\)/)
  assert.match(handler, /sub === 'auto' \|\| sub === 'manual'[\s\S]*postTeamManagement\(channel, session, team\)/)
  assert.match(handler, /sub === 'drain' \|\| sub === 'resume'[\s\S]*setTeamDispatchMode/)
})

test('session update ownership is reserved before Slack and follows a native identity replacement', () => {
  const reserve = /function reserveSessionMaintenance\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(reserve, /const sessionId = expectedSessionId \|\| session\?\.id/)
  assert.match(reserve, /restarting\.add\(sessionId\)/)
  assert.match(reserve, /beginSessionInputFence\(sessionId\)/)
  assert.match(reserve, /fenceOwner/)
  assert.match(reserve, /resurrectInFlight\.has\(sessionId\)/)

  const stop = /async function stopSessionForUpdate\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(stop, /reserveSessionMaintenance\(session/)
  assert.match(stop, /releaseSessionMaintenance\(reservation, session\)/)

  const update = /async function updateAndRestart\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(update, /const updateSessionId = expectedSessionId \|\| session\.id/)
  assert.match(update, /if \(reservation\) releaseSessionMaintenance\(reservation, session\)/)
  assert.match(daemon, /rebindSessionRuntimeState\(priorSid, sid, \{[\s\S]{0,500}pendingBySession: pendingBySid/)
})

test('replacement startup drains all queued input before releasing direct delivery', () => {
  const completion = /async function completeAuthoritativeSessionStart\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(completion, /ensureSessionInputFence\(sid\)/)
  assert.match(completion, /scheduleSessionInputDrain\(session, provider, tmux\)/)
  const drain = /function scheduleSessionInputDrain\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(drain, /drainSessionInputQueue\(\(\) => session\.id/)
  assert.doesNotMatch(completion, /pendingBySid\.set\(sid, \[\]\)[\s\S]*setTimeout/)

  const start = /if \(ev === 'SessionStart'\) \{[\s\S]{0,1200}completeAuthoritativeSessionStart/.exec(daemon)?.[0] || ''
  assert.doesNotMatch(start, /updatingSessions\.delete\(sid\)/)
})

test('retained input on a live idle surface is reconciled instead of remaining in limbo', () => {
  const blocker = /function liveSessionInputRecoveryBlocked\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(blocker, /qforms\.has/)
  assert.match(blocker, /session\.teamActiveTaskId/)
  assert.match(blocker, /codexTurnStartedAt/)
  assert.match(blocker, /codexPollers\.has/)
  const recovery = /async function recoverLiveSessionInputQueue\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(recovery, /shouldRecoverLiveSessionInput/)
  assert.match(recovery, /completedSessionStartTmux/)
  assert.match(recovery, /pendingSessionStartTmux/)
  assert.match(recovery, /completedSessionStartTmux\.set\(expected\.id, expected\.tmux\)/)
  assert.match(recovery, /targetStartupState/)
  assert.match(recovery, /validProviderRootClaim/)
  assert.match(recovery, /bootSessionInputClaims\.consume\(session\)/)
  assert.ok(recovery.split('liveSessionInputRecoveryBlocked').length >= 3,
    'interactive and active-turn fences must be rechecked after awaited authority proofs')
  assert.match(recovery, /scheduleSessionInputDrain/)
  const completion = /async function completeAuthoritativeSessionStart\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(completion, /bootSessionInputClaims\.revoke\(session\)/,
    'a startup handled by this daemon must revoke boot-only reconstruction before metadata can fail')
  assert.match(daemon, /setInterval\(async \(\) => \{[\s\S]*recoverLiveSessionInputQueues/)
})

test('replacement input drain ownership follows the session object across identity changes', () => {
  assert.match(daemon, /const sessionInputDrainOwners = new WeakSet\(\)/)
  const drain = /function scheduleSessionInputDrain\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(drain, /sessionInputDrainOwners\.has\(session\)/)
  assert.ok(drain.indexOf('sessionInputDrainOwners.add(session)') < drain.indexOf('setTimeout('),
    'drain ownership must be reserved synchronously before either native surface can schedule another consumer')
  assert.match(drain, /finally \{[\s\S]*sessionInputDrainOwners\.delete\(session\)/,
    'the stable session-object reservation must be released after success, failure, or a superseded timer')
})

test('the ordered startup drain is the sole consumer of maintenance input', () => {
  const resurrection = /async function resurrect\([\s\S]*?\n\}\nconst pendingBySid/.exec(daemon)?.[0] || ''
  assert.doesNotMatch(resurrection, /queued\.shift\(\)/,
    'Codex resume argv must not consume a queued prompt before lifecycle adoption')

  const piStream = /if \(url\.pathname === '\/pi\/stream'[\s\S]*?\n  \}/.exec(daemon)?.[0] || ''
  assert.doesNotMatch(piStream, /pendingBySid\.(?:get|set)/,
    'Pi stream attachment must not bypass the ordered startup drain')
  assert.match(piStream, /scheduleSessionInputDrain\(session, 'pi'/,
    'a reconnected Pi stream must ask the sole ordered drain to resume')
  assert.match(piStream, /session && !restarting\.has\(session\.id\)[\s\S]*scheduleSessionInputDrain/,
    'the superseded Pi stream must not drain input reserved for its replacement')
  assert.match(piStream, /completedSessionStartTmux\.get\(session\.id\) === tmux[\s\S]*scheduleSessionInputDrain/,
    'Pi stream attachment must not deliver input before SessionStart metadata is complete')

  const claudeStream = /if \(url\.pathname === '\/channel\/stream'\)[\s\S]*?\n  \}/.exec(daemon)?.[0] || ''
  assert.doesNotMatch(claudeStream, /pendingBySid\.(?:get|set)/,
    'Claude stream attachment must not bypass the ordered startup drain')
})

test('session-start metadata failure releases maintenance for an explicit retry', () => {
  const completion = /async function completeAuthoritativeSessionStart\([\s\S]*?\n\}/.exec(daemon)?.[0] || ''
  assert.match(completion, /const exactStartup = session\.id === sid/)
  assert.match(completion, /recoverSessionInputFence\(sid/)
  assert.match(completion, /expectedOwner: fenceOwner/)
})

test('provider maintenance blocks overlapping session mutations but leaves observation available', () => {
  assert.match(daemon, /const MAINTENANCE_SAFE_COMMANDS = new Set\(\['status', 'usage', 'terminal'\]\)/)
  assert.match(daemon, /updatingSessions\.has\(channelSession\.id\)[\s\S]{0,500}MAINTENANCE_SAFE_COMMANDS\.has\(name\)/)
})

test('every restart-causing settings path reserves maintenance before its first Slack wait', () => {
  for (const name of ['switchAccount', 'setFlags', 'setCodexSetting']) {
    const body = new RegExp(`async function ${name}\\([\\s\\S]*?\\n\\}`).exec(daemon)?.[0] || ''
    assert.match(body, /restartSessionWithMutation\(/, `${name} must use exact-session restart fencing`)
  }
  const restart = /async function restartSessionWithMutation\([\s\S]*?\n\}\n\nasync function switchAccount/.exec(daemon)?.[0] || ''
  assert.ok(restart.indexOf('reserveSessionMaintenance(') < restart.indexOf('await post('),
    'restart maintenance must be reserved before the notice crosses an async boundary')
  assert.match(daemon, /updatingSessions\.has\(session\.id\)[\s\S]{0,500}ownerPromptPrivateContext/)
})

test('status dashboard binds the pre-await native session identity', () => {
  const status = /if \(name === 'status'\) \{[\s\S]*?\n  if \(name === 'health'\)/.exec(daemon)?.[0] || ''
  assert.match(status, /const statusSessionId = session\.id/)
  assert.match(status, /authoritativeManagementSession\(channel, statusSessionId\)/)
  assert.match(status, /postSessionDashboard\(channel, authoritative\)/)
  assert.doesNotMatch(status, /postSessionDashboard\(channel, session\)/)
})

test('App Home uses the sole Socket Mode coordinator and hides data from non-owners', () => {
  assert.match(daemon, /app_home_opened: handleAppHomeOpened/)
  assert.match(daemon, /if \(!USER \|\| userId !== USER\) return appHomeOverviewView\(\{ authorized: false \}\)/)
  assert.match(daemon, /web\.views\.publish\(\{ user_id: userId, view \}\)/)
})

test('App Home stale-load fallback uses defined fresh stats and never invents switch success', () => {
  assert.match(daemon, /function appHomeStats\(sessions = appHomeSessions\(\)\)/)
  assert.doesNotMatch(daemon, /stats: appHomeStats\(\), sessions: appHomeSessions\(\)/)
  assert.match(daemon, /Switch request processed\. The session channel contains the authoritative result\./)
  assert.doesNotMatch(daemon, /Provider-switch review started\. Continue from the session channel\./)
})

test('Claude menu settings are durable before the visible topic confirms them', () => {
  const settings = daemon.slice(
    daemon.indexOf("if (name === 'model' || name === 'effort')"),
    daemon.indexOf("if (name === 'stop')"),
  )
  assert.match(settings, /if \(name === 'model'\) session\.model = val/)
  assert.match(settings, /if \(name === 'effort'\) session\.effort = val/)
  assert.ok(settings.indexOf('saveStateNow(state)') < settings.indexOf('await updateTopic(session)'))
})

test("a session's own usage-limit pause never blocks the handover or the resume meant to end it", () => {
  const blockReason = /async function usageLimitBlockReason\([\s\S]*?\n\}\n/.exec(daemon)?.[0] || ''
  assert.ok(blockReason.indexOf('context.pausedSessionIds.delete(session.id)') > 0 &&
    blockReason.indexOf('context.pausedSessionIds.delete(session.id)') < blockReason.indexOf('return bulkUpdateBlockReason('))
  const resume = /async function resumeSessionAfterLimit\([\s\S]*?\n\}\n/.exec(daemon)?.[0] || ''
  assert.match(resume, /context\.pausedSessionIds\.delete\(session\.id\)/)
  assert.match(/function bulkUpdateContext\(\) \{[\s\S]*?\n\}/.exec(daemon)?.[0] || '',
    /pausedSessionIds: new Set\(Object\.values\(state\.sessions \|\| \{\}\)\.filter\(s => s\.usageLimitPause && s\.pid && pidAlive\(s\.pid\) &&\n\s*holdsUsageLimitWork\(s, \{ automationOwned: ownsAutomationRecord\(s\) \}\)\)/,
    'a marker counts only while the session still holds the work it paused')
})
