import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { compileAccountRegistry } from '../daemon/account-registry.mjs'
import { normalizeQuotaObservation } from '../daemon/account-quota.mjs'
import { createAccountPoolRuntime } from '../daemon/account-pool-runtime.mjs'
import { accountPickerBlocks, authoritativeManagementBinding } from '../daemon/management-ui.mjs'
import { claudeStartupQuestion } from '../daemon/claude-terminal.mjs'
import { providerOf } from '../daemon/providers.mjs'
import { safeAccount } from '../daemon/util.mjs'

// Session channels can include guests, so nothing SAB posts there may name an
// account. The sentinels stand for every kind of account identifier: emails,
// registry keys, legacy aliases, profile names and group names.
const SOURCE = 'owner@example.test', TARGET = 'spare-owner@example.test', PROFILE = 'profile-owner@example.test'
const ACCOUNT_NAMES = /@example\.test|mainkey|sparekey|profilekey|sparealias|otheralias|sentinelprofile|sentinel[- ]group/i
const NOW = 1800000000000
// Imported lazily, so the other tests still report what they see while it is missing.
const notices = () => import('../daemon/account-notices.mjs').catch(() => ({}))

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const runtimeSource = fs.readFileSync(new URL('../daemon/account-pool-runtime.mjs', import.meta.url), 'utf8')
const AsyncFunction = (async () => {}).constructor
const between = (from, to) => {
  const start = daemon.indexOf(from), end = daemon.indexOf(to, start)
  assert.ok(start > 0 && end > start, `missing ${from}`)
  return daemon.slice(start, end)
}
const find = name => new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n\\}\\n`).exec(daemon)?.[0] || ''
const declaration = name => {
  const found = find(name)
  assert.ok(found, `missing function ${name}`)
  return found
}

function registry() {
  return compileAccountRegistry({ schemaVersion: 1, requestId: 'notice-fixture', accounts: [
    { key: 'mainkey', provider: 'claude', email: SOURCE, identityConfirmed: true, credentials: [{ kind: 'native-default' }] },
    { key: 'sparekey', provider: 'claude', email: TARGET, identityConfirmed: true, credentials: [{ kind: 'legacy-claude', alias: 'sparealias' }] },
    { key: 'profilekey', provider: 'claude', email: PROFILE, identityConfirmed: true, credentials: [{ kind: 'claude-profile', profile: 'sentinelprofile' }] },
  ], groups: [{ key: 'sentinel-group', name: 'Sentinel Group', members: ['mainkey', 'sparekey', 'profilekey'], preferred: { claude: 'mainkey' } }],
  routing: { defaultGroup: 'sentinel-group', channels: {} } }, { legacyAccounts: 'sparealias=PRIVATE-SPARE\n' })
}

function pool({ mode = 'manual', control = true, quota = {}, ...overrides } = {}) {
  const record = registry()
  const session = { id: 'native-one', channel: 'CSESSION', cwd: '/work', tmux: 'sab-one', pid: 100, model: 'opus', effort: 'max', launchFlags: '--dsp' }
  const state = { channels: { CSESSION: session.id }, sessions: { [session.id]: session } }
  const posts = []
  const runtime = createAccountPoolRuntime({ state, mode, readRegistry: () => record, persist: () => {}, now: () => NOW,
    readQuota: async account => normalizeQuotaObservation({ provider: 'claude', observedAt: NOW, identity: { email: account.email, principalId: account.id },
      quota: { five_hour: { utilization: quota[account.key] ?? 10, resets_at: new Date(NOW + 3600000).toISOString() } } }),
    blockReason: () => null, usageLimitBlockReason: async () => null, verifyIdentity: async () => 'verified',
    restart: async (current, alias) => { current.account = alias; current.pid = 200 },
    notify: async (channel, text) => { posts.push({ channel, text }) },
    // As the daemon wires it: the control channel only, and an error without one.
    notifyOwner: async text => { if (!control) throw new Error('no_control_channel'); posts.push({ channel: 'CCONTROL', text }) },
    ...overrides })
  return { runtime, state, session, posts, sent: channel => posts.filter(post => post.channel === channel).map(post => post.text) }
}

function holdTask(f) {
  f.state.teams = { team: { id: 'team', coordinatorChannel: 'CCOORD', members: { CSESSION: { role: 'worker' } } } }
  f.state.teamTasks = { 'task-held': { id: 'task-held', teamId: 'team', status: 'running', completionPolicy: 'coordinator-release',
    sourceChannel: 'CCOORD', targetSessionId: f.session.id, targetChannel: 'CSESSION', targetProvider: 'claude', workGeneration: 3,
    providerWorkGeneration: 3, pendingGates: [], replies: [], reports: [{ workGeneration: 2, deliveryStatus: 'delivered' }],
    messages: [{ id: 'message_done', workGeneration: 3, deliveryStatus: 'delivered', providerDeliveryStatus: 'delivered' }] } }
  f.session.teamActiveTaskId = 'task-held'
}

test('a handover names no account in the session channel; the control channel gets the accounts and group', async () => {
  const f = pool()
  assert.equal((await f.runtime.switchAccount(f.session, 'sparealias', { requestId: 'owner-move' })).status, 'committed')
  assert.deepEqual(f.sent('CSESSION'), ['Account handover complete.'])
  assert.deepEqual(f.sent('CCONTROL'), [`<#CSESSION>: Account handover complete: ${TARGET} (Sentinel Group).`])
})

