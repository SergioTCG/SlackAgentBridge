import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { eventLoopReport, startEventLoopWatch } from '../daemon/event-loop-watch.mjs'

test('a block under the threshold says nothing; one over it names the block and the save cost', () => {
  assert.equal(eventLoopReport({ maxDelayMs: 999, writes: { written: 5, unchanged: 1, ms: 300 } }), null)
  assert.equal(eventLoopReport({ maxDelayMs: Number.NaN }), null)
  assert.equal(eventLoopReport({ maxDelayMs: 16_400, writes: { written: 412, unchanged: 3, ms: 61_800 } }),
    'event loop blocked for up to 16.4 s in the last minute; 415 state saves took 61.8 s (3 unchanged, not written)')
  assert.equal(eventLoopReport({ maxDelayMs: 1500 }),
    'event loop blocked for up to 1.5 s in the last minute; 0 state saves took 0.0 s (0 unchanged, not written)')
  assert.equal(eventLoopReport({ maxDelayMs: 250 }, { thresholdMs: 200 })?.startsWith('event loop blocked for up to 0.3 s'), true)
})

test('the watch reports a real block of the event loop once, takes stats every interval, and stops cleanly', async () => {
  const lines = []
  let takes = 0
  const stop = startEventLoopWatch({
    log: line => lines.push(line),
    takeWriteStats: () => { takes++; return { written: 2, unchanged: 1, ms: 40 } },
    intervalMs: 100,
    thresholdMs: 200,
  })
  try {
    // The delay monitor's first tick only sets its baseline; the daemon's runs from boot.
    await new Promise(resolve => setTimeout(resolve, 60))
    const until = Date.now() + 400
    while (Date.now() < until) { /* block the event loop */ }
    await new Promise(resolve => setTimeout(resolve, 350))
  } finally { stop() }
  assert.equal(lines.length, 1, lines.join('\n'))
  const match = /^event loop blocked for up to (\d+\.\d) s in the last minute; 3 state saves took 0\.0 s \(1 unchanged, not written\)$/.exec(lines[0])
  assert.ok(match, lines[0])
  assert.ok(Number(match[1]) >= 0.3, 'the measured block is close to the real one')
  assert.ok(takes >= 2)
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(lines.length, 1, 'a stopped watch logs nothing more')
})

test('the daemon starts the watch with the state save counters', () => {
  const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
  assert.match(daemon, /^startEventLoopWatch\(\{ log, takeWriteStats: takeStateWriteStats \}\)$/m)
  assert.match(daemon, /saveStateNow, takeStateWriteStats,/)
})
