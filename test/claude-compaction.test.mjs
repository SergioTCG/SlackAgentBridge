import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  COMPACT_INSTRUCTIONS_MAX, claudeInputState, claudePaneBusy, compactCommand, createCompactionScanner,
  manualCompaction, waitForClaudeCompaction,
} from '../daemon/claude-compaction.mjs'

// Panes as Claude Code 2.1 draws them (tmux capture-pane, with -e where styled).
const rule = '─'.repeat(60)
const footerIdle = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const footerBusy = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'
const styledPane = inputLine => ['\u001b[39m❯\u00a0Reply with the single word OK.', '⏺ OK', rule, inputLine, rule, footerIdle].join('\n')

test('the typed command is /compact with at most one bounded line of instructions', () => {
  assert.equal(compactCommand(), '/compact')
  assert.equal(compactCommand('   '), '/compact')
  assert.equal(compactCommand('Keep the open\n review items.\t'), '/compact Keep the open review items.')
  assert.equal(compactCommand('x'.repeat(COMPACT_INSTRUCTIONS_MAX)).length, '/compact '.length + COMPACT_INSTRUCTIONS_MAX)
  assert.throws(() => compactCommand('x'.repeat(COMPACT_INSTRUCTIONS_MAX + 1)), /limited to 500 characters/)
  assert.throws(() => compactCommand('ring \u0007 the bell'), /control characters/)
  assert.throws(() => compactCommand('\u001b[200~pasted'), /control characters/, 'no escape sequence reaches the terminal')
  assert.throws(() => compactCommand('\u0085next line'), /control characters/)
  assert.throws(() => compactCommand('keep @notes.md'), /cannot contain @/, "an @ would open Claude's file picker")
})

