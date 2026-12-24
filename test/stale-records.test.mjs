import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { archivedTeams, dormantChannelCandidates, idleTeamWorkers, orphanSessionIds } from '../daemon/stale-records.mjs'
import * as teams from '../daemon/teams.mjs'
import { deleteLineage } from '../daemon/lineage.mjs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const alive = session => Boolean(session?.pid)

const fixture = () => ({
  control: 'CCTRL',
  sessions: {
    ctl: { id: 'ctl', channel: 'CCTRL' },
    stopped: { id: 'stopped', channel: 'C1' },
    running: { id: 'running', channel: 'C2', pid: 1 },
    claude: { id: 'claude', channel: 'C3' },
    codex: { id: 'codex', channel: null, pid: 2 },
    switching: { id: 'switching', channel: 'C4' },
    target: { id: 'target', channel: null },
    worker: { id: 'worker', channel: 'C5' },
    owned: { id: 'owned', channel: 'C6' },
    released: { id: 'released', channel: 'C7' },
    handover: { id: 'handover', channel: 'C8' },
    handedOver: { id: 'handedOver', channel: 'C9' },
    standby: { id: 'standby', channel: null },
    orphan: { id: 'orphan', channel: null },
    staleChannel: { id: 'staleChannel', channel: 'C1' },
    liveOrphan: { id: 'liveOrphan', channel: null, pid: 3 },
  },
  channels: {
    CCTRL: 'ctl', C1: 'stopped', C2: 'running', C3: 'claude', C4: 'switching', C5: 'worker',
    C6: 'owned', C7: 'released', C8: 'handover', C9: 'handedOver', C10: 'missing',
  },
  lineages: {
    C3: { legs: { claude: 'claude', codex: 'codex', pi: null }, transition: null },
    C4: { legs: { claude: 'switching', codex: null, pi: null }, transition: { source: { sid: 'switching' }, target: { sid: 'target' } } },
    C9: { legs: { claude: 'handedOver', codex: 'standby', pi: null }, transition: null },
  },
  teams: {},
  teamTasks: {
    done: { id: 'done', status: 'completed', sourceChannel: 'C1', targetChannel: 'C1', targetSessionId: 'orphan' },
    open: { id: 'open', status: 'awaiting_release', sourceChannel: 'CX', targetChannel: 'C5', targetSessionId: 'worker' },
  },
  automations: {
    owner: { status: 'active', channelId: 'C6', sessionId: 'owned' },
    gone: { status: 'released', channelId: 'C7', sessionId: 'released' },
  },
  accountPools: { switches: { C8: { phase: 'interrupted' }, C9: { phase: 'committed' } } },
})

test('only channels whose every session is stopped and unused are archive candidates', () => {
  const candidates = dormantChannelCandidates(fixture(), { alive })
  // Not CCTRL (control), C2 (running), C3 (live standby Codex leg), C4
  // (switching), C5 (active team task), C6 (owning automation) or C8
  // (uncertain account handover). A mapping to a missing record also qualifies.
  assert.deepEqual(candidates, ['C1', 'C7', 'C9', 'C10'])
})

test('a team closes only when Slack reports every one of its channels archived', () => {
  const state = {
    teams: {
      gone: { id: 'gone', members: { C1: {}, C2: {} } },
      partly: { id: 'partly', members: { C1: {}, C3: {} } },
      closed: { id: 'closed', closedAt: '2026-10-25T00:00:00.000Z', members: { C1: {} } },
      empty: { id: 'empty', members: {} },
    },
    teamTasks: {},
  }
  assert.deepEqual(archivedTeams(state, new Set(['C1', 'C2'])).map(team => team.id), ['gone'])
})

