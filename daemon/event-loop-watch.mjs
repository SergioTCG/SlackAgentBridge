import { monitorEventLoopDelay } from 'node:perf_hooks'

// A stalled event loop is invisible from Slack: slash commands time out and the
// socket reconnects, but nothing says why. One line per interval in daemon.log
// names the stall and what state saves cost in it.
export function eventLoopReport({ maxDelayMs, writes = {} }, { thresholdMs = 1000 } = {}) {
  if (!(maxDelayMs >= thresholdMs)) return null
  const { written = 0, unchanged = 0, ms = 0 } = writes
  return `event loop blocked for up to ${(maxDelayMs / 1000).toFixed(1)} s in the last minute; ` +
    `${written + unchanged} state saves took ${(ms / 1000).toFixed(1)} s (${unchanged} unchanged, not written)`
}

export function startEventLoopWatch({ log, takeWriteStats = () => ({}), intervalMs = 60_000, thresholdMs = 1000 }) {
  const delay = monitorEventLoopDelay({ resolution: 20 })
  delay.enable()
  const timer = setInterval(() => {
    const line = eventLoopReport({ maxDelayMs: delay.max / 1e6, writes: takeWriteStats() }, { thresholdMs })
    delay.reset()
    if (line) log(line)
  }, intervalMs)
  timer.unref?.()
  return () => { clearInterval(timer); delay.disable() }
}
