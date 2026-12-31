import { TeamError } from './teams.mjs'

const MAX_REQUEST_BODY = 256 * 1024
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function requireScriptClient(req, { json = false } = {}) {
  if (!LOOPBACK_HOST.test(String(req.headers.host || ''))) {
    throw new TeamError('invalid_host', 'team requests must use a loopback host', 403)
  }
  if (req.headers.origin || req.headers['sec-fetch-site']) {
    throw new TeamError('browser_request_rejected', 'browser-originated team requests are not allowed', 403)
  }
  if (json && String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new TeamError('unsupported_media_type', 'team POST requests require application/json', 415)
  }
}

async function readJson(req) {
  const chunks = []
  let length = 0
  let tooLarge = false
  for await (const chunk of req) {
    if (tooLarge) continue
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += buffer.length
    if (length > MAX_REQUEST_BODY) { chunks.length = 0; tooLarge = true; continue }
    chunks.push(buffer)
  }
  if (tooLarge) throw new TeamError('request_too_large', 'team request body is too large', 413)
  try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8') || '{}') }
  catch { throw new TeamError('invalid_json', 'team request body is not valid JSON') }
}

function callerRequest(req, url) {
  return {
    ppid: url.searchParams.get('ppid'),
    tmux: url.searchParams.get('tmux'),
    provider: req.headers['x-ccs-provider'] || 'claude',
  }
}

function decoded(segment) {
  try { return decodeURIComponent(segment) }
  catch { throw new TeamError('invalid_task_id', 'task path encoding is invalid') }
}

export async function handleTeamHttp(req, res, url, service) {
  const taskMatch = /^\/team\/tasks\/([^/]+)$/.exec(url.pathname)
  const mutationMatch = /^\/team\/mutations\/([^/]+)$/.exec(url.pathname)
  const known = [
    '/team/context', '/team/peers', '/team/inbox', '/team/send', '/team/reply',
    '/team/checkpoint', '/team/complete', '/team/release', '/team/continue', '/team/cancel',
    '/team/replace', '/team/message', '/team/mode', '/team/schedule', '/team/schedules',
    '/team/unschedule', '/team/wake', '/team/tree', '/team/account-move', '/team/account-moves',
    '/team/compact', '/team/compactions',
  ].includes(url.pathname) || taskMatch || mutationMatch
  if (!known) return false
  try {
    const mutation = req.method === 'POST'
    requireScriptClient(req, { json: mutation })
    const caller = callerRequest(req, url)
    const mutate = async (status, operation) => {
      const body = await readJson(req)
      const result = await operation(body)
      const taskId = result?.task?.id || body.taskId || null
      const mutation = result?.mutation || await service.mutation(caller, body.requestId, taskId)
      sendJson(res, status, { ok: true, ...result, mutation })
    }
    if (url.pathname === '/team/context' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, context: await service.context(caller) })
      return true
    }
    if (url.pathname === '/team/peers' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, peers: await service.peers(caller) })
      return true
    }
    if (url.pathname === '/team/inbox' && req.method === 'GET') {
      const options = {
        limit: url.searchParams.get('limit'),
        after: url.searchParams.get('after'),
        cursor: url.searchParams.get('cursor'),
        active: url.searchParams.get('active') === 'true',
        target: url.searchParams.get('target'),
        status: url.searchParams.get('status')?.split(',').filter(Boolean) || null,
        since: url.searchParams.get('since'),
        team: url.searchParams.get('team'),
      }
      if (options.after && (options.cursor || options.active || options.target || options.status || options.since || options.team)) {
        throw new TeamError('invalid_filter_combo',
          'The legacy after cursor cannot be combined with inbox filters or cursor pagination.')
      }
      const page = await service.inbox(caller, options)
      sendJson(res, 200, { ok: true, tasks: page.tasks, nextCursor: page.nextCursor || null })
      return true
    }
    if (taskMatch && req.method === 'GET') {
      sendJson(res, 200, { ok: true, task: await service.task(caller, decoded(taskMatch[1])) })
      return true
    }
    if (mutationMatch && req.method === 'GET') {
      sendJson(res, 200, { ok: true, mutation: await service.mutation(
        caller, decoded(mutationMatch[1]), url.searchParams.get('taskId')) })
      return true
    }
    if (url.pathname === '/team/send' && req.method === 'POST') {
      await mutate(202, body => service.send(caller, body))
      return true
    }
    if (url.pathname === '/team/reply' && req.method === 'POST') {
      await mutate(200, body => service.reply(caller, body))
      return true
    }
    if (url.pathname === '/team/checkpoint' && req.method === 'POST') {
      await mutate(200, body => service.checkpoint(caller, body))
      return true
    }
    if (url.pathname === '/team/complete' && req.method === 'POST') {
      await mutate(202, body => service.complete(caller, body))
      return true
    }
    if (url.pathname === '/team/release' && req.method === 'POST') {
      await mutate(200, body => service.release(caller, body))
      return true
    }
    if (url.pathname === '/team/continue' && req.method === 'POST') {
      await mutate(202, body => service.continue(caller, body))
      return true
    }
    if (url.pathname === '/team/cancel' && req.method === 'POST') {
      await mutate(200, body => service.cancel(caller, body))
      return true
    }
    if (url.pathname === '/team/replace' && req.method === 'POST') {
      await mutate(200, body => service.replace(caller, body))
      return true
    }
    if (url.pathname === '/team/message' && req.method === 'POST') {
      await mutate(200, body => service.message(caller, body))
      return true
    }
    if (url.pathname === '/team/mode' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, ...(await service.mode(caller, await readJson(req))) })
      return true
    }
    // Schedules and wakes are coordinator controls with their own receipts,
    // not task mutations, so they bypass the task mutation lookup.
    if (url.pathname === '/team/schedule' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, ...(await service.schedule(caller, await readJson(req))) })
      return true
    }
    if (url.pathname === '/team/schedules' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, schedules: await service.schedules(caller, { team: url.searchParams.get('team') }) })
      return true
    }
    if (url.pathname === '/team/unschedule' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, ...(await service.unschedule(caller, await readJson(req))) })
      return true
    }
    if (url.pathname === '/team/wake' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, ...(await service.wake(caller, await readJson(req))) })
      return true
    }
    // An account move is accepted now and applied at the session's next safe boundary.
    if (url.pathname === '/team/account-move' && req.method === 'POST') {
      sendJson(res, 202, { ok: true, ...(await service.moveAccount(caller, await readJson(req))) })
      return true
    }
    if (url.pathname === '/team/account-moves' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, moves: await service.accountMoves(caller, { team: url.searchParams.get('team') }) })
      return true
    }
    // So is a compaction: accepted now, typed once the session is idle.
    if (url.pathname === '/team/compact' && req.method === 'POST') {
      sendJson(res, 202, { ok: true, ...(await service.compact(caller, await readJson(req))) })
      return true
    }
    if (url.pathname === '/team/compactions' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, compactions: await service.compactions(caller, { team: url.searchParams.get('team') }) })
      return true
    }
    if (url.pathname === '/team/tree' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, tree: await service.tree(caller) })
      return true
    }
    sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: 'method not allowed' })
  } catch (error) {
    const expected = error instanceof TeamError
    sendJson(res, expected ? error.status : 500, {
      ok: false,
      code: error?.code || 'team_request_failed',
      error: expected ? error.message : 'team request failed',
    })
  }
  return true
}
