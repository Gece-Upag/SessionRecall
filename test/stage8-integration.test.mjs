import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { canonical, sha256 } from '../dist/core/model.js'
import { exportBackup, importBackup } from '../dist/storage/backup.js'
import { MemoryStore } from '../dist/storage/store.js'
import { Workflow } from '../dist/dsh-adapter/workflow.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const buildScript = join(repo, 'scripts', 'build-codex-plugin.mjs')
const draft = {
  objective: 'stage 8', done: 'stage 8', decisions: '', identifiers: '', next: 'next', lessons: '', gaps: '',
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-stage8-'))
  const project = join(root, 'project')
  const data = join(root, 'memory')
  mkdirSync(project)
  mkdirSync(data)
  const store = new MemoryStore(data)
  store.registerProject('p', project)
  store.addTask('p', 'a')
  store.addTask('p', 'b')
  t.after(() => {
    try { store.close() } catch { /* already closed */ }
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  return { root, project, data, store }
}

async function embeddingServer(t) {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const parsed = JSON.parse(body)
      const vectors = parsed.input.map(text => text.includes('semantic') ? [1, 0]
        : text.includes('keyword') ? [0, 1] : [1, 0])
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const port = server.address().port
  return {
    port,
    env: {
      SESSIONRECALL_EMBEDDING_URL: `http://127.0.0.1:${port}/v1/embeddings`,
      SESSIONRECALL_EMBEDDING_MODEL: 'mock-embed',
    },
  }
}

function withEnv(values, action) {
  const previous = new Map()
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name])
    process.env[name] = value
  }
  return Promise.resolve()
    .then(action)
    .finally(() => {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
}

function mcpClient(serverEntry, project, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      cwd: project, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const pending = new Map()
    let nextId = 1
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', () => {
      for (const entry of pending.values()) entry.reject(new Error('MCP server closed: ' + stderr))
      pending.clear()
    })
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line)
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    })
    const request = (method, params = {}) => new Promise((resolvePromise, rejectPromise) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectPromise(new Error('MCP request timed out: ' + method + ' ' + stderr))
      }, 30000)
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    const call = async (name, args = {}) => {
      const result = await request('tools/call', { name, arguments: args })
      const text = result.content?.[0]?.text
      if (result.isError) throw new Error(text)
      return JSON.parse(text)
    }
    request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stage8', version: '1' } })
      .then(() => resolve({ call, request, close: () => { child.kill() } }))
      .catch(reject)
  })
}

