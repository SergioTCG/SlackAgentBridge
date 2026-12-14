import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { PERMISSION_REMINDER_AFTER_MS, duePermissionReminders, permissionReminderText } from '../daemon/permission-reminder.mjs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const ASKED = 1_797_123_068.5 // a Slack message ts, in seconds, exact in binary so the hour is too
const HOUR = 60 * 60_000
const card = (channel, more = {}) => ({ pid: 10, channel, ts: String(ASKED), tool: 'Bash', ...more })

test('a question is due for its reminder once it has been open for an hour', () => {
  assert.equal(PERMISSION_REMINDER_AFTER_MS, HOUR)
  const perms = { abcde: card('C1') }
  assert.deepEqual([...duePermissionReminders(perms, ASKED * 1000 + HOUR - 1)], [])
  assert.deepEqual([...duePermissionReminders(perms, ASKED * 1000 + HOUR)], [['C1', [{ rid: 'abcde', request: perms.abcde }]]])
})

test('a question gets one reminder, however long it stays open', () => {
  const perms = { abcde: card('C1', { remindedAt: 1 }) }
  assert.deepEqual([...duePermissionReminders(perms, ASKED * 1000 + 30 * HOUR)], [])
})

test('questions in one channel share their reminder, and other channels get their own', () => {
  const perms = { first: card('C1'), other: card('C2', { tool: 'Write' }), second: card('C1', { tool: 'Edit' }), early: card('C1', { ts: String(ASKED + 600) }) }
  const due = duePermissionReminders(perms, ASKED * 1000 + HOUR)
  assert.deepEqual([...due.keys()], ['C1', 'C2'])
  assert.deepEqual(due.get('C1').map(({ rid }) => rid), ['first', 'second'])
  assert.deepEqual(due.get('C2').map(({ rid }) => rid), ['other'])
})

test('a record without a channel or a card time is never reminded', () => {
  const perms = { nochannel: card(''), nots: card('C1', { ts: undefined }), badts: card('C1', { ts: 'x' }), zero: card('C1', { ts: '0' }) }
  assert.deepEqual([...duePermissionReminders(perms, ASKED * 1000 + HOUR)], [])
  assert.deepEqual([...duePermissionReminders(undefined, Date.now())], [])
})

test('the reminder names the tool and links to the card', () => {
  const link = 'https://example.slack.com/archives/C1/p1797123068438219'
  assert.equal(permissionReminderText([{ request: card('C1'), link }]),
    `⏰ A question for approval has been open for over an hour: Claude wants to use \`Bash\`. <${link}|Open it>`)
  assert.equal(permissionReminderText([{ request: card('C1'), link: null }]),
    '⏰ A question for approval has been open for over an hour: Claude wants to use `Bash`.')
  assert.equal(permissionReminderText([{ request: card('C1'), link }, { request: card('C1', { tool: 'Write' }), link: null }]),
    `⏰ 2 questions for approval have been open for over an hour: Claude wants to use \`Bash\` (<${link}|open>), \`Write\`.`)
  assert.match(permissionReminderText([{ request: card('C1', { provider: 'codex', tool: 'shell' }), link: null }]), /: Codex wants to use `shell`\.$/)
  assert.match(permissionReminderText([{ request: card('C1', { provider: 'pi', tool: '' }), link: null }]), /: Pi wants to use `a tool`\.$/)
  assert.match(permissionReminderText([{ request: card('C1', { tool: 'a`b|<c>&' }), link: null }]), /use `ab&lt;c&gt;&amp;`\.$/)
})

