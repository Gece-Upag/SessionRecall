import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { identifier } from '../core/model.js'
import { schemaVersion } from '../storage/schema.js'
import { createLaunchToken, hostAllowed, originAllowed, postOriginAllowed, tokenMatches, validateLaunchToken } from './auth.js'
import { resolveDatabaseArgument } from './database.js'
import { httpError, isHttpError } from './errors.js'
import {
  jsonObject, readJsonBody, sendError, sendHtml, sendJson, sendNoContent, sendScript, sendStyle,
} from './http.js'
import { boundedInteger, boundedQuery, managementLimits } from './limits.js'
import { ManagementReadStore, type Scope } from './read-store.js'
import { clientScript, renderShell, stylesheet } from './ui.js'
import { ManagementWriter } from './write-store.js'

export const usage = `SessionRecall local management MVP (loopback only)
  node dist/management/server.js --database <absolute-path\\memory.sqlite> [--port 0] [--token <token>]

  --database  existing database file; it is canonicalized and validated, never created or migrated
  --port      loopback port, 0 selects an ephemeral port (the printed URL is authoritative)
  --token     optional launch token (>= 32 base64url characters); generated when omitted

The server binds 127.0.0.1 only, requires the launch token for every /api request,
checks Host/Origin, and never exposes relation or rule approval routes.
Approval stays in the existing CLI:
  node dist/admin.js relation-review <project> <task> <batch:id|id,id>
  node dist/admin.js relation-approve <project> <task> <batch:id|id,id> <review-digest>
  node dist/admin.js rule-show <proposal-id>
  node dist/admin.js rule-approve <proposal-id> <body-sha256>`

export interface ManagementServerOptions {
  database: string
  token?: string
  port?: number
}

export interface ManagementServerInfo {
  host: '127.0.0.1'
  port: number
  url: string
  database: string
  schemaVersion: number
  token: string
  approval: 'cli-only'
}

export interface RunningManagementServer {
  server: Server
  info: ManagementServerInfo
  close: () => Promise<void>
}

interface RouteContext {
  request: IncomingMessage
  url: URL
  segments: string[]
  store: ManagementReadStore
  writer: ManagementWriter
}

interface WriteResult {
  status: number
  payload: unknown
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}

function scopeFrom(segments: string[]): Scope {
  // segments: api projects <project> tasks <task>
  return { project: projectParam(segments[2]), task: taskParam(segments[4]) }
}

function projectParam(value: string): string {
  try {
    return identifier(value, 'project ID')
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : 'Invalid project ID')
  }
}

function taskParam(value: string): string {
  try {
    return identifier(value, 'task ID')
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : 'Invalid task ID')
  }
}

function evidenceParam(value: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0') || Buffer.byteLength(value) > 1024) {
    throw httpError(400, 'Evidence ID must be non-empty text of at most 1024 UTF-8 bytes')
  }
  return value
}

function plainParam(value: string, name: string, maximum = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0') || Buffer.byteLength(value) > maximum) {
    throw httpError(400, `${name} must be non-empty text of at most ${maximum} UTF-8 bytes`)
  }
  return value
}

function queryText(url: URL, name: string): string {
  try {
    return boundedQuery(url.searchParams.get(name))
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : `Invalid ${name}`)
  }
}

function queryInteger(url: URL, name: string, fallback: number, minimum: number, maximum: number): number {
  try {
    return boundedInteger(url.searchParams.get(name), name, fallback, minimum, maximum)
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : `Invalid ${name}`)
  }
}