test('an automatic usage-limit handover says nothing in the session channel; the owner hears which accounts', async () => {
  const f = pool({ mode: 'auto', quota: { mainkey: 99 }, restart: async (current, alias) => {
    current.account = alias; current.pid = 200
    return { note: 'The interrupted turn was asked to resume.' }
  } })
  // An automatic move needs evidence that the target's login starts: a verified switch onto it.
  await f.runtime.switchAccount(f.session, 'sparealias', { requestId: 'prove-outward' })
  await f.runtime.switchAccount(f.session, 'mainkey', { requestId: 'prove-return' })
  f.posts.length = 0
  holdTask(f)
  for (const key of ['mainkey', 'sparekey', 'profilekey']) await f.runtime.refresh(key)
  await f.runtime.tick()
  assert.equal(f.session.account, 'sparealias', 'the exhausted account handed the held task over')
  const task = '; team task `task-held` continues unchanged. The interrupted turn was asked to resume.'
  assert.deepEqual(f.sent('CSESSION'), [])
  assert.deepEqual(f.sent('CCONTROL'), [`<#CSESSION>: Account handover complete: ${TARGET} (Sentinel Group). ${SOURCE} had reached its usage limit${task}`])
})

test('a saved selection for a dormant session names no account in its channel', async () => {
  const f = pool()
  f.session.pid = null; f.session.tmux = null
  assert.equal((await f.runtime.switchAccount(f.session, 'sparealias', { requestId: 'dormant-pick' })).status, 'selected')
  assert.deepEqual(f.sent('CSESSION'), ['Account selection saved. It will apply on the next owner-requested resume.'])
  assert.deepEqual(f.sent('CCONTROL'), [`<#CSESSION>: Account selection saved: ${TARGET}. It will apply on the next owner-requested resume.`])
})

test('without a control channel the details are dropped, never posted to the session channel instead', async () => {
  const f = pool({ control: false })
  await f.runtime.switchAccount(f.session, 'sparealias', { requestId: 'no-control' })
  assert.deepEqual(f.posts, [{ channel: 'CSESSION', text: 'Account handover complete.' }])
})

test("an owner's switch refused at a usage limit names no account", async () => {
  const f = pool({ mode: 'auto', quota: { mainkey: 100 }, atUsageLimit: async () => true })
  holdTask(f)
  for (const key of ['mainkey', 'sparekey', 'profilekey']) await f.runtime.refresh(key)
  await assert.rejects(f.runtime.ownerSwitch(f.session, 'profilekey', { requestId: 'unconfirmed' }), error => {
    assert.equal(error.blockReason, "SAB has not yet confirmed that the chosen account's login starts")
    return true
  })
  assert.deepEqual(f.posts, [])
})