test("Claude's input box reads as empty, with a dimmed placeholder, or as a typed draft", () => {
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0')), { state: 'empty', text: '' })
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0\u001b[38;5;240mTry "how does <filepath> work?"\u001b[39m')),
    { state: 'empty', text: '' }, 'the placeholder is drawn in a palette grey')
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0\u001b[2mPress up to edit queued messages\u001b[22m')),
    { state: 'empty', text: '' }, 'dimmed text is not typed text')
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0\u001b[38;2;120;120;120mhint\u001b[39m')),
    { state: 'empty', text: '' }, 'a true-colour placeholder')
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0Press up to edit queued messages')),
    { state: 'empty', text: '' }, 'a known placeholder counts even when drawn in the default colour')
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0draft words')), { state: 'draft', text: 'draft words' })
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0\u001b[38;5;240mTry\u001b[0m typed')),
    { state: 'draft', text: 'Try typed' }, 'text after a reset is typed')
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0\u001b[48;5;2mtyped\u001b[49m')),
    { state: 'draft', text: 'typed' }, "a background colour's palette index is not the dim attribute")
  assert.deepEqual(claudeInputState(styledPane('\u001b[39m❯\u00a0/compact Keep the')), { state: 'draft', text: '/compact Keep the' })
  assert.deepEqual(claudeInputState(['Welcome', rule, footerIdle].join('\n')), { state: 'unknown', text: '' })
  assert.deepEqual(claudeInputState(''), { state: 'unknown', text: '' })
})

test('a working spinner or the interrupt hint marks Claude busy; a finished turn does not', () => {
  const compacting = ['❯ /compact', '✳ Compacting conversation… (2s · ↓ 76 tokens)', '  ⎿  Tip: Run /doctor', rule, '❯ ', rule, footerBusy].join('\n')
  const queued = ['❯ /compact', '  ⎿  Queued · ctrl+x ctrl+s to send now', '✻ Determining… (running Stop hooks… 2/3 · 17s · ↓ 140 tokens)',
    rule, '❯ Press up to edit queued messages', rule, footerBusy].join('\n')
  const done = ['❯ /compact', '  ⎿  Compacted (ctrl+o to see full summary)', rule, '❯ ', rule, footerIdle].join('\n')
  const finished = ['⏺ DONE', '✻ Baked for 22s · done 9:10 PM', rule, '❯ ', rule, footerIdle].join('\n')
  assert.equal(claudePaneBusy(compacting), true)
  assert.equal(claudePaneBusy(queued), true)
  assert.equal(claudePaneBusy(compacting.replace(footerBusy, footerIdle)), true, 'the spinner alone is enough')
  assert.equal(claudePaneBusy(done), false)
  assert.equal(claudePaneBusy(finished), false)
  assert.equal(claudePaneBusy(['⏺ Loading… (see below)', ...Array(14).fill('text'), rule, '❯ ', rule, footerIdle].join('\n')), false,
    'only the bottom of the pane is read')
})

const boundary = (trigger, extra = {}) => JSON.stringify({ parentUuid: null, type: 'system', subtype: 'compact_boundary',
  content: 'Conversation compacted', level: 'info', sessionId: 'abc',
  compactMetadata: { trigger, preTokens: 412000, postTokens: 31000, durationMs: 95000, ...extra } })

test("a manual compaction's boundary record gives its figures; any other line gives nothing", () => {
  assert.deepEqual(manualCompaction(boundary('manual')), { preTokens: 412000, postTokens: 31000, durationMs: 95000 })
  assert.deepEqual(manualCompaction(boundary('manual', { postTokens: undefined })), { preTokens: 412000, postTokens: null, durationMs: 95000 },
    'older Claude versions record no post-compaction figure')
  assert.equal(manualCompaction(boundary('auto')), null, "Claude's own automatic compaction is not the one asked for")
  assert.equal(manualCompaction('{"type":"user","message":{"content":"compact_boundary"}}'), null)
  assert.equal(manualCompaction('{"type":"system","subtype":"compact_boundary"'), null, 'a partial line')
  assert.equal(manualCompaction('plain text'), null)
})

test('the transcript scanner reads only complete lines appended after its offset', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-compaction-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session.jsonl')
  fs.writeFileSync(file, `${boundary('manual')}\n{"type":"user"}\n`)
  const scanner = createCompactionScanner(file, fs.statSync(file).size)
  assert.equal(scanner.scan(), null, 'an earlier compaction before the offset does not count')
  const line = boundary('manual', { preTokens: 500000, postTokens: 20000 })
  fs.appendFileSync(file, `${boundary('auto')}\n{"type":"assistant","note":"Ünïcode"}\n${line.slice(0, 40)}`)
  assert.equal(scanner.scan(), null, 'an automatic compaction and a half-written line do not count')
  fs.appendFileSync(file, `${line.slice(40)}\n`)
  assert.deepEqual(scanner.scan(), { preTokens: 500000, postTokens: 20000, durationMs: 95000 })
  assert.equal(scanner.scan(), null, 'each scan continues where the last one stopped')
  assert.equal(createCompactionScanner(path.join(dir, 'missing.jsonl'), 0).scan(), null)
  assert.equal(createCompactionScanner(undefined, 0).scan(), null)
  const replaced = createCompactionScanner(file, fs.statSync(file).size)
  fs.writeFileSync(file, `${boundary('manual')}\n`)
  assert.deepEqual(replaced.scan(), { preTokens: 412000, postTokens: 31000, durationMs: 95000 }, 'a shorter file is read from its end')
})

function clock() {
  let time = 0
  return { now: () => time, sleep: async ms => { time += ms } }
}

test('waiting for a compaction ends when its record appears or Claude signals it', async () => {
  const c = clock()
  let polls = 0
  const compacted = await waitForClaudeCompaction({ ...c, alive: async () => true, signalled: () => false,
    capture: async () => footerBusy, scan: () => (++polls > 3 ? { preTokens: 1, postTokens: 2, durationMs: 3 } : null) })
  assert.deepEqual(compacted, { status: 'compacted', preTokens: 1, postTokens: 2, durationMs: 3 })
  let seen = false
  const signalled = await waitForClaudeCompaction({ ...clock(), alive: async () => true, scan: () => null,
    signalled: () => seen, capture: async () => { seen = true; return footerBusy } })
  assert.deepEqual(signalled, { status: 'compacted' }, 'a signal without a record still counts, without figures')
})

test('waiting for a compaction fails when Claude is back at its prompt, the session ends or time runs out', async () => {
  const idle = async () => footerIdle
  let busyPolls = 2
  const returned = await waitForClaudeCompaction({ ...clock(), alive: async () => true, scan: () => null, signalled: () => false,
    capture: async () => (busyPolls-- > 0 ? footerBusy : footerIdle) })
  assert.deepEqual(returned, { status: 'failed', reason: 'Claude went back to its prompt without compacting' })

  const c = clock()
  const neverStarted = await waitForClaudeCompaction({ ...c, alive: async () => true, scan: () => null, signalled: () => false, capture: idle })
  assert.equal(neverStarted.status, 'failed')
  assert.ok(c.now() >= 20000, 'a command that never shows work gets a grace period first')

  const asked = await waitForClaudeCompaction({ ...clock(), alive: async () => true, scan: () => null, signalled: () => false,
    capture: idle, questionShown: () => true })
  assert.deepEqual(asked, { status: 'failed', reason: 'Claude is showing a question in its terminal' })

  const ended = await waitForClaudeCompaction({ ...clock(), alive: async () => false, scan: () => null, signalled: () => false, capture: idle })
  assert.deepEqual(ended, { status: 'failed', reason: 'its session ended' })

  const slow = await waitForClaudeCompaction({ ...clock(), alive: async () => true, scan: () => null, signalled: () => false,
    capture: async () => footerBusy, timeoutMs: 60000 })
  assert.deepEqual(slow, { status: 'uncertain', reason: 'it had not finished after 1 minutes' })
})