test('a team worker is idle only when no session of its channel runs and nothing depends on it', () => {
  const worker = alias => ({ role: 'worker', alias })
  const state = {
    control: 'CCTRL',
    sessions: {
      stopped: { id: 'stopped', channel: 'CW2' },
      running: { id: 'running', channel: 'CW3', pid: 1 },
      // Runs in CW4 although no channel record names it.
      stray: { id: 'stray', channel: 'CW4', pid: 2 },
      standby: { id: 'standby', channel: null, pid: 3 },
      gone: { id: 'gone', channel: 'CW7' },
      sub: { id: 'sub', channel: 'CW10' },
    },
    channels: { CW2: 'stopped', CW3: 'running', CW7: 'gone', CW8: 'missing', CW10: 'sub' },
    lineages: {
      CW8: { legs: { claude: 'missing', codex: 'standby', pi: null }, transition: null },
      CW9: { legs: { claude: null, codex: null, pi: null }, transition: { source: { sid: 'x' }, target: { sid: 'y' } } },
    },
    teams: {
      main: { id: 'main', name: 'main', coordinatorChannel: 'CCO', members: {
        CCO: { role: 'coordinator', alias: 'main' },
        CW1: worker('unmapped'), CW2: worker('stopped'), CW3: worker('running'), CW4: worker('stray'),
        CW5: worker('tasked'), CW6: worker('owned'), CW7: worker('released'), CW8: worker('standby'),
        CW9: worker('switching'), CW10: worker('sub-coordinator'), CW11: worker('handover'), CCTRL: worker('control'),
        // Only a worker can leave: removeTeamWorker removes no other member.
        CW14: { alias: 'no-role' },
      } },
      sub: { id: 'sub', name: 'sub', coordinatorChannel: 'CW10', members: { CW10: { role: 'coordinator', alias: 'sub' }, CW12: worker('nested') } },
      closed: { id: 'closed', name: 'closed', closedAt: '2026-10-25T00:00:00.000Z', coordinatorChannel: 'CC2',
        members: { CC2: { role: 'coordinator', alias: 'closed' }, CW13: worker('closed') } },
    },
    teamTasks: {
      done: { id: 'done', teamId: 'main', status: 'completed', sourceChannel: 'CCO', targetChannel: 'CW1' },
      open: { id: 'open', teamId: 'main', status: 'awaiting_release', sourceChannel: 'CCO', targetChannel: 'CW5' },
    },
    automations: { owner: { status: 'active', channelId: 'CW6' }, over: { status: 'stopped', channelId: 'CW7' } },
    accountPools: { switches: { CW11: { phase: 'interrupted' } } },
  }
  // Not CW3 or CW4 (a session runs), CW5 (active task), CW6 (owning automation),
  // CW8 (live standby leg), CW9 (switching), CW10 (coordinates an open team),
  // CW11 (uncertain account handover), CW14 (not a worker), the control channel,
  // or a closed team's.
  assert.deepEqual(idleTeamWorkers(state, { alive }).map(w => `${w.team.id}:${w.channel}:${w.alias}`),
    ['main:CW1:unmapped', 'main:CW2:stopped', 'main:CW7:released', 'sub:CW12:nested'])
})