test('every session-channel account notice names no account; its owner copy carries the details', async () => {
  const builders = await notices()
  const source = { email: SOURCE }, target = { email: TARGET }, at = { channelId: 'CSESSION' }
  const cases = [
    ['handoverStartNotice', { ...at, source, target }, [TARGET]],
    ['handoverStartNotice', { ...at, source, target, usageLimit: true, taskId: 'task-held' }, [SOURCE, TARGET]],
    ['handoverCompleteNotice', { ...at, source, target, group: 'Sentinel Group' }, [TARGET, 'Sentinel Group']],
    ['handoverCompleteNotice', { ...at, source, target, group: 'Sentinel Group', usageLimit: true, taskId: 'task-held', note: 'Shell note.',
      identityVerified: false }, [SOURCE, TARGET, 'Sentinel Group']],
    ['selectionSavedNotice', { ...at, target }, [TARGET]],
    ['usageLimitPauseNotice', { ...at, provider: 'claude', email: SOURCE }, [SOURCE]],
    ['usageLimitPauseNotice', { ...at, provider: 'codex', email: SOURCE }, [SOURCE]],
    ['subscriptionSwitchNotice', { ...at, name: 'sparealias' }, ['sparealias']],
    ['subscriptionSwitchNotice', { ...at, name: null }, ["this machine's own login"]],
    ['spawnNotice', { ...at, command: 'claude --dsp', cwd: '/work', account: 'sparealias' }, ['sparealias']],
    ['spawnNotice', { ...at, command: 'claude --dsp', cwd: '/work', email: TARGET }, [TARGET]],
  ]
  for (const [name, input, details] of cases) {
    assert.equal(typeof builders[name], 'function', `missing builder ${name}`)
    const notice = builders[name](input)
    assert.doesNotMatch(notice.channel, ACCOUNT_NAMES, `${name} names an account in the session channel`)
    for (const detail of details) assert.ok(notice.owner.includes(detail), `${name}'s owner copy names ${detail}`)
    assert.ok(notice.owner.startsWith('<#CSESSION>') || notice.owner.includes(' <#CSESSION>'), `${name}'s owner copy says which session`)
  }
  const covered = new Set(cases.map(([name]) => name))
  for (const name of Object.keys(builders).filter(key => key.endsWith('Notice'))) assert.ok(covered.has(name), `${name} is checked here`)
  // The task and the resume note stay visible: neither names an account.
  assert.match(builders.handoverCompleteNotice(cases[3][1]).channel, /team task `task-held` continues unchanged\. Shell note\./)
  // The control channel keeps its own spawn notice as it was, and nothing is copied.
  assert.deepEqual(builders.spawnNotice({ channelId: 'CCONTROL', command: 'claude', cwd: '/w', email: TARGET, inControl: true }),
    { channel: `🚀 Spawning \`claude\` in \`/w\` on ${TARGET}…`, owner: null })
  assert.deepEqual(builders.spawnNotice({ channelId: 'CSESSION', command: 'claude', cwd: '/w' }), { channel: '🚀 Spawning `claude` in `/w`…', owner: null })
  for (const controlAvailable of [true, false]) {
    for (const lead of [null, '❌ Unknown account.']) assert.doesNotMatch(builders.accountDetailsPointer({ controlAvailable, lead }), ACCOUNT_NAMES)
  }
})

function slack(control = 'CCONTROL') {
  const sent = []
  return { sent, state: { control }, log: () => {},
    post: async (channel, text) => { sent.push({ channel, text }) },
    postSlackMessage: async (channel, payload) => { sent.push({ channel, text: payload.text, ...(payload.blocks ? { blocks: payload.blocks } : {}) }) },
    postOwnerNotice: async text => { if (text && control) sent.push({ channel: control, text }) },
  }
}
const to = (io, channel) => io.sent.filter(item => item.channel === channel)

function poolStatus() {
  const accounts = [
    { id: 'acct-main', email: SOURCE, observation: { status: 'observed', observedAt: NOW, windows: [{ usedPercent: 40, resetsAt: NOW + 3600000 }] },
      lastKnownQuota: null, readiness: { ready: true, reason: 'eligible' }, launch: { ready: true } },
    { id: 'acct-spare', email: TARGET, observation: null, lastKnownQuota: null, readiness: { ready: false, reason: 'unknown' }, launch: { ready: false, reason: 'pending' } },
  ]
  return { enabled: true, enforcing: true,
    status: () => ({ mode: 'manual', registryRevision: 4, group: { name: 'Sentinel Group', drainingMembers: [], preferred: {} },
      currentAccount: accounts[0], decision: { reason: 'current-eligible', nextResetAt: null }, move: null, waiting: null, accounts }),
    inventory: () => ({ registryRevision: 4, registry: {
      accounts: [{ id: 'acct-main', provider: 'claude', email: SOURCE, lifecycle: 'active' }, { id: 'acct-spare', provider: 'claude', email: TARGET, lifecycle: 'active' }],
      groups: [{ name: 'Sentinel Group', key: 'sentinel-group', members: ['acct-main', 'acct-spare'], drainingMembers: [] }] } }),
  }
}

