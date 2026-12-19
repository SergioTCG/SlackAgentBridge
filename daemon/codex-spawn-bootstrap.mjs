import fs from 'node:fs'
import path from 'node:path'

// Authority comes only from a launch requested by this daemon. A restart
// deliberately drops pending claims; a thread event alone cannot adopt a chat.
// Codex reports the real path of its folder: links followed, and each name in
// the case it has on disk. A folder typed in Slack may differ in both.
function realFolder(cwd) {
  try { return fs.realpathSync.native(cwd) } catch { return path.resolve(cwd) }
}

export function createCodexSpawnBootstrap({ state, startupComplete, now = Date.now, ttlMs = 60_000 }) {
  const pending = new Map()
  const running = new Map()

  function disposition(bootstrap, tmux, record) {
    if (pending.get(tmux) !== record || now() >= record.expiresAt) return 'ignore'
    if (!bootstrap?.threadId || path.resolve(bootstrap.cwd || '.') !== record.cwd ||
        (record.threadId && record.threadId !== bootstrap.threadId)) return 'forbidden'
    const session = state.sessions?.[bootstrap.threadId]
    if (Object.values(state.sessions || {}).some(other => other.tmux === tmux && other.id !== bootstrap.threadId) ||
        (session && (session.provider !== 'codex' || session.tmux !== tmux || session.cwd !== record.cwd))) return 'forbidden'
    if (session?.channel && state.channels?.[session.channel] !== session.id) return 'forbidden'
    return session?.channel && startupComplete(session) ? 'duplicate' : 'accept'
  }

  return {
    register(tmux, { cwd, flags, channel }) {
      for (const [key, record] of pending) if (now() >= record.expiresAt) pending.delete(key)
      if (pending.has(tmux) || pending.size >= 128) throw new Error('Too many pending Codex launches; wait for startup to finish.')
      const record = { cwd: realFolder(cwd), flags: [...flags], channel, expiresAt: now() + ttlMs, threadId: null, source: 'slack-app-server' }
      pending.set(tmux, record)
      return record
    },
    // Whether the launch needs no notice: its terminal has a session with a
    // channel, whichever thread or event registered it.
    registered(tmux) {
      return Object.values(state.sessions || {}).some(session =>
        session.provider === 'codex' && session.tmux === tmux && session.channel &&
        state.channels?.[session.channel] === session.id && startupComplete(session))
    },
    forget(tmux) { const record = pending.get(tmux); pending.delete(tmux); return record },
    async acceptCodexBootstrap(bootstrap, tmux, accept) {
      const record = pending.get(tmux)
      if (!record) return 'ignore'
      while (running.has(tmux)) await running.get(tmux)
      const initial = disposition(bootstrap, tmux, record)
      if (initial !== 'accept') return initial
      // Reserve the native identity before any process or Slack awaits. A
      // conflicting root event cannot race the first claim into another chat.
      record.threadId = bootstrap.threadId
      const validate = () => {
        if (disposition(bootstrap, tmux, record) === 'forbidden' || pending.get(tmux) !== record || now() >= record.expiresAt) {
          throw Object.assign(new Error('Codex launch identity changed'), { status: 403 })
        }
      }
      const task = Promise.resolve().then(() => accept({ ...record, validate }))
      running.set(tmux, task)
      try {
        await task
        const final = disposition(bootstrap, tmux, record)
        return final === 'duplicate' ? 'accepted' : final === 'accept' ? 'not_ready' : final
      } finally {
        if (running.get(tmux) === task) running.delete(tmux)
      }
    },
  }
}
