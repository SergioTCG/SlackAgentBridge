// Claude Code's `/compact`, typed by the bridge into a live, idle Claude
// session. Claude Code sends no UserPromptSubmit and no Stop for it. Once the
// summary has replaced the conversation, it sends SessionStart with source
// "compact" for the same session and appends a `compact_boundary` system
// record (trigger "manual") to the transcript. A `/compact` that lands while a
// turn runs is queued and runs when that turn ends, and input that arrives
// while it runs is queued behind it.
import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

export const COMPACT_INSTRUCTIONS_MAX = 500
// A long conversation takes minutes to summarize, and a queued `/compact`
// first waits for the turn ahead of it.
export const CLAUDE_COMPACTION_TIMEOUT_MS = 30 * 60000

const PROMPT_GLYPH = '❯'
const CHUNK_BYTES = 1 << 20
const MAX_LINE_CHARS = 16 << 20
// Claude's working line: a cycling glyph, a word ending in an ellipsis, then
// "(elapsed …)". A finished turn's "✻ Baked for 22s" line has no ellipsis.
const WORKING_LINE = /^\s*[·✢✳✶✻✽*]\s+[A-Za-z][^…\n]*…\s*\(/u
// Shown in an otherwise empty input box; drawn dimmed, but matched by text too.
const PLACEHOLDER = /^(?:Try ".*"|Press up to edit queued messages)$/

// The line typed into the terminal. Instructions are one bounded line: a
// control character could act on the terminal, and `@` opens Claude's file
// picker, which would take the Enter meant to submit the command.
export function compactCommand(instructions = '') {
  const raw = String(instructions ?? '')
  // C0 and C1 controls other than the whitespace characters folded below.
  if (/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/.test(raw)) throw new Error('Compaction instructions cannot contain control characters.')
  const text = raw.replace(/\s+/g, ' ').trim()
  if (!text) return '/compact'
  if (text.length > COMPACT_INSTRUCTIONS_MAX) throw new Error(`Compaction instructions are limited to ${COMPACT_INSTRUCTIONS_MAX} characters.`)
  if (text.includes('@')) throw new Error('Compaction instructions cannot contain @.')
  return `/compact ${text}`
}

// Applies one SGR sequence's parameters to the pen: whether the foreground is
// the terminal's default colour, and whether text is dimmed.
function applySgr(pen, parameters) {
  const codes = parameters === '' ? [0] : parameters.split(/[;:]/).map(Number)
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]
    if (code === 0) { pen.plain = true; pen.dim = false }
    else if (code === 2) pen.dim = true
    else if (code === 22) pen.dim = false
    else if (code === 39) pen.plain = true
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) pen.plain = false
    else if (code === 38 || code === 48) {
      if (code === 38) pen.plain = false
      i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0 // a palette index, or red, green and blue
    }
  }
}

// What Claude's input box holds, read from the pane captured with its colours
// (`tmux capture-pane -e`): `empty` (nothing, or Claude's dimmed placeholder),
// `draft` (text drawn in the default colour, which is what typing produces) or
// `unknown` (no input line on screen). `text` is the line's plain text.
export function claudeInputState(pane) {
  const lines = String(pane || '').split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]
    if (!line.includes(PROMPT_GLYPH)) continue
    const pen = { plain: true, dim: false }
    let glyph = false
    let typed = false
    let text = ''
    for (let i = 0; i < line.length;) {
      if (line[i] === '\u001b') {
        const sequence = /^\u001b\[([0-9;:?]*)([@-~])/.exec(line.slice(i))
        if (!sequence) { i++; continue }
        if (sequence[2] === 'm' && !sequence[1].includes('?')) applySgr(pen, sequence[1])
        i += sequence[0].length
        continue
      }
      const character = String.fromCodePoint(line.codePointAt(i))
      i += character.length
      if (!glyph) { glyph = character === PROMPT_GLYPH; continue }
      text += character
      if (!/\s/u.test(character) && pen.plain && !pen.dim) typed = true
    }
    text = text.replace(/\s+/gu, ' ').trim()
    const state = typed && !PLACEHOLDER.test(text) ? 'draft' : 'empty'
    return { state, text: state === 'draft' ? text : '' }
  }
  return { state: 'unknown', text: '' }
}