async function accountView(name, channel, control = 'CCONTROL', options = {}) {
  const { accountDetailsPointer } = await notices()
  const io = slack(control)
  const deps = { ...io, accountPools: poolStatus(), sessionByChannel: () => ({ id: 'native-one', channel: 'CSESSION' }), accountPickerBlocks, accountDetailsPointer }
  const helpers = ['postAccountDetails', 'accountLaunchText', 'accountWaitingText', 'postAccountPoolStatus', 'postAccountGroups'].map(find).join('\n')
  await new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${helpers}\nreturn ${name}(${JSON.stringify(channel)}, ${JSON.stringify(options)})`)(deps)
  return io
}

test('/sab-account in a session channel posts the status, the picker and its emails only to the control channel', async () => {
  const io = await accountView('postAccountPoolStatus', 'CSESSION')
  const session = to(io, 'CSESSION'), control = to(io, 'CCONTROL')
  assert.equal(session.length, 1)
  assert.doesNotMatch(JSON.stringify(session), ACCOUNT_NAMES)
  assert.match(session[0].text, /bridge control channel/)
  assert.equal(control.length, 1)
  assert.ok(control[0].text.includes(SOURCE) && control[0].text.includes(TARGET))
  assert.match(control[0].text, /<#CSESSION>/, 'the control channel learns which session it is about')
  assert.ok(control[0].blocks.some(block => block.type === 'actions'), 'the picker goes with the status')
  assert.ok(control[0].blocks.length <= 50, 'within Slack\'s block limit')
  // Refreshed from the control channel's own button: no pointer in the session channel.
  const refreshed = await accountView('postAccountPoolStatus', 'CSESSION', 'CCONTROL', { replyTo: 'CCONTROL' })
  assert.deepEqual(refreshed.sent.map(item => item.channel), ['CCONTROL'])
  assert.equal(refreshed.sent[0].text, control[0].text)
})

test('account groups go to the control channel; asked for there they are posted as before; without one nothing names an account', async () => {
  const here = await accountView('postAccountGroups', 'CCONTROL')
  assert.deepEqual(here.sent.map(item => item.channel), ['CCONTROL'])
  assert.ok(here.sent[0].text.startsWith('*Account groups* · revision 4\n• Sentinel Group (`sentinel-group`): claude: owner@example.test'))
  const session = await accountView('postAccountGroups', 'CSESSION')
  assert.deepEqual(session.sent.map(item => item.channel), ['CCONTROL', 'CSESSION'])
  assert.equal(session.sent[0].text, here.sent[0].text)
  assert.doesNotMatch(to(session, 'CSESSION')[0].text, ACCOUNT_NAMES)
  const none = await accountView('postAccountGroups', 'CSESSION', null)
  assert.deepEqual(none.sent.map(item => item.channel), ['CSESSION'])
  assert.doesNotMatch(none.sent[0].text, ACCOUNT_NAMES)
  assert.match(none.sent[0].text, /unavailable/)
  const status = await accountView('postAccountPoolStatus', 'CSESSION', null)
  assert.deepEqual(status.sent.map(item => item.channel), ['CSESSION'])
  assert.doesNotMatch(JSON.stringify(status.sent), ACCOUNT_NAMES)
})

async function accountCommand({ channel = 'CSESSION', rest = [], session = { id: 'native-one', channel: 'CSESSION', account: 'sparealias' } } = {}) {
  const { accountDetailsPointer } = await notices()
  const io = slack(), switched = []
  const deps = { ...io, name: 'account', rest, channel, expectedSessionId: null, accountPools: { enabled: false, enforcing: false },
    sessionByChannel: candidate => candidate === session?.channel ? session : null, listAccounts: () => ['sparealias', 'otheralias'],
    safeAccount, providerOf, crypto, claudeConversationGone: () => false, NO_CONVERSATION_NOTICE: 'no conversation',
    postAccountGroups: async () => assert.fail('pools are off'), postAccountPoolStatus: async () => assert.fail('pools are off'),
    accountSwitchBlockedNotice: () => assert.fail('pools are off'), switchAccount: async (current, picked) => { switched.push(picked) },
    accountDetailsPointer }
  const block = between("  if (name === 'account') {", "  if (name === 'update' || name === 'restart') {")
  await new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${find('postAccountDetails')}\n${block}`)(deps)
  return { ...io, switched }
}