function routeGet(context: RouteContext): unknown {
  const { segments, url, store } = context
  if (segments.length === 2 && segments[1] === 'session') {
    return {
      database: store.info,
      schemaVersion: store.version,
      requiredSchemaVersion: schemaVersion,
      writable: store.version === schemaVersion,
      approval: 'cli-only',
      writes: { resources: store.version === schemaVersion, relations: 'cli-only', rules: 'cli-only' },
      projects: store.projects(),
    }
  }
  if (segments.length === 2 && segments[1] === 'projects') {
    return { items: store.projects() }
  }
  if (segments.length === 4 && segments[1] === 'projects' && segments[3] === 'tasks') {
    const project = projectParam(segments[2])
    return { project, items: store.tasks({ project }) }
  }
  if (segments.length < 5 || segments[1] !== 'projects' || segments[3] !== 'tasks') {
    throw httpError(404, 'Unknown route', 'not-found')
  }
  const scope = scopeFrom(segments)
  const tail = segments.slice(5)
  if (tail.length === 0) return store.overview(scope)

  if (tail[0] === 'resources') {
    if (tail.length === 1) {
      return store.resources(scope, {
        query: queryText(url, 'query'),
        offset: queryInteger(url, 'offset', 0, 0, 1_000_000_000),
        limit: queryInteger(url, 'limit', managementLimits.pageLimitDefault, 1, managementLimits.pageLimitMax),
        state: url.searchParams.get('state') ?? 'all',
      })
    }
    if (tail.length === 2) return store.resourceDetail(scope, evidenceParam(tail[1]))
    if (tail.length === 3 && tail[2] === 'body') {
      return store.resourceBody(scope, evidenceParam(tail[1]), bodyOffset(url),
        queryInteger(url, 'chars', managementLimits.bodyPageCharsDefault, 1, managementLimits.bodyPageCharsMax))
    }
    throw httpError(404, 'Unknown route', 'not-found')
  }

  if (tail[0] === 'revisions') {
    if (tail.length === 1) {
      return store.revisions(scope, {
        query: queryText(url, 'query'),
        offset: queryInteger(url, 'offset', 0, 0, 1_000_000_000),
        limit: queryInteger(url, 'limit', managementLimits.pageLimitDefault, 1, managementLimits.pageLimitMax),
      })
    }
    if (tail.length === 2) return store.revisionDetail(scope, plainParam(tail[1], 'revision ID'))
    if (tail.length === 3 && tail[2] === 'diff') {
      const against = url.searchParams.get('against') ?? 'parent'
      return store.revisionDiff(scope, plainParam(tail[1], 'revision ID'), plainParam(against, 'against', 200))
    }
    throw httpError(404, 'Unknown route', 'not-found')
  }

  if (tail[0] === 'evidence') {
    if (tail.length === 1) {
      return store.search(scope, {
        query: queryText(url, 'query'),
        kind: url.searchParams.get('kind') ?? 'all',
        offset: queryInteger(url, 'offset', 0, 0, managementLimits.searchOffsetMax),
        limit: queryInteger(url, 'limit', managementLimits.searchLimitDefault, 1, managementLimits.searchLimitMax),
      })
    }
    if (tail.length === 2) return store.evidenceDetail(scope, evidenceParam(tail[1]))
    if (tail.length === 3 && tail[2] === 'body') {
      const view = url.searchParams.get('view') ?? ''
      if (view !== '' && view !== 'body' && view !== 'original') throw httpError(400, 'view must be body or original')
      return store.evidenceBody(scope, evidenceParam(tail[1]), view, bodyOffset(url),
        queryInteger(url, 'chars', managementLimits.bodyPageCharsDefault, 1, managementLimits.bodyPageCharsMax))
    }
    throw httpError(404, 'Unknown route', 'not-found')
  }

  if (tail[0] === 'handoffs' && tail.length === 2 && tail[1] === 'latest') return store.handoff(scope)

  if (tail[0] === 'relations') {
    if (tail.length === 1) {
      return store.relations(scope, {
        status: url.searchParams.get('status') ?? 'pending',
        ...(url.searchParams.get('batchId') === null ? {} : { batchId: plainParam(url.searchParams.get('batchId')!, 'batchId') }),
        offset: queryInteger(url, 'offset', 0, 0, 1_000_000_000),
        limit: queryInteger(url, 'limit', managementLimits.pageLimitDefault, 1, managementLimits.pageLimitMax),
      })
    }
    if (tail.length === 2) return store.relationDetail(scope, plainParam(tail[1], 'relation ID'))
    throw httpError(404, 'Unknown route', 'not-found')
  }

  if (tail[0] === 'rules') {
    if (tail.length === 1) return store.rules(scope)
    if (tail.length === 2) return store.ruleDetail(scope, plainParam(tail[1], 'rule ID'))
    if (tail.length === 3 && tail[2] === 'diff') {
      const against = url.searchParams.get('against') ?? 'parent'
      return store.ruleDiff(scope, plainParam(tail[1], 'rule ID'), plainParam(against, 'against', 200))
    }
    throw httpError(404, 'Unknown route', 'not-found')
  }

  if (tail[0] === 'write-target' && tail.length === 1) {
    const parent = url.searchParams.get('parent') ?? ''
    return store.writeTarget(scope, parent === '' ? undefined : plainParam(parent, 'parent', 1024))
  }

  throw httpError(404, 'Unknown route', 'not-found')
}