// Claude is working: on a turn, or on the summary itself.
export function claudePaneBusy(pane) {
  return String(pane || '').split('\n').filter(line => line.trim()).slice(-12)
    .some(line => /\besc to interrupt\b/i.test(line) || WORKING_LINE.test(line))
}

// The figures of a manual compaction's boundary record, or null for any other line.
export function manualCompaction(line) {
  if (!String(line).includes('"compact_boundary"')) return null
  let record
  try { record = JSON.parse(line) } catch { return null }
  const meta = record?.compactMetadata
  if (record?.type !== 'system' || record.subtype !== 'compact_boundary' || meta?.trigger !== 'manual') return null
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  return { preTokens: count(meta.preTokens), postTokens: count(meta.postTokens), durationMs: count(meta.durationMs) }
}

// Reads what Claude appended to the transcript after `offset`, one complete
// line at a time, and returns the first manual compaction it finds. Each call
// continues where the last one stopped.
export function createCompactionScanner(file, offset, { fileSystem = fs } = {}) {
  let cursor = Math.max(0, Number(offset) || 0)
  let decoder = new StringDecoder('utf8')
  let carry = ''
  let skipping = false
  return {
    scan() {
      if (!file) return null
      let fd
      try { fd = fileSystem.openSync(file, 'r') } catch { return null }
      try {
        const size = fileSystem.fstatSync(fd).size
        // A shorter file was replaced: all of it is new.
        if (size < cursor) { cursor = 0; carry = ''; skipping = false; decoder = new StringDecoder('utf8') }
        const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(1, size - cursor)))
        while (cursor < size) {
          const read = fileSystem.readSync(fd, buffer, 0, Math.min(buffer.length, size - cursor), cursor)
          if (!read) break
          cursor += read
          const lines = (carry + decoder.write(buffer.subarray(0, read))).split('\n')
          carry = lines.pop()
          for (const line of lines) {
            // The tail of a line too long to be a boundary record.
            if (skipping) { skipping = false; continue }
            const found = manualCompaction(line)
            if (found) return found
          }
          if (carry.length > MAX_LINE_CHARS) { carry = ''; skipping = true }
        }
      } catch { return null }
      finally { try { fileSystem.closeSync(fd) } catch {} }
      return null
    },
  }
}

// Waits for the `/compact` just typed. `scan` reads the transcript, `signalled`
// reports Claude's SessionStart(compact), `alive` whether the exact session
// still runs, and `capture` reads its pane. Resolves `compacted` with the
// boundary's figures when known, `failed` when Claude is back at its prompt
// without compacting, or `uncertain` when the time limit passes first.
export async function waitForClaudeCompaction({
  scan, signalled, alive, capture, sleep, now = Date.now, questionShown = () => false,
  timeoutMs = CLAUDE_COMPACTION_TIMEOUT_MS, pollMs = 2000, settleMs = 8000, graceMs = 20000,
}) {
  const startedAt = now()
  let sawBusy = false
  let idleSince = null
  for (;;) {
    const found = scan()
    if (found) return { status: 'compacted', ...found }
    // The hook can arrive before the record is on disk, and a future Claude
    // may not write the record at all.
    if (signalled()) return { status: 'compacted', ...(scan() || {}) }
    if (!(await alive())) return { status: 'failed', reason: 'its session ended' }
    if (now() - startedAt >= timeoutMs) {
      return { status: 'uncertain', reason: `it had not finished after ${Math.round(timeoutMs / 60000)} minutes` }
    }
    const pane = await capture()
    if (claudePaneBusy(pane)) {
      sawBusy = true
      idleSince = null
    } else {
      idleSince ??= now()
      if (now() - idleSince >= settleMs && (sawBusy || now() - startedAt >= graceMs)) {
        const late = scan()
        if (late || signalled()) return { status: 'compacted', ...(late || {}) }
        return { status: 'failed', reason: questionShown(pane)
          ? 'Claude is showing a question in its terminal'
          : 'Claude went back to its prompt without compacting' }
      }
    }
    await sleep(pollMs)
  }
}