// The daemon's reminder code, run against fakes.
function bridge({ perms, permalink = async ({ channel, message_ts }) => ({ permalink: `https://example.slack.com/archives/${channel}/p${message_ts.replace('.', '')}` }), post = async () => ({}) } = {}) {
  const part = pattern => pattern.exec(daemon)?.[0] || assert.fail(`not found: ${pattern}`)
  const events = [], intervals = []
  const state = { perms }
  const source = part(/\/\/ A question open for an hour gets one reminder[\s\S]*?\nsetInterval\(\(\) => remindWaitingPermissions\(\)[\s\S]*?\.unref\?\.\(\)\n/)
  const remind = new Function('duePermissionReminders', 'permissionReminderText', 'state', 'saveState', 'log', 'web', 'post', 'setInterval',
    `${source}\nreturn remindWaitingPermissions`)(
    duePermissionReminders, permissionReminderText, state,
    saved => events.push(['save', JSON.parse(JSON.stringify(saved.perms))]),
    (...line) => events.push(['log', line.join(' ')]),
    { chat: { getPermalink: async query => { events.push(['permalink', query.channel, query.message_ts]); return permalink(query) } } },
    async (channel, text) => { events.push(['post', channel, text]); return post(channel, text) },
    (run, ms) => { intervals.push(ms); return { unref() {} } })
  return { remind, events, intervals, state, posts: () => events.filter(([kind]) => kind === 'post') }
}

test('the daemon posts one reminder per channel, recorded before it is posted', async () => {
  const perms = { abcde: card('C1'), fghij: card('C1', { tool: 'Write' }), klmno: card('C2') }
  const b = bridge({ perms })
  assert.deepEqual(b.intervals, [60_000])
  await b.remind(ASKED * 1000 + HOUR - 1)
  assert.deepEqual(b.events, [])

  const now = ASKED * 1000 + HOUR
  await b.remind(now)
  assert.deepEqual(b.posts(), [
    ['post', 'C1', `⏰ 2 questions for approval have been open for over an hour: Claude wants to use \`Bash\` (<https://example.slack.com/archives/C1/p${String(ASKED).replace('.', '')}|open>), \`Write\` (<https://example.slack.com/archives/C1/p${String(ASKED).replace('.', '')}|open>).`],
    ['post', 'C2', `⏰ A question for approval has been open for over an hour: Claude wants to use \`Bash\`. <https://example.slack.com/archives/C2/p${String(ASKED).replace('.', '')}|Open it>`],
  ])
  const firstPost = b.events.findIndex(([kind]) => kind === 'post')
  const firstSave = b.events.findIndex(([kind]) => kind === 'save')
  assert.ok(firstSave >= 0 && firstSave < firstPost, 'saved before the post')
  assert.deepEqual(b.events[firstSave][1].abcde.remindedAt, now)
  assert.deepEqual(Object.values(perms).map(request => request.remindedAt), [now, now, now])
  assert.ok(b.events.some(([kind, line]) => kind === 'log' && line === 'permission reminder C1 abcde fghij'))

  const before = b.events.length
  await b.remind(now + 5 * HOUR)
  assert.equal(b.events.length, before, 'and never again')
})

test('a reminder goes out without a link when Slack gives none', async () => {
  const b = bridge({ perms: { abcde: card('C1') }, permalink: async () => { throw new Error('ratelimited') } })
  await b.remind(ASKED * 1000 + HOUR)
  assert.deepEqual(b.posts(), [['post', 'C1', '⏰ A question for approval has been open for over an hour: Claude wants to use `Bash`.']])
})

test('a reminder that fails to post is logged and not tried again', async () => {
  const b = bridge({ perms: { abcde: card('C1') }, post: async () => { throw Object.assign(new Error('x'), { data: { error: 'is_archived' } }) } })
  await b.remind(ASKED * 1000 + HOUR)
  assert.ok(b.events.some(([kind, line]) => kind === 'log' && line === 'permission reminder failed C1 is_archived'))
  await b.remind(ASKED * 1000 + 2 * HOUR)
  assert.equal(b.posts().length, 1)
})

test('a question answered while its reminder is prepared gets none', async () => {
  const perms = { abcde: card('C1') }
  const b = bridge({ perms, permalink: async () => { delete perms.abcde; return { permalink: 'https://example.slack.com/x' } } })
  await b.remind(ASKED * 1000 + HOUR)
  assert.deepEqual(b.posts(), [])
})

test('two sweeps at once post one reminder per channel', async () => {
  const perms = { abcde: card('C1'), fghij: card('C2') }
  const b = bridge({ perms, permalink: () => new Promise(resolve => setImmediate(() => resolve({ permalink: null }))) })
  // The second sweep starts while the first waits for its first link.
  await Promise.all([b.remind(ASKED * 1000 + HOUR), b.remind(ASKED * 1000 + HOUR + 60_000)])
  assert.deepEqual(b.posts().map(([, channel]) => channel), ['C1', 'C2'])
})

test('a sweep with nothing due saves nothing', async () => {
  const b = bridge({ perms: { abcde: card('C1', { remindedAt: 1 }), fghij: card('C2', { ts: String(ASKED + 3600) }) } })
  await b.remind(ASKED * 1000 + HOUR)
  assert.deepEqual(b.events, [])
})