function bodyOffset(url: URL): number {
  return queryInteger(url, 'offset', 0, 0, 1_000_000_000)
}

async function routePost(context: RouteContext): Promise<WriteResult> {
  const { request, segments, writer } = context
  if (segments.length < 5 || segments[1] !== 'projects' || segments[3] !== 'tasks') {
    throw httpError(404, 'Unknown route', 'not-found')
  }
  const scope = scopeFrom(segments)
  const tail = segments.slice(5)
  if (tail[0] !== 'resources') throw httpError(404, 'Unknown route', 'not-found')
  const body = await readJsonBody({ request, maximumBytes: managementLimits.maximumBodyBytes })

  if (tail.length === 1) {
    const record = jsonObject(body, ['label', 'body', 'confirmTarget'], 'resource create')
    const result = writer.create({
      project: scope.project, task: scope.task,
      label: record.label as string, body: record.body as string,
      confirmTarget: record.confirmTarget,
    })
    return { status: 201, payload: result }
  }
  if (tail.length === 3 && tail[2] === 'revisions') {
    const record = jsonObject(body, ['label', 'body', 'parentSha256', 'requestId', 'confirmTarget'], 'resource revision')
    const result = writer.revise({
      project: scope.project, task: scope.task,
      parentId: evidenceParam(tail[1]),
      label: record.label as string, body: record.body as string,
      parentSha256: record.parentSha256 as string, requestId: record.requestId as string,
      confirmTarget: record.confirmTarget,
    })
    return { status: 201, payload: result }
  }
  if (tail.length === 3 && tail[2] === 'withdraw') {
    const record = jsonObject(body, ['confirmTarget'], 'resource withdraw')
    const result = writer.withdraw({
      project: scope.project, task: scope.task,
      id: evidenceParam(tail[1]), confirmTarget: record.confirmTarget,
    })
    return { status: 200, payload: result }
  }
  throw httpError(404, 'Unknown route', 'not-found')
}

function decodeSegments(pathname: string): string[] {
  const parts = pathname.split('/').filter(part => part !== '')
  if (parts.length > 12) throw httpError(404, 'Unknown route', 'not-found')
  return parts.map(part => {
    if (Buffer.byteLength(part) > 2048) throw httpError(414, 'URL path segment is too long', 'url-too-long')
    try {
      return decodeURIComponent(part)
    } catch {
      throw httpError(400, 'Malformed URL encoding', 'bad-request')
    }
  })
}

