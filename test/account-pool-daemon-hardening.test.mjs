import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { claudeTrustQuestion, claudeUsageLimitSurface } from '../daemon/claude-terminal.mjs'
import { holdsUsageLimitWork } from '../daemon/session-update.mjs'
import { accountCredentialReference } from '../daemon/account-profiles.mjs'
import { targetStartupState } from '../daemon/providers.mjs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const AsyncFunction = (async () => {}).constructor
const BOX = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const BANNER_PANE = [BOX, '❯ ', BOX, '  ⚠ Usage limit reached · limit resets 8am', '    Continuing automatically at 8am · Esc to cancel', '', FOOTER].join('\n')
const IDLE_PANE = [BOX, '❯ ', BOX, '', FOOTER].join('\n')
const between = (from, to) => {
  const start = daemon.indexOf(from), end = daemon.indexOf(to, start)
  assert.ok(start > 0 && end > start, `missing ${from}`)
  return daemon.slice(start, end)
}
const declaration = name => {
  const found = new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n\\}\\n`).exec(daemon)?.[0]
  assert.ok(found, `missing function ${name}`)
  return found
}

const recordLimitPause = new Function(`${declaration('recordLimitPause')}\nreturn recordLimitPause`)()

async function pollerAtLimit({ pane = BANNER_PANE, held = true, exhausted = true, pending = false, dispatching = false, restartingNow = false,
  notices = new Map() } = {}) {
  const block = between('const limit = line || form || holdAnsweredForm ? null : claudeUsageLimitSurface(pane)', 'const decision = claudePollerDecision({')
  const calls = [], p = { stopped: false, sawSpinner: false }
  const { usageLimitPauseNotice } = await import('../daemon/account-notices.mjs').catch(() => ({}))
  const session = { id: 'worker-one', channel: 'CWORK', ...(held ? { teamActiveTaskId: 'task' } : {}), ...(pending ? { teamProviderTurnPending: {} } : {}) }
  const deps = { line: '', form: null, holdAnsweredForm: false, pane, claudeUsageLimitSurface, holdsUsageLimitWork, session, p, observation: {},
    state: { teamTasks: { task: { status: dispatching ? 'dispatching' : 'running' } } },
    accountPools: { measuredExhaustion: () => exhausted ? { accountId: 'acct-out', email: 'out@example.test' } : null },
    ownsAutomationRecord: () => false, teamProviderPollerObservationCurrent: () => true, limitPauseNotices: notices, recordLimitPause,
    restarting: new Set(restartingNow ? ['worker-one'] : []), clearQuestionForm: async () => calls.push('clear form'),
    stopPoller: () => calls.push('stop'), saveStateNow: () => calls.push('save'), clearStatus: async () => calls.push('clear'),
    log: message => calls.push(message), post: async (channel, text) => { calls.push(`post ${channel}: ${text}`) },
    usageLimitPauseNotice, postOwnerNotice: async text => { calls.push(`owner: ${text}`) } }
  const result = await new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${block}\nreturn 'continued'`)(deps)
  return { result, calls, p, session }
}