// The daemon's own archived sweep, with Slack replaced by a set of archived channels.
const between = (from, to) => {
  const start = daemon.indexOf(from), end = daemon.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `not found: ${from}`)
  return daemon.slice(start, end)
}
function archivedSweep(state, archivedInSlack, { onAsk = () => {}, removeTeamWorker = teams.removeTeamWorker } = {}) {
  const asked = [], posts = [], events = [], logs = []
  const deps = {
    state, LOCAL_NODE_ID: 'local', nodeIdForSession: () => 'local', tmuxAlive: async () => false, pidAlive: pid => pid === 1,
    resurrectInFlight: new Set(), restarting: new Set(), dormantChannelCandidates, archivedTeams, orphanSessionIds, idleTeamWorkers,
    activeTeams: teams.activeTeams, closeTeam: teams.closeTeam, removeTeamWorker,
    activeTeamForChannel: teams.activeTeamForChannel, parentTeamForChannel: teams.parentTeamForChannel,
    deleteLineage, deleteHandoffs: (dir, channel) => events.push(`handoffs ${channel}`), CONFIG_DIR: '/nonexistent',
    web: { conversations: { info: async ({ channel }) => {
      asked.push(channel)
      onAsk(channel)
      return { channel: { is_archived: archivedInSlack.has(channel) } }
    } } },
    sleep: async () => {}, log: (...line) => logs.push(line.join(' ')),
    revokeCancelledTeamTasks: cancelled => events.push(`revoke ${cancelled.length}`),
    announceCancelledTeamTasks: async cancelled => events.push(`announce ${cancelled.length}`),
    clearTeamTurnAfterMembershipChange: channel => events.push(`clear turn ${channel}`),
    saveStateNow: () => events.push('save'),
    post: async (channel, text) => { events.push(`post ${channel}`); posts.push([channel, text]) },
  }
  const sweep = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps
    ${between('let archivedSweepRunning = false', '\nsetTimeout(() => sweepArchivedChannels()')}
    return sweepArchivedChannels`)(deps)
  return { sweep, asked, posts, events, logs }
}

test('an archived worker with no work left leaves its open team in the hourly sweep, and a busy one stays', async () => {
  const state = {
    control: 'CCTRL',
    sessions: {
      ctl: { id: 'ctl', channel: 'CCTRL', pid: 1 },
      coord: { id: 'coord', channel: 'CCO', pid: 1 },
      b: { id: 'b', channel: 'CB' },
      d: { id: 'd', channel: 'CD', pid: 1 },
    },
    channels: { CCTRL: 'ctl', CCO: 'coord', CB: 'b', CD: 'd' },
    teams: { main: { id: 'main', name: 'main', version: 1, coordinatorChannel: 'CCO', members: {
      CCO: { role: 'coordinator', alias: 'main' },
      CA: { role: 'worker', alias: 'a' }, // archived, with no channel record left
      CB: { role: 'worker', alias: 'b' }, // archived, its session stopped
      CC: { role: 'worker', alias: 'c' }, // archived, its result awaits release
      CD: { role: 'worker', alias: 'd' }, // archived, its session still runs
      CE: { role: 'worker', alias: 'e' }, // open
    } } },
    teamTasks: { result: { id: 'result', teamId: 'main', status: 'awaiting_release', sourceChannel: 'CCO', targetChannel: 'CC' } },
  }
  const f = archivedSweep(state, new Set(['CA', 'CB', 'CC', 'CD']))
  await f.sweep()
  assert.deepEqual(Object.keys(state.teams.main.members), ['CCO', 'CC', 'CD', 'CE'])
  assert.equal(state.teamTasks.result.status, 'awaiting_release', 'no task is cancelled')
  assert.equal(state.channels.CB, undefined, "the stopped worker's records go too")
  assert.equal(state.sessions.d.pid, 1)
  // Slack is asked only about channels that could go: never about a busy or running worker's.
  assert.deepEqual(f.asked, ['CB', 'CCO', 'CA', 'CE'])
  assert.deepEqual(f.events, ['revoke 0', 'clear turn CA', 'revoke 0', 'clear turn CB', 'handoffs CB', 'save', 'post CCO', 'post CCTRL'])
  assert.deepEqual(f.posts, [
    ['CCO', '🗄️ 2 workers were archived with no unfinished task, so they left `main`: <#CA> (`a`), <#CB> (`b`).'],
    ['CCTRL', '🧹 Removed SAB records of 1 archived channel(s). 2 archived worker(s) with no unfinished task left their team.'],
  ])

  // Nothing more to do: no save and no message.
  const again = archivedSweep(state, new Set(['CA', 'CB', 'CC', 'CD']))
  await again.sweep()
  assert.deepEqual(again.events, [])
  assert.deepEqual(again.asked, ['CCO', 'CE'])
})

test('a full team gets room back when an archived worker without a channel record leaves, but not one given work meanwhile', async () => {
  const members = { CCO: { role: 'coordinator', alias: 'main' } }
  for (let i = 1; i <= teams.TEAM_MAX_MEMBERS - 1; i++) members[`CW${i}`] = { role: 'worker', alias: `w${i}` }
  const sessions = { coord: { id: 'coord', channel: 'CCO', pid: 1 } }
  for (let i = 3; i < teams.TEAM_MAX_MEMBERS; i++) sessions[`s${i}`] = { id: `s${i}`, channel: `CW${i}`, pid: 1 }
  const state = {
    control: 'CCTRL', sessions, channels: Object.fromEntries(Object.values(sessions).map(session => [session.channel, session.id])),
    teams: { main: { id: 'main', name: 'main', version: 1, coordinatorChannel: 'CCO', members } }, teamTasks: {},
  }
  // While the sweep waits for Slack, the coordinator sends CW2 a task.
  const f = archivedSweep(state, new Set(['CW1', 'CW2']), { onAsk: channel => {
    if (channel === 'CW2') state.teamTasks.late = { id: 'late', teamId: 'main', status: 'queued', sourceChannel: 'CCO', targetChannel: 'CW2' }
  } })
  await f.sweep()
  assert.deepEqual(f.asked, ['CCO', 'CW1', 'CW2'])
  assert.equal(Object.keys(state.teams.main.members).length, teams.TEAM_MAX_MEMBERS - 1)
  assert.equal(state.teams.main.members.CW1, undefined)
  assert.ok(state.teams.main.members.CW2, 'a worker given work while the sweep waited stays')
  assert.equal(state.teamTasks.late.status, 'queued')
  assert.deepEqual(f.events, ['revoke 0', 'clear turn CW1', 'save', 'post CCO', 'post CCTRL'])
  assert.deepEqual(f.posts, [
    ['CCO', '🗄️ <#CW1> (`w1`) was archived with no unfinished task, so it left `main`.'],
    ['CCTRL', '🧹 1 archived worker(s) with no unfinished task left their team.'],
  ])
})

test('a worker the team cannot remove stays, and the others still leave', async () => {
  const state = {
    control: 'CCTRL', sessions: { coord: { id: 'coord', channel: 'CCO', pid: 1 } }, channels: { CCO: 'coord' },
    teams: { main: { id: 'main', name: 'main', version: 1, coordinatorChannel: 'CCO', members: {
      CCO: { role: 'coordinator', alias: 'main' }, CA: { role: 'worker', alias: 'a' }, CB: { role: 'worker', alias: 'b' },
    } } },
    teamTasks: {},
  }
  const f = archivedSweep(state, new Set(['CA', 'CB']), { removeTeamWorker: (store, teamId, channel, options) => {
    if (channel === 'CA') throw new teams.TeamError('peer_not_found', 'No unique worker matches that destination.', 404)
    return teams.removeTeamWorker(store, teamId, channel, options)
  } })
  await f.sweep()
  assert.deepEqual(Object.keys(state.teams.main.members), ['CCO', 'CA'])
  assert.deepEqual(f.logs.filter(line => line.includes('kept worker')), ['archived sweep: kept worker CA in team main peer_not_found'])
  assert.deepEqual(f.posts.map(([channel]) => channel), ['CCO', 'CCTRL'])
  assert.match(f.posts[0][1], /<#CB> \(`b`\) was archived with no unfinished task, so it left `main`\./)
})

test('an archived worker of a team that closes in the same sweep goes with the team, without a message of its own', async () => {
  const state = {
    control: 'CCTRL',
    sessions: { coord: { id: 'coord', channel: 'CCO' }, side: { id: 'side', channel: 'CS', pid: 1 } },
    channels: { CCO: 'coord', CS: 'side' },
    teams: {
      main: { id: 'main', name: 'main', version: 1, coordinatorChannel: 'CCO', members: {
        CCO: { role: 'coordinator', alias: 'main' }, CA: { role: 'worker', alias: 'a' },
      } },
      side: { id: 'side', name: 'side', version: 1, coordinatorChannel: 'CS', members: {
        CS: { role: 'coordinator', alias: 'side' }, CX: { role: 'worker', alias: 'x' },
      } },
    },
    teamTasks: {},
  }
  const f = archivedSweep(state, new Set(['CCO', 'CA', 'CX']))
  await f.sweep()
  assert.ok(state.teams.main.closedAt, 'the team whose coordinator channel is archived closes')
  assert.deepEqual(Object.keys(state.teams.side.members), ['CS'])
  assert.deepEqual(f.logs.filter(line => line.includes('kept worker')), [], 'a closed team is not a failed removal')
  assert.deepEqual(f.posts.filter(([channel]) => channel !== 'CA'), [
    ['CS', '🗄️ <#CX> (`x`) was archived with no unfinished task, so it left `side`.'],
    ['CCTRL', '🧹 Removed SAB records of 1 archived channel(s), and closed team(s) `main` whose coordinator channel or every channel is archived. ' +
      '1 archived worker(s) with no unfinished task left their team.'],
  ])
})

test('stopped records nothing can reach are orphans', () => {
  // `standby` is a lineage leg, `target` a provider switch's target, `worker`
  // and `owned` are held by an active task and automation, and `liveOrphan`
  // still runs. A record that lost its channel mapping is unreachable.
  assert.deepEqual(orphanSessionIds(fixture(), { alive }), ['orphan', 'staleChannel'])
})

test('the daemon drops archived channels only after rechecking them, and spares the busy workers of open teams', () => {
  const sweep = /async function sweepArchivedChannels\(\) \{([\s\S]*?)\n\}\n/.exec(daemon)?.[1] || ''
  assert.match(sweep, /nodeIdForSession\(session\) !== LOCAL_NODE_ID\) return true \} catch \{ return true \}/)
  assert.match(sweep, /await tmuxAlive\(session\.tmux\)\) liveTmux\.add\(session\.tmux\)/)
  assert.match(sweep, /liveTmux\.has\(session\.tmux\) \|\|\s*resurrectInFlight\.has\(session\.id\) \|\| restarting\.has\(session\.id\)/)
  assert.match(sweep, /web\.conversations\.info\(\{ channel \}\)[\s\S]*?info\.channel\?\.is_archived/)
  assert.match(sweep, /const stillDormant = new Set\(dormantChannelCandidates\(state, \{ alive \}\)\)/)
  assert.match(sweep, /archivedTeams\(state, archived\)[\s\S]*?closeTeam\(state, team\.id\)[\s\S]*?activeTeamForChannel\(state, channel\)\) continue \} catch \{ continue \}\s*deleteLineage\(state, channel\)\s*deleteHandoffs\(CONFIG_DIR, channel\)/)
  assert.match(sweep, /orphanSessionIds\(state, \{ alive \}\)\s*for \(const sid of orphans\) delete state\.sessions\[sid\]/)
  assert.match(daemon, /setTimeout\(\(\) => sweepArchivedChannels\(\)[\s\S]{0,120}2 \* 60000\)/)
  assert.match(daemon, /setInterval\(\(\) => sweepArchivedChannels\(\)[\s\S]{0,120}60 \* 60000\)/)
})

test('/sab-cleanup drops the records of a channel already archived in Slack', () => {
  assert.match(daemon, /if \(e\?\.data\?\.error !== 'already_archived'\) \{ log\('archive failed'[\s\S]{0,80}continue \}\s*\}\s*deleteLineage\(state, s\.channel\)/)
})