test('the legacy /sab-account shows a session channel no subscription name; the control channel gets them', async () => {
  const shown = await accountCommand()
  assert.equal(to(shown, 'CSESSION').length, 1)
  assert.doesNotMatch(to(shown, 'CSESSION')[0].text, ACCOUNT_NAMES)
  const [details] = to(shown, 'CCONTROL')
  assert.ok(details.text.includes('<#CSESSION>') && details.text.includes('`sparealias`') && details.text.includes('`otheralias`'))

  const unknown = await accountCommand({ rest: ['nosuch'] })
  assert.match(to(unknown, 'CSESSION')[0].text, /^❌ Unknown account\. /)
  assert.doesNotMatch(to(unknown, 'CSESSION')[0].text, /nosuch|sparealias|otheralias/)
  assert.ok(to(unknown, 'CCONTROL')[0].text.includes('`nosuch`') && to(unknown, 'CCONTROL')[0].text.includes('`otheralias`'))

  const same = await accountCommand({ rest: ['sparealias'] })
  assert.deepEqual(same.sent, [{ channel: 'CSESSION', text: 'Already using that account.' }])
  const moved = await accountCommand({ rest: ['otheralias'] })
  assert.deepEqual(moved.switched, ['otheralias'])
  assert.deepEqual(moved.sent, [])

  // In the control channel itself it answers as before.
  const control = await accountCommand({ channel: 'CCONTROL' })
  assert.deepEqual(control.sent, [{ channel: 'CCONTROL', text: '*Subscriptions available:* `sparealias` · `otheralias`\n' +
    'Run `/sab-account <name>` in a Claude session channel to bind that session to an account.' }])
})

test('a legacy subscription switch names the subscription only in the owner copy', async () => {
  const { subscriptionSwitchNotice } = await notices()
  const restarts = []
  const deps = { claudeConversationGone: () => false, post: async () => assert.fail('no direct post'), NO_CONVERSATION_NOTICE: 'none',
    restartSessionWithMutation: async (session, options) => { restarts.push(options) }, subscriptionSwitchNotice }
  const run = new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${declaration('switchAccount')}\n` +
    "await switchAccount({ id: 'native-one', channel: 'CSESSION' }, 'sparealias')\nawait switchAccount({ id: 'native-one', channel: 'CSESSION' }, null)")
  await run(deps)
  assert.equal(restarts.length, 2)
  for (const options of restarts) assert.doesNotMatch(options.notice, ACCOUNT_NAMES)
  assert.match(restarts[0].ownerNotice, /<#CSESSION>.*`sparealias`/)
  assert.match(restarts[1].ownerNotice, /<#CSESSION>.*this machine's own login/)
})

test('a restart posts its neutral notice in the session channel, then the owner copy, before anything changes', async () => {
  const source = between('async function restartSessionWithMutation(', '\nasync function switchAccount(')
  const touched = []
  const deps = { reserveSessionMaintenance: () => ({ sessionId: 's', channel: 'CWORK' }), log: () => {},
    post: async (channel, text) => { touched.push(['post', channel, text]) }, postOwnerNotice: async text => { touched.push(['owner', text]) },
    maintenanceSessionIsAuthoritative: () => true, saveStateNow: () => {}, state: {}, stopReservedSession: async () => { touched.push(['stop']) },
    resurrect: async () => {}, tmuxAlive: async () => true, scheduleUpdateGuardCleanup: () => {}, releaseSessionMaintenance: () => {},
    claudeConversationGone: () => false }
  const restart = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps; return (${source});`)(deps)
  await restart({ id: 's', tmux: 'sab-new' }, { notice: 'neutral', ownerNotice: 'details', mutate: () => { touched.push(['mutate']) } })
  assert.deepEqual(touched, [['post', 'CWORK', 'neutral'], ['owner', 'details'], ['mutate'], ['stop']])
  // The pool's handover restart builds both texts from the shared builder, and writes no account into its own notice.
  const wiring = between('  restart: async (session, alias, options) => {', '  notify: (channel, message) => post(channel, message),')
  assert.match(wiring, /handoverStartNotice\(/)
  assert.match(wiring, /ownerNotice: /)
  assert.doesNotMatch(wiring, /\.email/)
})