export async function startManagementServer(options: ManagementServerOptions): Promise<RunningManagementServer> {
  const databasePath = resolveDatabaseArgument(options.database)
  const token = options.token === undefined ? createLaunchToken() : validateLaunchToken(options.token)
  const port = options.port ?? 0
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer between 0 and 65535')

  const store = new ManagementReadStore(databasePath)
  const writer = new ManagementWriter(databasePath, store.identity)
  let actualPort = 0
  let inFlight = 0

  const server = createServer((request, response) => {
    const run = async (): Promise<void> => {
      try {
        if (!hostAllowed(firstHeader(request.headers.host), actualPort)) {
          sendError(response, 403, 'Host header must be 127.0.0.1 or localhost on this port', 'bad-host')
          return
        }
        const rawUrl = request.url ?? '/'
        if (Buffer.byteLength(rawUrl) > managementLimits.maximumUrlBytes) {
          sendError(response, 414, 'Request URL is too long', 'url-too-long')
          return
        }
        const url = new URL(rawUrl, 'http://127.0.0.1')
        const segments = decodeSegments(url.pathname)

        if (segments[0] !== 'api') {
          if (request.method !== 'GET') throw httpError(405, 'Static routes only accept GET', 'method-not-allowed')
          if (segments.length === 0) {
            sendHtml(response, 200, renderShell())
            return
          }
          if (segments.length === 1 && segments[0] === 'app.js') { sendScript(response, clientScript); return }
          if (segments.length === 1 && segments[0] === 'app.css') { sendStyle(response, stylesheet); return }
          if (segments.length === 1 && segments[0] === 'favicon.ico') { sendNoContent(response); return }
          throw httpError(404, 'Unknown route', 'not-found')
        }

        if (inFlight >= managementLimits.maximumConcurrentRequests) {
          response.setHeader('Retry-After', '1')
          sendError(response, 503, 'Too many concurrent management requests', 'busy')
          return
        }
        inFlight++
        try {
          const origin = firstHeader(request.headers.origin)
          const originOk = request.method === 'POST'
            ? postOriginAllowed(origin, firstHeader(request.headers.host), actualPort)
            : originAllowed(origin, actualPort)
          if (!originOk) {
            sendError(response, 403, request.method === 'POST'
              ? 'POST Origin must exactly match this request Host'
              : 'Origin must be this loopback origin', 'bad-origin')
            return
          }
          if (!tokenMatches(token, firstHeader(request.headers['x-sessionrecall-token']))) {
            sendError(response, 401, 'A valid X-SessionRecall-Token launch token is required', 'bad-token')
            return
          }
          const context: RouteContext = { request, url, segments, store, writer }
          if (request.method === 'GET') {
            sendJson(response, 200, routeGet(context))
            return
          }
          if (request.method === 'POST') {
            const result = await routePost(context)
            sendJson(response, result.status, result.payload)
            return
          }
          throw httpError(405, 'API routes accept GET or POST only', 'method-not-allowed')
        } finally {
          inFlight--
        }
      } catch (error) {
        try {
          if (isHttpError(error)) {
            sendError(response, error.status, error.message, error.code)
            return
          }
          console.error('management request failed:', error)
          sendError(response, 500, 'Internal management error', 'internal-error')
        } catch {
          try { response.destroy() } catch { /* connection already gone */ }
        }
      }
    }
    void run().catch(error => {
      console.error('management request handler failed:', error)
      try { response.destroy() } catch { /* connection already gone */ }
    })
  })

  server.headersTimeout = managementLimits.headersTimeoutMs
  server.requestTimeout = managementLimits.requestTimeoutMs
  server.keepAliveTimeout = managementLimits.keepAliveTimeoutMs
  server.maxHeadersCount = managementLimits.maximumHeaderCount
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  })

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
  } catch (error) {
    store.close()
    throw error
  }
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    store.close()
    throw new Error('The management server did not bind a TCP port')
  }
  actualPort = address.port
  const info: ManagementServerInfo = {
    host: '127.0.0.1',
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/#token=${token}`,
    database: databasePath,
    schemaVersion: store.version,
    token,
    approval: 'cli-only',
  }
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    store.close()
  }
  return { server, info, close }
}

interface ParsedArguments {
  database: string
  port: number
  token?: string
}

export function parseArguments(argv: readonly string[]): ParsedArguments {
  let database: string | undefined
  let port = 0
  let token: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--database') {
      if (database !== undefined) throw new Error('--database was given more than once')
      database = argv[++index]
      if (database === undefined || database === '') throw new Error('--database requires a path')
    } else if (argument === '--port') {
      const value = argv[++index]
      if (value === undefined || !/^\d+$/u.test(value)) throw new Error('--port requires an integer')
      port = Number(value)
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('--port must be between 0 and 65535')
    } else if (argument === '--token') {
      const value = argv[++index]
      if (value === undefined) throw new Error('--token requires a value')
      token = validateLaunchToken(value)
    } else {
      throw new Error(`Unknown argument: ${argument}`)
    }
  }
  if (database === undefined) throw new Error('--database is required')
  return { database, port, ...(token === undefined ? {} : { token }) }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage)
    return
  }
  const options = parseArguments(argv)
  const running = await startManagementServer(options)
  console.log(JSON.stringify(running.info))
  console.error(`SessionRecall management listening on ${running.info.url}`)
  console.error('Bound to 127.0.0.1 only. Every /api request needs the launch token; relations and rules stay CLI-approved.')
  let stopping = false
  const shutdown = (): void => {
    if (stopping) return
    stopping = true
    running.close().then(() => process.exit(0), () => process.exit(1))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const entry = process.argv[1]
if (entry !== undefined && resolve(fileURLToPath(import.meta.url)) === resolve(entry)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}