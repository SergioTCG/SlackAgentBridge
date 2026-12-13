import fs from 'node:fs'
import path from 'node:path'

// Claude Code relays a question for approval, but reports nothing when it ends
// in the terminal: answered, escaped, or its agent stopped. The card would stay
// open and keep holding team tasks and account moves back. The relay does not
// name the tool call either, so a card is tied to the PreToolUse hook that runs
// just before its question, and closed once that exact call has a result in the
// transcript of the agent that made it. The pane proves nothing: the command
// menu and the transcript view both cover a question that is still open.

const RECENT_MS = 2 * 60_000
const RECENT_MAX = 5000
const SAME_CALLS_MAX = 16
const INPUT_CHARS = 2000

const squash = value => String(value ?? '').replace(/\s+/g, '')
// A long input is relayed with its middle cut out ("⋯ 2595 code points elided
// ⋯"), or, by older versions, cut short. Only its start can be compared.
const previewStart = preview => squash(String(preview ?? '').split('⋯', 1)[0]).replace(/(?:…|\.{3})$/, '')

// A subagent's hook names the main conversation's transcript; its own is beside it.
function transcriptOf(hook) {
  const main = String(hook.transcript_path || '')
  if (!path.isAbsolute(main) || !main.endsWith('.jsonl')) return null
  if (!hook.agent_id) return main
  return /^[\w-]{1,80}$/.test(hook.agent_id)
    ? path.join(main.slice(0, -'.jsonl'.length), 'subagents', `agent-${hook.agent_id}.jsonl`) : null
}

// Bookkeeping rows can carry the call's ID while its question is still open.
function isResultOf(line, id) {
  if (!line.includes(id)) return false
  let row
  try { row = JSON.parse(line.toString('utf8')) } catch { return false }
  return row?.type === 'user' && Array.isArray(row.message?.content) &&
    row.message.content.some(part => part?.type === 'tool_result' && part.tool_use_id === id)
}

function sizeOf(file) {
  try { return fs.statSync(file).size } catch { return 0 } // an agent's first call can precede its transcript
}

// Returns where the next read starts. A line still being written is read again.
async function readLines(file, offset, onLine) {
  let parts = []
  for await (const chunk of fs.createReadStream(file, { start: offset })) {
    let from = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
      const line = Buffer.concat([...parts, chunk.subarray(from, end)])
      parts = []
      from = end + 1
      offset += line.length + 1
      onLine(line)
    }
    parts.push(chunk.subarray(from))
  }
  return offset
}

export function createPermissionWatch({ perms, close, now = Date.now }) {
  const recent = [] // every session's latest tool calls, oldest first
  const reads = new Map() // call ID → how far its transcript was read
  let sweeping = false

  async function hasResult(call) {
    const read = reads.get(call.id) || { offset: call.offset, size: -1, done: false }
    reads.set(call.id, read)
    if (read.done) return true
    try {
      const { size } = await fs.promises.stat(call.transcript)
      if (size === read.size) return false
      read.offset = await readLines(call.transcript, read.offset, line => { read.done ||= isResultOf(line, call.id) })
      read.size = size
    } catch { /* not written yet, or unreadable: the card stays open */ }
    return read.done
  }

  return {
    // Runs for every tool call, before Claude decides whether to ask. The
    // call's result can only be written after this.
    noteCall(hook) {
      const transcript = transcriptOf(hook)
      if (hook.hook_event_name !== 'PreToolUse' || !hook.tool_use_id || !transcript) return
      const input = JSON.stringify(hook.tool_input ?? {})
      recent.push({
        at: now(), session: hook.session_id, id: String(hook.tool_use_id), tool: hook.tool_name,
        input: squash(input.slice(0, INPUT_CHARS)), cut: input.length > INPUT_CHARS,
        transcript, offset: sizeOf(transcript),
      })
      while (recent.length > RECENT_MAX || recent[0]?.at < now() - RECENT_MS) recent.shift()
    },

    // The calls a relayed question may be about: the latest one, and any that
    // were just made with the same input. None: the card closes only from Slack.
    callsFor(sessionId, request) {
      const shown = previewStart(request.input_preview)
      if (!shown) return []
      return recent.filter(call => call.session === sessionId && call.tool === request.tool_name &&
        call.at >= now() - RECENT_MS && (call.input.startsWith(shown) || call.cut && shown.startsWith(call.input)))
        .slice(-SAME_CALLS_MAX).map(({ id, transcript, offset }) => ({ id, transcript, offset }))
    },

    async sweep() {
      if (sweeping) return
      sweeping = true
      try {
        for (const [rid, request] of Object.entries(perms())) {
          if (!request.calls?.length) continue
          let ended = true
          for (const call of request.calls) ended = await hasResult(call) && ended
          if (ended && perms()[rid] === request) close(rid, request)
        }
        const open = new Set(Object.values(perms()).flatMap(request => request.calls || []).map(call => call.id))
        for (const id of reads.keys()) if (!open.has(id)) reads.delete(id)
      } finally { sweeping = false }
    },
  }
}
