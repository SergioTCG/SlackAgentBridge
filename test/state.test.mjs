import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

test('critical state writes are immediate, private, atomic, and cancel stale debounce', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-state-'))
  try {
    const util = new URL('../daemon/util.mjs', import.meta.url).href
    const script = `
      import fs from 'node:fs'
      import path from 'node:path'
      const { saveState, saveStateNow } = await import(${JSON.stringify(util)})
      saveState({ value: 'stale' })
      saveStateNow({ value: 'critical' })
      await new Promise(resolve => setTimeout(resolve, 450))
      const file = path.join(process.env.CCS_CONFIG_DIR, 'state.json')
      process.stdout.write(JSON.stringify({ state: JSON.parse(fs.readFileSync(file)), mode: fs.statSync(file).mode & 0o777 }))
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, CCS_CONFIG_DIR: temp }, encoding: 'utf8',
    })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), { state: { value: 'critical' }, mode: 0o600 })
    assert.equal(fs.existsSync(path.join(temp, 'state.json.tmp')), false)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

test('an unchanged save is not rewritten, but a removed or replaced file always is', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-state-'))
  try {
    const util = new URL('../daemon/util.mjs', import.meta.url).href
    const script = `
      import fs from 'node:fs'
      import path from 'node:path'
      const { saveStateNow, takeStateWriteStats } = await import(${JSON.stringify(util)})
      const file = path.join(process.env.CCS_CONFIG_DIR, 'state.json')
      const identity = () => { const stat = fs.statSync(file); return stat.ino + ':' + stat.mtimeMs }
      const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).value
      const out = {}
      saveStateNow({ value: 1 })
      const first = identity()
      saveStateNow({ value: 1 })
      out.unchangedLeftAlone = identity() === first
      fs.rmSync(file)
      saveStateNow({ value: 1 })
      out.afterRemoval = read()
      fs.writeFileSync(file, '{"value":"edited by hand"}')
      saveStateNow({ value: 1 })
      out.afterReplacement = read()
      saveStateNow({ value: 2 })
      out.changed = read()
      out.mode = fs.statSync(file).mode & 0o777
      out.stats = takeStateWriteStats()
      out.reset = takeStateWriteStats()
      process.stdout.write(JSON.stringify(out))
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, CCS_CONFIG_DIR: temp }, encoding: 'utf8',
    })
    assert.equal(run.status, 0, run.stderr)
    const out = JSON.parse(run.stdout)
    assert.equal(out.unchangedLeftAlone, true, 'an identical save leaves the written file untouched')
    assert.equal(out.afterRemoval, 1, 'a removed file is written again')
    assert.equal(out.afterReplacement, 1, 'a file changed by anyone else is overwritten again')
    assert.equal(out.changed, 2)
    assert.equal(out.mode, 0o600)
    assert.equal(out.stats.written, 4)
    assert.equal(out.stats.unchanged, 1)
    assert.ok(out.stats.ms >= 0)
    assert.deepEqual({ written: out.reset.written, unchanged: out.reset.unchanged, ms: out.reset.ms },
      { written: 0, unchanged: 0, ms: 0 }, 'taking the stats starts a new window')
    assert.equal(fs.existsSync(path.join(temp, 'state.json.tmp')), false)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})