test('both hosts run semantic and hybrid tool calls against a loopback mock embedding service', async t => {
  const { root, project, data, store } = workspace(t)
  const marketplace = join(root, 'marketplace')
  const build = spawnSync(process.execPath, [buildScript, '--out', marketplace], { cwd: repo, encoding: 'utf8' })
  assert.equal(build.status, 0, build.stderr)
  const serverEntry = join(marketplace, 'plugins', 'sessionrecall', 'runtime', 'server.js')
  const embedding = await embeddingServer(t)
  const semanticResource = store.addResource('p', 'a', 'semantic', 'semantic token alpha')
  const keywordResource = store.addResource('p', 'a', 'keyword', 'keyword token beta')
  const taskBResource = store.addResource('p', 'b', 'other', 'semantic token hidden')

  const env = { ...process.env, SESSIONRECALL_DATA_DIR: data, ...embedding.env }
  const dshSession = { id: 'dsh-semantic-session', header: { id: 'dsh-semantic-session', cwd: project } }
  store.bind({ host: 'dsh-semantic-host', session: dshSession.id, project: 'p', task: 'a' })
  const workflow = new Workflow({
    sessions: { get: id => id === dshSession.id ? dshSession : undefined, async flush() { return true } },
    sessionQuery: { async observeSession() { throw new Error('not used') } },
    sessionPersistence: { open() {} },
  }, store, undefined, 'dsh-semantic-host')
  const exec = { agent: { session: dshSession } }

  const dshIndex = await withEnv(embedding.env, () =>
    workflow.semanticIndex({ evidenceIds: [semanticResource.evidenceId, keywordResource.evidenceId] }, exec))
  assert.equal(dshIndex.indexed, 2)
  await assert.rejects(workflow.semanticIndex({ evidenceIds: [taskBResource.evidenceId] }, exec),
    /archived evidence|unavailable/)
  const dshSemantic = await withEnv(embedding.env, () =>
    workflow.search({ query: 'token', mode: 'semantic' }, exec))
  assert.deepEqual(dshSemantic.results.map(hit => hit.evidenceId), [semanticResource.evidenceId])
  const dshHybrid = await withEnv(embedding.env, () =>
    workflow.search({ query: 'token', mode: 'hybrid' }, exec))
  assert.ok(dshHybrid.results.some(hit => hit.evidenceId === semanticResource.evidenceId))
  assert.ok(dshHybrid.results.some(hit => hit.evidenceId === keywordResource.evidenceId))
  const dshKeyword = await workflow.search({ query: 'token' }, exec)
  assert.equal('mode' in dshKeyword, false)
  assert.ok(dshKeyword.results.some(hit => hit.evidenceId === keywordResource.evidenceId))

  const codex = await mcpClient(serverEntry, project, env)
  try {
    await codex.call('recall_bind', { taskId: 'a' })
    const index = await codex.call('recall_semantic_index', {
      evidenceIds: [semanticResource.evidenceId, keywordResource.evidenceId],
    })
    assert.equal(index.indexed, 2)
    const semantic = await codex.call('recall_search', { query: 'token', mode: 'semantic' })
    assert.equal(semantic.results[0].evidenceId, semanticResource.evidenceId)
    const hybrid = await codex.call('recall_search', { query: 'token', mode: 'hybrid' })
    assert.ok(hybrid.results.some(hit => hit.evidenceId === semanticResource.evidenceId))
    assert.ok(hybrid.results.some(hit => hit.evidenceId === keywordResource.evidenceId))
    const keyword = await codex.call('recall_search', { query: 'token' })
    assert.equal(keyword.mode, undefined)
    assert.ok(keyword.results.some(hit => hit.evidenceId === keywordResource.evidenceId))
    await assert.rejects(codex.call('recall_search', { query: 'token', tutorialOnly: true, mode: 'semantic' }),
      /tutorialOnly/)
    const saved = await codex.call('recall_save', {
      expectedRevisionId: null, requestId: 'codex-stage8-save',
      draft: { ...draft, evidenceIds: [semanticResource.evidenceId] },
    })
    const before = await codex.call('recall_handoff_status')
    assert.equal(before.capabilities.autoHandoff, false)
    await codex.call('recall_handoff', {
      expectedRevisionId: saved.revisionId, requestId: 'codex-stage8-handoff',
    })
    const after = await codex.call('recall_handoff_status')
    assert.equal(after.latest.status, 'completed')
  } finally { codex.close() }

  const other = await mcpClient(serverEntry, project, env)
  try {
    await other.call('recall_bind', { taskId: 'b' })
    assert.equal((await other.call('recall_search', { query: 'token', mode: 'semantic' })).results.length, 0)
  } finally { other.close() }
})

test('DSH on-save auto handoff is default-off, records failures and retries', async t => {
  const { root, project, data, store } = workspace(t)
  const session = { id: 'dsh-auto-session', header: { id: 'dsh-auto-session', cwd: project } }
  const binding = store.bind({ host: 'dsh-auto-host', session: session.id, project: 'p', task: 'a' })
  const events = []
  let flush = true
  const ctx = {
    sessions: { get: id => id === session.id ? session : undefined, async flush() { return flush } },
    sessionQuery: {
      async observeSession() {
        return {
          source: 'live', header: session.header, events: structuredClone(events),
          cursor: events.length - 1, inheritedEventCount: 0, [Symbol.dispose]() {},
        }
      },
    },
    sessionPersistence: { open() {} },
  }
  const workflow = new Workflow(ctx, store, undefined, 'dsh-auto-host')
  const exec = { agent: { session } }
  const append = text => { events.push({ seq: events.length, type: 'tool/result', data: { message: { content: [{ type: 'text', text }] } } }) }

  append('first tool output')
  let saved = await workflow.save({ requestId: 'auto-save-1', expectedRevisionId: null, draft }, exec)
  assert.equal(saved.autoHandoff, undefined)
  assert.equal(store.latestHandoffAttempt(binding), undefined)

  const env = { SESSIONRECALL_HANDOFF_TRIGGER: 'on-save', SESSIONRECALL_HANDOFF_BUDGET_EVENTS: '10' }
  append('second tool output')
  saved = await withEnv(env, () => workflow.save({ requestId: 'auto-save-2', expectedRevisionId: saved.revisionId, draft }, exec))
  assert.equal(saved.autoHandoff.status, 'completed')
  assert.equal(store.latestHandoffAttempt(binding).status, 'completed')
  assert.equal(store.watermark(binding.host, binding.session), 2)

  flush = false
  append('third tool output')
  saved = await withEnv(env, () => workflow.save({ requestId: 'auto-save-3', expectedRevisionId: saved.revisionId, draft }, exec))
  assert.equal(saved.autoHandoff.status, 'failed')
  assert.equal(store.latestHandoffAttempt(binding).status, 'failed')
  assert.equal(store.latestHandoffAttempt(binding).recoverable, 1)

  flush = true
  append('fourth tool output')
  saved = await withEnv(env, () => workflow.save({ requestId: 'auto-save-4', expectedRevisionId: saved.revisionId, draft }, exec))
  assert.equal(saved.autoHandoff.status, 'completed')
  assert.equal(store.latestHandoffAttempt(binding).status, 'completed')
  assert.equal(store.watermark(binding.host, binding.session), 4)
})