test('an automatic move restarts and resumes the session without a word in its channel; the owner copy stays', async () => {
  const source = between('async function restartSessionWithMutation(', '\nasync function switchAccount(')
  const restartWith = async options => {
    const touched = [], resumed = []
    const deps = { reserveSessionMaintenance: () => ({ sessionId: 's', channel: 'CWORK' }), log: () => {},
      post: async (channel, text) => { touched.push(['post', channel, text]) }, postOwnerNotice: async text => { touched.push(['owner', text]) },
      maintenanceSessionIsAuthoritative: () => true, saveStateNow: () => {}, state: {}, stopReservedSession: async () => {},
      resurrect: async (session, text, how) => { resumed.push(how) }, tmuxAlive: async () => true, scheduleUpdateGuardCleanup: () => {},
      releaseSessionMaintenance: () => {}, claudeConversationGone: () => false }
    const restart = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps; return (${source});`)(deps)
    await restart({ id: 's', tmux: 'sab-new' }, { mutate: () => {}, ...options })
    return { touched, resumed }
  }
  assert.deepEqual(await restartWith({ notice: null, ownerNotice: 'details', quiet: true }), { touched: [['owner', 'details']], resumed: [{ quiet: true }] })
  assert.deepEqual((await restartWith({ notice: 'neutral' })).resumed, [{ quiet: false }], 'every other restart announces its resume')
  const wiring = between('  restart: async (session, alias, options) => {', '  notify: (channel, message) => post(channel, message),')
  assert.match(wiring, /\n\s+notice: options\.automatic \? null : notices\.channel,\n/)
  assert.match(wiring, /\n\s+quiet: Boolean\(options\.automatic\),\n/)
})

// Runs the real resurrect() and SessionStart completion against a fake terminal.
async function resume({ quiet = false, attempts = [], pane = '' } = {}) {
  const logged = []
  const posts = [], session = { id: 'native-one', channel: 'CWORK', cwd: '/work', tmux: 'sab-old', provider: 'claude' }
  const launched = []
  const deps = { post: async (channel, text) => { posts.push(text) }, crypto, path, log: (...args) => { logged.push(args.join(' ')) }, Date,
    claudeStartupQuestion, tmuxCapture: async name => launched.includes(name) ? pane : '',
    fs: { existsSync: () => true, mkdirSync: () => {} }, resurrectInFlight: new Map(), accountPools: { enabled: false, enforcing: false },
    resumeCwd: current => current.cwd, saveState: () => {}, saveStateNow: () => {}, state: { channels: { CWORK: 'native-one' }, sessions: { 'native-one': session } },
    providerOf, resumeArgs: () => [], claudeStartupStatusPath: name => name, removeClaudeStartupStatus: () => {}, nodeIdForSession: () => 'local',
    executionNodes: { spawn: async (node, options) => { launched.push(options.tmuxName) }, tmuxAlive: async () => true }, providerLabel: () => 'Claude',
    completeClaudeResumeReadiness: async (current, tmux) => {
      if (attempts[launched.length - 1] === false) throw new Error('Claude exited')
      await api.completeAuthoritativeSessionStart(current, 'claude', 'resume')
    },
    abandonResumeTmux: () => {}, tmuxKill: async () => {}, clearTeamInputReservation: () => {}, sleep: async () => {}, execFile: async () => {},
    bootSessionInputClaims: { revoke: () => {} }, completedSessionStartTmux: new Map(), pendingSessionStartTmux: new Map(), updatingSessions: new Set(),
    pendingSpawnChannels: new Map(), ensureSessionInputFence: () => null, ensureChannel: async current => current.channel, updateTopic: async () => {},
    reportCodexModelMismatch: async () => {}, automationLifecycle: { correlateSessionStart: () => {} }, scheduleSessionInputDrain: () => {},
    recoverSessionInputFence: () => 'superseded', drainingSessionInput: new Set(), sessionInputFenceOwners: new Map() }
  const source = `${declaration('completeAuthoritativeSessionStart')}\n${between('// Terminals resumed without a word', '\nconst pendingBySid = new Map()')}\n`
  const api = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps\nconst pendingBySid = new Map()\n${source}` +
    'return { resurrect, completeAuthoritativeSessionStart, quietResumes }')(deps)
  await api.resurrect(session, undefined, { quiet })
  return { posts, api, session, deps, logged }
}

test('a quiet resume posts neither the waking nor the resumed line; any other resume posts both', async () => {
  assert.deepEqual((await resume()).posts, ['⏳ *Waking this session up on the Mac…*', '▶️ *Resumed*'])
  const quiet = await resume({ quiet: true })
  assert.deepEqual(quiet.posts, [])
  assert.equal(quiet.api.quietResumes.size, 0, 'the marker ends with the resume it belongs to')
  // The same session resumed later by someone's message is announced again.
  quiet.session.pid = null
  quiet.deps.resurrectInFlight.clear()
  await quiet.api.resurrect(quiet.session, 'hello')
  assert.deepEqual(quiet.posts, ['⏳ *Waking this session up on the Mac…*', '▶️ *Resumed*'])
})

test('a quiet resume that needs a second launch stays quiet, and one that fails says so', async () => {
  assert.deepEqual((await resume({ quiet: true, attempts: [false, true] })).posts, [])
  const failed = await resume({ quiet: true, attempts: [false, false] })
  assert.equal(failed.posts.length, 1)
  assert.match(failed.posts[0], /^⚠️ \*The provider process did not initialize\*/)
  assert.equal(failed.api.quietResumes.size, 0)
})

test('a resume that stops at a question of Claude names that question, in the channel and in the log', async () => {
  const pane = ['⏺ A private answer.', '────────────', ' Trust this folder?', '', ' /home/me/new', '', ' ❯ No, exit', '   Yes, I trust this folder', '',
    ' enter to confirm · esc to cancel'].join('\n')
  const stopped = await resume({ quiet: true, attempts: [false, false], pane })
  assert.equal(stopped.posts.length, 1)
  assert.match(stopped.posts[0], /— Claude exited; it was waiting at its question “Trust this folder\?”\. I cleaned up/)
  assert.equal(stopped.logged.filter(line => /readiness failed .*question “Trust this folder\?”$/.test(line)).length, 2, 'each attempt is logged')
  assert.ok(![...stopped.posts, ...stopped.logged].some(line => /private|home\/me/.test(line)), 'nothing else of the screen')
  const silent = await resume({ attempts: [false, false], pane: '⏺ A private answer.' })
  assert.match(silent.posts.at(-1), /— Claude exited\. I cleaned up/)
})

async function spawnFrom(channel, { flags = ['--account', 'sparealias'], launch = null, control = 'CCONTROL' } = {}) {
  const { spawnNotice } = await notices()
  const io = slack(control)
  const deps = { ...io, path, fs: { existsSync: () => true }, isPathWithin: () => true, normalizeProvider: provider => provider, safeAccount,
    listAccounts: () => ['sparealias'], accountPools: { enforcing: false }, defaultNewFlags: () => ['--dsp'], normalizeRemoteLaunchFlags: (provider, f) => f,
    crypto, pendingSpawnChannels: new Map(), newSessionLaunchAccount: () => launch, providerCommand: () => 'claude',
    executionNodes: { spawn: async () => {}, tmuxAlive: async () => true }, LOCAL_NODE_ID: 'local', sleep: async () => {}, slackCommand: () => '/sab-new',
    spawnNotice }
  await new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${declaration('spawnNew')}\nreturn spawnNew(${JSON.stringify(channel)}, '/work', deps.flags, 'claude')`)({ ...deps, flags })
  return io
}

test('/sab-new typed in a session channel names the new session\'s account only to the owner', async () => {
  const named = await spawnFrom('CSESSION')
  assert.deepEqual(to(named, 'CSESSION'), [{ channel: 'CSESSION', text: '🚀 Spawning `claude --dsp` in `/work`…' }])
  assert.match(to(named, 'CCONTROL')[0].text, /<#CSESSION>.*`sparealias`/)
  const pooled = await spawnFrom('CSESSION', { flags: ['--dsp'], launch: { account: 'sentinelprofile', accountKind: 'claude-profile', email: PROFILE } })
  assert.doesNotMatch(JSON.stringify(to(pooled, 'CSESSION')), ACCOUNT_NAMES)
  assert.ok(to(pooled, 'CCONTROL')[0].text.includes(PROFILE))
  const unknown = await spawnFrom('CSESSION', { flags: ['--account', 'nosuch'] })
  assert.deepEqual(unknown.sent, [{ channel: 'CSESSION', text: '❌ Unknown account after `--account`.' }])
  // From the control channel, as before.
  const control = await spawnFrom('CCONTROL')
  assert.deepEqual(control.sent, [{ channel: 'CCONTROL', text: '🚀 Spawning `claude --dsp` in `/work` under `sparealias`…' }])
  assert.deepEqual((await spawnFrom('CCONTROL', { flags: ['--account', 'nosuch'] })).sent, [{ channel: 'CCONTROL', text: '❌ Unknown account `nosuch`.' }])
})

async function accountControl(clickedIn, parsedAction, { bound = true } = {}) {
  const session = { id: 'native-one', channel: 'CSESSION', provider: 'claude', pid: 100, tmux: 'sab-one' }
  const state = { control: 'CCONTROL', sessions: { 'native-one': session, other: { id: 'other', channel: 'COTHER' } },
    channels: { CSESSION: bound ? 'native-one' : 'other', COTHER: 'other' } }
  const calls = []
  const deps = { state, authoritativeManagementBinding, sessionByChannel: channel => state.sessions[state.channels[channel]] || null,
    post: async (channel, text) => { calls.push(['post', channel, text]) }, providerOf, crypto, claudeConversationGone: () => false,
    NO_CONVERSATION_NOTICE: 'none', accountSwitchBlockedNotice: error => error.blockReason,
    postAccountGroups: async channel => { calls.push(['groups', channel]) }, postAccountPoolStatus: async (channel, options = {}) => { calls.push(['status', channel, options.replyTo || channel]) },
    accountPools: { enabled: true, status: channel => { calls.push(['read', channel]); return { registryRevision: 4, accounts: [{ id: 'acct-main' }] } },
      refresh: async () => {}, ownerSwitch: async (target, value) => { calls.push(['switch', target.id, value]); return { status: 'committed' } } } }
  const head = between('async function handleManagementAction(body, action, parsed) {', "  if (parsed.kind === 'new') {")
  const handle = new AsyncFunction('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${declaration('authoritativeManagementSession')}\n` +
    `${head}}\nreturn handleManagementAction(deps.body, deps.action, deps.parsed)`)
  await handle({ ...deps, body: { channel: { id: clickedIn }, user: { id: 'UOWNER' } }, action: { selected_option: { value: 'acct-spare' } },
    parsed: { kind: 'account', target: 'native-one', action: parsedAction, binding: 'r4' } })
  return calls
}