test('a held Claude turn that a usage limit ended at once is paused instead of read as running', async () => {
  const { result, calls, p, session } = await pollerAtLimit()
  assert.equal(result, undefined, 'the poller stops here')
  assert.equal(p.stopped, true)
  assert.deepEqual(session.usageLimitPause.accountId, 'acct-out')
  assert.deepEqual(calls.slice(0, 5), ['stop', 'save', 'clear', 'clear form', 'Claude turn paused at a usage limit'])
  // The session channel hears only of a pause that lasts, from the monitor.
  assert.ok(!calls.some(call => call.startsWith('post ')))
  assert.match(calls.at(-1), /^owner: ⏸️ <#CWORK>: Claude hit the usage limit on out@example\.test\. SAB paused this turn/)
})

test("held work at Claude's limit chooser is paused like the notice, for the handover to close the chooser", async () => {
  const CHOOSER = ['⏺ Working on it', "  ⎿  You've hit your weekly limit · resets 8am", '', '  What do you want to do?', '',
    '❯ 1. Stop and wait for limit to reset', '  2. Switch to usage credits', '', 'Enter to confirm · Esc to cancel'].join('\n')
  assert.equal(claudeUsageLimitSurface(CHOOSER), 'menu')
  const { result, session } = await pollerAtLimit({ pane: CHOOSER })
  assert.equal(result, undefined)
  assert.equal(session.usageLimitPause.accountId, 'acct-out')
})

test('the owner hears of a pause once per half hour, however often the limit ends a turn', async () => {
  const notices = new Map()
  const first = await pollerAtLimit({ notices }), second = await pollerAtLimit({ notices })
  assert.ok(first.calls.some(call => call.startsWith('owner: ')))
  assert.ok(!second.calls.some(call => call.startsWith('owner: ')), 'the second pause is quiet')
  assert.ok(second.session.usageLimitPause, 'but still recorded')
})

test('a pause keeps its first sighting through later ones, and starts anew on another account', () => {
  const session = {}
  recordLimitPause(session, 'acct-out')
  const first = session.usageLimitPause.since
  assert.equal(first, session.usageLimitPause.at)
  session.usageLimitPause = { at: 1000, accountId: 'acct-out', since: 400 }
  recordLimitPause(session, 'acct-out')
  assert.equal(session.usageLimitPause.since, 400)
  assert.ok(session.usageLimitPause.at > 1000, 'the latest sighting still moves')
  session.usageLimitPause = { at: 1000, accountId: 'acct-out' } // written by an earlier version
  recordLimitPause(session, 'acct-out')
  assert.equal(session.usageLimitPause.since, 1000)
  recordLimitPause(session, 'acct-other')
  assert.equal(session.usageLimitPause.since, session.usageLimitPause.at)
})

test('a limit-ended turn ends unless it is held work the pool can move, or Claude scheduled its own continuation of it', async () => {
  const free = await pollerAtLimit({ held: false })
  assert.equal(free.result, 'continued')
  assert.equal(free.p.sawSpinner, true, 'the limit counts as the turn having run, so the poller finalizes it')
  assert.equal(free.session.usageLimitPause, undefined)
  // Held work the pool cannot move yet, which Claude says it continues by itself: wait, once announced.
  const notices = new Map()
  const waiting = await pollerAtLimit({ exhausted: false, notices })
  assert.equal(waiting.result, undefined, 'the poller keeps watching')
  assert.equal(waiting.p.stopped, false)
  assert.equal(waiting.session.usageLimitPause, undefined)
  assert.match(waiting.calls.at(-1), /^post CWORK: ⏳ Claude hit its usage limit and continues this turn by itself when the limit resets/)
  assert.ok(!(await pollerAtLimit({ exhausted: false, notices })).calls.some(call => call.startsWith('post ')), 'announced once')
  // No such promise (an older notice, or a cancelled continuation): the turn ends as it always did.
  const OLD_NOTICE = ['⏺ Working on it', "  ⎿  You've hit your weekly limit · resets 8am", '', BOX, '❯ ', BOX, FOOTER].join('\n')
  const ended = await pollerAtLimit({ exhausted: false, pane: OLD_NOTICE })
  assert.equal(ended.result, 'continued')
  assert.equal(ended.p.sawSpinner, true)
  // A delivery still settling, or a dispatch, is never paused or held open here.
  for (const options of [{ pending: true }, { dispatching: true }]) {
    const unsettled = await pollerAtLimit(options)
    assert.equal(unsettled.result, 'continued', JSON.stringify(options))
    assert.equal(unsettled.session.usageLimitPause, undefined)
  }
  // A handover already underway stops the poller itself: wait, never pause on top of it.
  const handover = await pollerAtLimit({ restartingNow: true })
  assert.equal(handover.result, undefined)
  assert.equal(handover.session.usageLimitPause, undefined)
  assert.deepEqual(handover.calls, [])
  const idle = await pollerAtLimit({ pane: IDLE_PANE })
  assert.equal(idle.result, 'continued')
  assert.equal(idle.p.sawSpinner, false, 'an idle pane without the limit proves nothing')
})

test('the Claude poller checks the limit before its idle decision, and only without a spinner or open form', () => {
  const poller = between('function startPoller(session) {', 'const codexPollers = new Map()')
  assert.ok(poller.indexOf('claudeUsageLimitSurface(pane)') < poller.indexOf('claudePollerDecision({'))
  assert.match(poller, /const limit = line \|\| form \|\| holdAnsweredForm \? null : claudeUsageLimitSurface\(pane\)/)
})

function syncAutomation() {
  return new Function('deps', `const { state } = deps\n${declaration('syncAutomationTmux')}\nreturn syncAutomationTmux`)
}

test('an automation record follows its session to a new terminal, and only an exact, open one', () => {
  const session = { id: 'sid', channel: 'CAUTO', tmux: 'sab-res-new' }
  const state = { sessions: { sid: session }, automations: {
    open: { sessionId: 'sid', channelId: 'CAUTO', status: 'active', tmux: 'sab-auto-old' },
    failed: { sessionId: 'sid', channelId: 'CAUTO', status: 'failed', tmux: 'sab-auto-old' },
    stopped: { sessionId: 'sid', channelId: 'CAUTO', status: 'stopped', tmux: 'sab-auto-old' },
    released: { sessionId: 'sid', channelId: 'CAUTO', status: 'released', tmux: 'sab-auto-old' },
    otherChannel: { sessionId: 'sid', channelId: 'COTHER', status: 'active', tmux: 'sab-auto-old' },
    otherSession: { sessionId: 'other', channelId: 'CAUTO', status: 'active', tmux: 'sab-auto-old' },
  } }
  const sync = syncAutomation()({ state })
  assert.equal(sync(session), true)
  assert.equal(state.automations.open.tmux, 'sab-res-new')
  assert.equal(state.automations.failed.tmux, 'sab-res-new', 'a failed stop becomes repeatable')
  for (const key of ['stopped', 'released', 'otherChannel', 'otherSession']) assert.equal(state.automations[key].tmux, 'sab-auto-old', key)
  assert.equal(sync(session), false, 'nothing left to change')
  state.sessions.thief = { id: 'thief', tmux: 'sab-res-new' }
  state.automations.open.tmux = 'sab-auto-old'
  assert.equal(sync(session), false, 'a terminal another session claims is never adopted')
})

test('records are healed at boot and whenever a hook binds a terminal, and after a usage-limit handover', () => {
  const readopt = between('async function readoptStatus() {', 'const deferred = deferredTeamProviderFinal(s)')
  assert.match(readopt, /syncAutomationTmux\(s\)/)
  const hook = between('session.tmux = tmux || session.tmux', 'session.cwd = body.cwd || session.cwd')
  assert.ok(hook.indexOf('validTmuxClaim(pid, session.tmux)') < hook.indexOf('syncAutomationTmux(session)'), 'only a verified terminal is adopted')
  assert.match(declaration('settleUsageLimitHandover'), /syncAutomationTmux\(session\)/)
})

function probe({ panes, profileLeased = false, ref = 'profile' }) {
  const source = between('const CLAUDE_LAUNCH_BLOCKERS = [', '// The account the Mac\'s own Claude login')
  const calls = [], configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-probe-'))
  let index = 0
  const deps = { accountCredentialReference, claudeTrustQuestion, targetStartupState, fs, path, os, crypto, CONFIG_DIR: configDir,
    claudeProfileHome: (dir, profile) => { if (profileLeased) throw new Error('account_profile_busy'); return `/profiles/${profile}` },
    seedClaudeFirstRunState: () => calls.push(['seed']), claudeNativeConfigFile: () => '/native/.claude.json',
    sleep: async () => {},
    execFile: async (command, args) => {
      calls.push([command, ...args])
      if (args[0] === 'capture-pane') return { stdout: panes[Math.min(index++, panes.length - 1)] }
      return { stdout: '' }
    } }
  const run = new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${source}\nreturn probeClaudeLaunch(deps.account)`)
  const account = { provider: 'claude', email: 'x@example.test',
    credentials: ref === 'profile' ? [{ kind: 'claude-profile', profile: 'spare' }] : [{ kind: 'native-default' }] }
  return { run: () => run({ ...deps, account }), calls, cleanup: () => fs.rmSync(configDir, { recursive: true, force: true }) }
}

test("SAB's hidden launch check starts Claude exactly like a session, with no prompt and no bridge, and reports what it saw", async () => {
  const ready = probe({ panes: ['loading', IDLE_PANE] })
  try {
    assert.deepEqual(await ready.run(), { ok: true })
    const launch = ready.calls.find(call => call[1] === 'new-session')
    assert.ok(launch.includes('env') && launch.includes('-i'), 'a clean environment')
    assert.ok(!launch.some(arg => /^CCS_/.test(arg)), 'no CCS_BRIDGE: the hooks never reach SAB')
    assert.ok(launch.includes('CLAUDE_CONFIG_DIR=/profiles/spare'))
    assert.deepEqual(launch.slice(-2), ['claude', '--dangerously-skip-permissions'])
    assert.ok(launch[launch.indexOf('-s') + 1].startsWith('ccs-probe-'), 'never an sab- session name')
    assert.ok(ready.calls.some(call => call[0] === 'seed'), 'the profile gets the same first-run seeding as a session launch')
    assert.ok(ready.calls.at(-1)[1] === 'kill-session', 'the terminal is always removed')
  } finally { ready.cleanup() }
  const native = probe({ panes: [IDLE_PANE], ref: 'native' })
  try {
    await native.run()
    assert.ok(!native.calls.find(call => call[1] === 'new-session').some(arg => arg.startsWith('CLAUDE_CONFIG_DIR=')))
  } finally { native.cleanup() }
})

test('the hidden launch answers folder trust only on a visibly selected Yes, and reports blocking screens', async () => {
  const trustYes = probe({ panes: ['Is this a project you created or one you trust?\n❯ Yes, I trust this folder\n  No, exit', IDLE_PANE] })
  const trustNo = probe({ panes: ['Is this a project you created or one you trust?\n  Yes, I trust this folder\n❯ No, exit', IDLE_PANE] })
  try {
    assert.deepEqual(await trustYes.run(), { ok: true })
    assert.ok(trustYes.calls.some(call => call[1] === 'send-keys' && call.at(-1) === 'Enter'))
    await trustNo.run()
    assert.ok(trustNo.calls.some(call => call[1] === 'send-keys' && call.at(-1) === 'Down'))
    assert.ok(!trustNo.calls.some(call => call[1] === 'send-keys' && call.at(-1) === 'Enter'), 'never Enter on "No, exit"')
  } finally { trustYes.cleanup(); trustNo.cleanup() }
  for (const [reason, pane] of [['terms', "We've updated our Consumer Terms. Please review and accept."], ['login', 'Select login method:'],
    ['onboarding', 'Choose the text style that looks best'], ['chrome', 'Claude in Chrome extension detected'],
    ['permissions', 'WARNING: Claude Code running in Bypass Permissions mode\n1. No, exit\n2. Yes, I accept']]) {
    const blocked = probe({ panes: [pane] })
    try { assert.deepEqual(await blocked.run(), { ok: false, reason }) } finally { blocked.cleanup() }
  }
  const stuck = probe({ panes: ['loading'] })
  try { assert.deepEqual(await stuck.run(), { ok: false, reason: 'timeout' }) } finally { stuck.cleanup() }
})

test('the hidden launch also answers the trust question as Claude Code 2.1.353 words it', async () => {
  const ask = selected => ['────────────', ' Trust this folder?', '', ' /x/login-probe', '', ` ${selected === 'no' ? '❯' : ' '} No, exit`,
    ` ${selected === 'yes' ? '❯' : ' '} Yes, I trust this folder`, '', ' enter to confirm · esc to cancel'].join('\n')
  const asked = probe({ panes: [ask('no'), ask('yes'), IDLE_PANE] })
  try {
    assert.deepEqual(await asked.run(), { ok: true })
    assert.deepEqual(asked.calls.filter(call => call[1] === 'send-keys').map(call => call.at(-1)), ['Down', 'Enter'])
  } finally { asked.cleanup() }
})

test('a profile held by a renewal or sign-in is skipped, never launched', async () => {
  const leased = probe({ panes: [IDLE_PANE], profileLeased: true })
  try {
    assert.deepEqual(await leased.run(), { skipped: true })
    assert.ok(!leased.calls.some(call => call[0] === 'tmux'))
  } finally { leased.cleanup() }
})

test("the Mac login's account is read from Claude's own config, and only again when it changes", () => {
  const source = between('let nativeIdentityCache = null', 'const accountPools = createAccountPoolRuntime({')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-native-')), file = path.join(dir, '.claude.json')
  let reads = 0
  const counting = { ...fs, readFileSync: (...args) => { reads++; return fs.readFileSync(...args) } }
  try {
    const read = new Function('deps', `const { fs, os, claudeNativeConfigFile } = deps\n${source}\nreturn readNativeClaudeIdentity`)({
      fs: counting, os, claudeNativeConfigFile: () => file })
    assert.equal(read(), null, 'no config: unknown')
    fs.writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'mac@example.test' }, projects: {} }))
    assert.deepEqual(read(), { email: 'mac@example.test' })
    assert.deepEqual(read(), { email: 'mac@example.test' })
    assert.equal(reads, 1, 'unchanged files are not parsed again')
    fs.writeFileSync(file, '{ not json')
    assert.equal(read(), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('the daemon wires the launch check, the Mac login reader and the owner limit rule into the pool, and reports each session start', () => {
  assert.match(daemon, /nativeLoginIdentity: async \(\) => readNativeClaudeIdentity\(\),/)
  assert.match(daemon, /probeLaunch: account => probeClaudeLaunch\(account\),/)
  assert.match(daemon, /atUsageLimit: async session => Boolean\(session\.pid && pidAlive\(session\.pid\) && session\.tmux\) && \(Boolean\(session\.usageLimitPause\) \|\|\n\s*Boolean\(usageLimitSurface\(providerOf\(session\), await tmuxCapture\(session\.tmux\)\)\)\),/,
    'a dormant session is never at a limit, whatever marker it kept')
  assert.match(between("if (ev === 'SessionEnd') {", 'clearTeamInputReservation(session)'), /delete session\.usageLimitPause/)
  assert.match(declaration('finalizeTurn'), /delete session\.usageLimitPause \/\/ a turn that completed is past any pause before it/)
  assert.match(daemon, /holdsWork: session => holdsUsageLimitWork\(session, \{ automationOwned: ownsAutomationRecord\(session\) \}\),/)
  assert.match(daemon, /isProfileInactive: async \(provider, profile\) => \{\n\s*if \(provider === 'claude' && probingProfiles\.has\(profile \?\? MAC_LOGIN\)\) return false/,
    'a renewal never runs on a login a launch check is using')
  assert.match(declaration('probeClaudeLaunch'), /const probing = directory \? ref\.profile : MAC_LOGIN\n\s*probingProfiles\.add\(probing\)/,
    "a launch check of the Mac's own login holds its renewal off too")
  assert.match(daemon, /providerOf\(candidate\) !== provider \|\| \(provider === 'claude' \? !sessionOnClaudeLogin\(candidate, profile\) : candidate\.account !== profile\)/,
    "a session with no account of its own runs on the Mac's own login, so it keeps that login's renewal off")
  const boot = between('await recoverProviderSwitches()', 'startAutomationReconciler()')
  assert.ok(boot.indexOf('syncAutomationTmux(s)') > 0 && boot.indexOf('syncAutomationTmux(s)') < boot.indexOf('automationLifecycle.recover()'),
    'records are healed before interrupted stops are recovered')
  assert.match(daemon, /const started = await completeAuthoritativeSessionStart\(session, provider, body\.source\)\n(?:\s*\/\/.*\n)*\s*if \(started && !\['compact', 'clear'\]\.includes\(body\.source\)\) accountPools\.noteLaunch\(session\)\n\s*return/)
})

test('/sab-account words the wait reasons and refusals plainly', () => {
  const text = new Function(`${declaration('accountWaitingText')}\n${declaration('accountSwitchBlockedNotice')}\nreturn { accountWaitingText, accountSwitchBlockedNotice }`)()
  assert.equal(text.accountWaitingText('no-capacity'), 'no account in the group has capacity')
  assert.equal(text.accountWaitingText('launch-check:terms'), 'the target login fails its launch check (terms)')
  assert.equal(text.accountWaitingText('launch-check:pending'), 'the target login is still to be checked')
  assert.equal(text.accountWaitingText('launch-check:manual-only'), 'the target login is a legacy token, which SAB never moves sessions to by itself')
  const launch = new Function(`${declaration('accountLaunchText')}\nreturn accountLaunchText`)()
  assert.equal(launch('no-start-yet'), 'no session has started on it yet', 'not a failed check')
  assert.equal(launch('manual-only'), 'legacy token, never moved to automatically')
  assert.equal(launch('terms'), 'check failed (terms)')
  assert.equal(text.accountWaitingText('blocked:question awaiting an answer'), 'question awaiting an answer')
  assert.equal(text.accountWaitingText('halted:CSTOPPED'),
    'usage-limit moves are halted, because the move in <#CSTOPPED> ended uncertain; choose an account there with `/sab-account` to settle it')
  assert.equal(text.accountWaitingText('interrupted'), 'an earlier handover here ended uncertain; choose an account to settle it')
  assert.match(text.accountSwitchBlockedNotice({ blockReason: 'turn in progress' }), /^❌ Can't switch accounts right now: turn in progress\. Nothing was changed\./)
})

test('a screen that shows for one look and then gives way to the prompt is not a failure', async () => {
  const passing = probe({ panes: Array(7).fill('loading').concat(["We've updated our Consumer Terms.", IDLE_PANE]) })
  try { assert.deepEqual(await passing.run(), { ok: true }) } finally { passing.cleanup() }
})

test('a launch check terminal a restart cut short is removed at boot, and nothing else', async () => {
  const removed = [], logs = []
  const remove = new AsyncFunction('deps', `const { execFile, log } = deps\n${declaration('removeOrphanedLaunchProbes')}\nreturn removeOrphanedLaunchProbes()`)
  await remove({ log: (...args) => logs.push(args), execFile: async (command, args) => {
    if (args[0] === 'list-sessions') return { stdout: ['sab-res-abc', 'ccs-probe-0123456789', 'ccs-probe-look-x', 'my-shell', ''].join('\n') }
    removed.push(args.at(-1)); return { stdout: '' }
  } })
  assert.deepEqual(removed, ['ccs-probe-0123456789'])
  const cleanup = daemon.indexOf('await removeOrphanedLaunchProbes()'), readopt = daemon.indexOf('await readoptStatus() // recover live status')
  assert.ok(cleanup > 0 && readopt > cleanup, 'boot removes them, before re-adoption')
})

test('the bypass-permissions dialog is a blocker even though it shows the prompt footer\'s words and a cursor', async () => {
  const dialog = ['WARNING: Claude Code running in Bypass Permissions mode', '', '❯ 1. No, exit', '  2. Yes, I accept', '',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
  assert.equal(targetStartupState('claude', dialog), 'ready', 'the shared rule alone would call it ready')
  const blocked = probe({ panes: [dialog] })
  try { assert.deepEqual(await blocked.run(), { ok: false, reason: 'permissions' }) } finally { blocked.cleanup() }
})

test('folder trust is answered once, an unknown trust screen is reported as such, and the probe env disables updates', async () => {
  const trust = 'Is this a project you created or one you trust?\n❯ Yes, I trust this folder\n  No, exit'
  const latched = probe({ panes: [trust, trust, trust, IDLE_PANE] })
  try {
    assert.deepEqual(await latched.run(), { ok: true })
    assert.equal(latched.calls.filter(call => call[1] === 'send-keys').length, 1, 'never a second Enter onto the next screen')
    const launch = latched.calls.find(call => call[1] === 'new-session')
    assert.ok(launch.includes('DISABLE_AUTOUPDATER=1'), 'an update is never cut off by the probe ending')
  } finally { latched.cleanup() }
  const unknown = probe({ panes: ['Is this a project you created or one you trust?\n  1) maybe'] })
  try { assert.deepEqual(await unknown.run(), { ok: false, reason: 'trust' }) } finally { unknown.cleanup() }
})

test('a terminal is removed even when creating it failed', async () => {
  const calls = []
  const failing = probe({ panes: [IDLE_PANE] })
  try {
    const source = between('const CLAUDE_LAUNCH_BLOCKERS = [', "// The account the Mac's own Claude login")
    const deps = { accountCredentialReference, claudeTrustQuestion, targetStartupState, fs, path, os, crypto, CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'sab-probe-')),
      claudeProfileHome: (dir, profile) => `/profiles/${profile}`, seedClaudeFirstRunState: () => {}, claudeNativeConfigFile: () => '/n', sleep: async () => {},
      execFile: async (command, args) => { calls.push(args[0]); if (args[0] === 'new-session') throw new Error('timed out after creating it'); return { stdout: '' } } }
    const result = await new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${source}\nreturn probeClaudeLaunch(deps.account)`)(
      { ...deps, account: { provider: 'claude', email: 'x@example.test', credentials: [{ kind: 'claude-profile', profile: 'spare' }] } })
    assert.deepEqual(result, { ok: false, reason: 'failed' })
    assert.deepEqual(calls, ['new-session', 'kill-session'])
    fs.rmSync(deps.CONFIG_DIR, { recursive: true, force: true })
  } finally { failing.cleanup() }
})

test('a prompt that is not in bypass-permissions mode is not the ready a session needs', async () => {
  const plain = [BOX, '❯ ', BOX, '  ? for shortcuts · shift+tab to cycle'].join('\n')
  assert.equal(targetStartupState('claude', plain), 'ready')
  const probed = probe({ panes: [plain] })
  try { assert.deepEqual(await probed.run(), { ok: false, reason: 'timeout' }) } finally { probed.cleanup() }
})