test('dispatch failure fallback survives a new store instance and backup round-trip', async t => {
  const { root, project, data, store } = workspace(t)
  const binding = store.bind({ host: 'h', session: 's', project: 'p', task: 'a' })
  const batch = store.createDispatches('p', 'stage8-dispatch', [
    { task: 'a', role: 'impl', model: 'model-a', fallbackModel: 'model-b' },
    { task: 'b', role: 'review', model: 'model-c' },
  ], 'operator')
  const first = batch.dispatches[0].dispatchId
  store.updateDispatch('p', first, 'queued', 'running')
  store.updateDispatch('p', first, 'running', 'failed', null, 'unavailable')
  store.applyDispatchFallback('p', first)

  const fresh = new MemoryStore(data)
  try {
    const listed = fresh.listDispatches('p', { task: 'a' })
    assert.equal(listed.summary.queued, 1)
    assert.equal(listed.items[0].model, 'model-b')
    assert.equal(fresh.listDispatches('p', { task: 'b' }).total, 1)
  } finally { fresh.close() }

  const resumeSession = { id: 'stage8-resume-session', header: { id: 'stage8-resume-session', cwd: project } }
  store.bind({ host: 'stage8-new-host', session: resumeSession.id, project: 'p', task: 'a' })
  const resumeWorkflow = new Workflow({
    sessions: { get: id => id === resumeSession.id ? resumeSession : undefined, async flush() { return true } },
    sessionQuery: { async observeSession() { throw new Error('not used') } },
    sessionPersistence: { open() {} },
  }, store, undefined, 'stage8-new-host')
  const resumed = await resumeWorkflow.resume({ taskId: 'a' }, { agent: { session: resumeSession } })
  assert.equal(resumed.taskId, 'a')

  const resource = store.addResource('p', 'a', 'backup', 'backup body')
  store.indexSemantic(binding, [resource.evidenceId], [[1, 0]], 'mock@local')
  assert.throws(() => store.proposeRelations({ project: 'p', task: 'a' }, 'backup-relation', [{
    source: resource.evidenceId, target: resource.evidenceId, type: 'related_to',
    reason: 'self invalid', citations: [{ evidenceId: resource.evidenceId, quote: 'backup' }],
  }], { proposer: 'operator' }), /same evidence/)
  store.beginHandoffAttempt(binding, 'backup-handoff', 'rev-1')
  store.recordHandoffFailure(binding, 'backup-handoff', 'rev-1', 0, 'recorded', true)

  const backupPath = join(root, 'backup.jsonl')
  exportBackup(store, backupPath)
  const text = readFileSync(backupPath, 'utf8')
  assert.equal(text.includes('"table":"embeddings"'), false)
  const restoredDir = join(root, 'restored')
  const restored = new MemoryStore(restoredDir)
  try {
    importBackup(restored, backupPath)
    assert.equal(restored.one('PRAGMA user_version').user_version, 6)
    assert.equal(restored.listDispatches('p').total, 2)
    assert.equal(restored.latestHandoffAttempt({ project: 'p', task: 'a' }).status, 'failed')
    assert.equal(restored.semanticSearch(binding, [1, 0], 'mock@local', 5).results.length, 0)
  } finally { restored.close() }

  const lines = readFileSync(backupPath, 'utf8').trimEnd().split('\n')
  lines.pop()
  const header = JSON.parse(lines.shift())
  header.schemaVersion = 5
  const rows = lines.map(line => JSON.parse(line))
    .filter(row => row.table !== 'task_dispatches' && row.table !== 'dispatch_batches')
  const payload = [canonical(header), ...rows.map(row => canonical(row))].join('\n') + '\n'
  const v5Path = join(root, 'backup-v5.jsonl')
  writeFileSync(v5Path, payload + canonical({ rows: rows.length, sha256: sha256(payload) }) + '\n')
  const v5Store = new MemoryStore(join(root, 'restored-v5'))
  try {
    importBackup(v5Store, v5Path)
    assert.equal(v5Store.one('PRAGMA user_version').user_version, 6)
    assert.equal(v5Store.listDispatches('p').total, 0)
    assert.equal(v5Store.latestHandoffAttempt({ project: 'p', task: 'a' }).status, 'failed')
  } finally { v5Store.close() }
})