test('the account picker and buttons in the control channel act on their exact session', async () => {
  assert.deepEqual(await accountControl('CCONTROL', 'select'), [['read', 'CSESSION'], ['switch', 'native-one', 'acct-spare']])
  assert.deepEqual(await accountControl('CCONTROL', 'refresh'), [['read', 'CSESSION'], ['status', 'CSESSION', 'CCONTROL']])
  assert.deepEqual(await accountControl('CSESSION', 'refresh'), [['read', 'CSESSION'], ['status', 'CSESSION', 'CSESSION']])
  assert.deepEqual(await accountControl('CCONTROL', 'groups'), [['read', 'CSESSION'], ['groups', 'CCONTROL']])
  // Controls already posted in the session channel keep working there.
  assert.deepEqual(await accountControl('CSESSION', 'select'), [['read', 'CSESSION'], ['switch', 'native-one', 'acct-spare']])
  // Another channel, or a session no longer bound to its channel, gets nothing.
  for (const calls of [await accountControl('COTHER', 'select'), await accountControl('CCONTROL', 'select', { bound: false })]) {
    assert.equal(calls.length, 1)
    assert.match(calls[0][2], /stale/)
  }
})

test('no daemon or pool post to a session channel writes an account into its text', () => {
  const posts = daemon.split('\n').filter(line => /\bpost\((?:session\.channel|channel|reservation\.channel)\b[^\n]*\$\{[^}]*(?:\.email|session\.account)\b/.test(line))
  assert.deepEqual(posts, [])
  const notifies = runtimeSource.split('\n').filter(line => /\bnotify\(/.test(line) && /\.email|group\.name|\bref\.(?:alias|profile)\b/.test(line))
  assert.deepEqual(notifies, [])
  // The pollers' usage-limit pauses use the shared builder, for the owner's copy only.
  assert.equal(daemon.split('usageLimitPauseNotice({').length - 1, 2)
})
