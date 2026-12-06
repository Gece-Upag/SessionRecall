import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { schemaV2 } from '../dist/storage/schema.js'
import { legacyBatchDigest } from '../dist/storage/legacy.js'
import { MemoryStore } from '../dist/storage/store.js'
import { Workflow } from '../dist/dsh-adapter/workflow.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const admin = join(repo, 'dist', 'admin.js')
const buildCodex = join(repo, 'scripts', 'build-codex-plugin.mjs')
const draft = {
  objective: 'Legacy import host read', done: 'Read imported evidence', decisions: '', identifiers: '',
  next: 'Cite the imported resource', lessons: '', gaps: '',
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-legacy-'))
  const project = join(root, 'project')
  const data = join(root, 'memory')
  mkdirSync(project, { recursive: true })
  mkdirSync(data, { recursive: true })
  t.after(() => {
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  return { root, project, data }
}

function cliEnv(data) {
  const env = { ...process.env }
  delete env.SESSIONRECALL_DATA_DIR
  if (data !== undefined) env.SESSIONRECALL_DATA_DIR = data
  return env
}

function runCli(args, env, cwd = repo) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [admin, ...args], {
      cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = '', settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ code: -1, stdout, stderr: stderr + '\n[cli timeout]' })
    }, 60000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => finish({ code: -1, stdout, stderr: stderr + '\n' + error.message }))
    // 'close' fires only after stdout/stderr are fully flushed; 'exit' can race.
    child.on('close', code => finish({ code: code ?? -1, stdout, stderr }))
  })
}

async function cliJson(args, env) {
  const result = await runCli(args, env)
  assert.equal(result.code, 0,
    `CLI failed (exit ${result.code})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    assert.fail(`Invalid CLI JSON (${error.message})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  }
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2))
  return path
}

function readOnly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true })
}

function legacyV2(t, root) {
  const directory = join(root, 'legacy-v2')
  mkdirSync(directory, { recursive: true })
  const database = new DatabaseSync(join(directory, 'memory.sqlite'))
  try {
    database.exec('PRAGMA foreign_keys=ON')
    database.exec(schemaV2)
    database.exec('PRAGMA user_version=2')
    database.prepare('INSERT INTO projects(id,root) VALUES(?,?)').run('legacy', join(root, 'legacy-project'))
    database.prepare('INSERT INTO tasks(project,id,current_revision) VALUES(?,?,?)').run('legacy', 'old', null)
    database.prepare('INSERT INTO bindings(host,session,project,task) VALUES(?,?,?,?)').run('h', 's', 'legacy', 'old')
    database.prepare(`INSERT INTO resources(id,project,task,label,body,created,parent,withdrawn_at,withdrawn_by,
      writer,source_session,source_evidence_id,possible_duplicate_of) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('resource:old', 'legacy', 'old', 'Old resource', 'legacy v2 duplicate body',
        '2026-01-01T00:00:00.000Z', null, null, null, 'old-op', null, null, null)
  } finally {
    database.close()
  }
  return directory
}

function v2Batch(root, selectionPath, batchPath, dataDir) {
  return runCli(['legacy-resource-plan', selectionPath, batchPath], cliEnv(dataDir)).then(result => {
    assert.equal(result.code, 0, result.stderr)
    return JSON.parse(readFileSync(batchPath, 'utf8'))
  })
}

test('plan is read-only on a v2 store and refuses a missing data directory', async t => {
  const { root } = workspace(t)
  const directory = legacyV2(t, root)
  const source = join(root, 'legacy.md')
  writeFileSync(source, 'alpha line\r\nlegacy v2 duplicate body\r\nomega line')
  const selection = writeJson(join(root, 'selection.json'), {
    projectId: 'legacy', taskId: 'old',
    sources: [{ path: source, label: '旧导出', segments: [{ startLine: 2, endLine: 2 }] }],
  })
  const batchPath = join(root, 'batch.json')
  const batch = await v2Batch(root, selection, batchPath, directory)
  assert.equal(batch.format, 'sessionrecall-legacy-batch')
  assert.equal(batch.sources[0].segments[0].preview.firstLine, 'legacy v2 duplicate body')
  assert.equal(batch.sources[0].segments[0].duplicateOf, 'resource:old')
  const check = readOnly(join(directory, 'memory.sqlite'))
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2)
    assert.equal(check.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='relations'").get().count, 0)
  } finally { check.close() }

  const missing = await runCli(['legacy-resource-plan', selection, join(root, 'never.json')], cliEnv())
  assert.notEqual(missing.code, 0)
  assert.match(missing.stderr, /explicit absolute SESSIONRECALL_DATA_DIR/)
  assert.equal(existsSync(join(root, 'never.json')), false)

  const relative = await runCli(['legacy-resource-plan', selection, join(root, 'never.json')],
    { ...cliEnv(), SESSIONRECALL_DATA_DIR: 'relative/path' })
  assert.notEqual(relative.code, 0)
  assert.match(relative.stderr, /must be absolute/)
})

test('plan creates batches exclusively and never overwrites sources or selections', async t => {
  const { root, project, data } = workspace(t)
  await cliJson(['project-add', 'p', project], cliEnv(data))
  await cliJson(['task-add', 'p', 't1'], cliEnv(data))
  const source = join(root, 'source.md')
  writeFileSync(source, 'line one\nline two')
  const selectionPath = join(root, 'selection.json')
  writeFileSync(selectionPath, JSON.stringify({
    projectId: 'p', taskId: 't1',
    sources: [{ path: source, label: 'S', segments: [{ startLine: 1, endLine: 1 }] }],
  }))
  const existing = join(root, 'batch.json')
  writeFileSync(existing, 'keep me')
  const refused = await runCli(['legacy-resource-plan', selectionPath, existing], cliEnv(data))
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /already exists/)
  assert.equal(readFileSync(existing, 'utf8'), 'keep me')

  const sameAsSelection = await runCli(['legacy-resource-plan', selectionPath, selectionPath], cliEnv(data))
  assert.notEqual(sameAsSelection.code, 0)
  assert.match(sameAsSelection.stderr, /must not overwrite the selection/)

  const sameAsSource = await runCli(['legacy-resource-plan', selectionPath, source], cliEnv(data))
  assert.notEqual(sameAsSource.code, 0)
  assert.match(sameAsSource.stderr, /must not overwrite a source/)
  assert.equal(readFileSync(source, 'utf8'), 'line one\nline two')
})

test('apply preserves exact bytes, metadata provenance and receipt retries', async t => {
  const { root, project, data } = workspace(t)
  await cliJson(['project-add', 'p', project], cliEnv(data))
  await cliJson(['task-add', 'p', 't1'], cliEnv(data))
  const source = join(root, 'source.md')
  const body = '\uFEFFline one\r\nline two 蓝鲸 🐋 \uFEFFinside\r\nline three'
  writeFileSync(source, body)
  const selectionPath = writeJson(join(root, 'selection.json'), {
    projectId: 'p', taskId: 't1',
    sources: [{
      path: source, label: '导出 A', session: 'session-legacy-1',
      segments: [{ startLine: 1, endLine: 2, eventStart: 7, eventEnd: 9 }],
    }],
  })
  const batchPath = join(root, 'batch.json')
  const batch = await v2Batch(root, selectionPath, batchPath, data)
  assert.equal(batch.sources[0].bomStripped, true)
  assert.equal(batch.sources[0].lineCount, 3)
  assert.equal(batch.sources[0].segments[0].label, '导出 A · L1-L2')
  assert.equal(batch.sources[0].segments[0].bytes, Buffer.byteLength('line one\r\nline two 蓝鲸 🐋 \uFEFFinside'))

  const applied = await cliJson(['legacy-resource-apply', batchPath], cliEnv(data))
  assert.equal(applied.alreadyImported, false)
  assert.equal(applied.resources.length, 1)
  const resourceId = applied.resources[0].resourceId
  assert.match(resourceId, /^resource:/)

  const check = new DatabaseSync(join(data, 'memory.sqlite'))
  let row
  try {
    row = check.prepare('SELECT * FROM resources WHERE id=?').get(resourceId)
  } finally { check.close() }
  assert.equal(row.body, 'line one\r\nline two 蓝鲸 🐋 \uFEFFinside')
  assert.equal(row.writer, userInfo().username)
  assert.equal(row.source_session, 'session-legacy-1')
  assert.match(row.source_evidence_id,
    /^legacy:[0-9a-f]{64}:L1-L2:[0-9a-f]{64}:session=session-legacy-1:event=7-9$/)
  assert.equal(row.label.includes(root), false)
  assert.equal(row.source_evidence_id.includes(root), false)

  const sourceDigest = batch.sources[0].sha256
  const segmentDigest = batch.sources[0].segments[0].sha256
  assert.equal(applied.resources[0].sourceSha256, sourceDigest)
  assert.equal(applied.resources[0].segmentSha256, segmentDigest)

  rmSync(source)
  const retry = await cliJson(['legacy-resource-apply', batchPath], cliEnv(data))
  assert.equal(retry.alreadyImported, true)
  assert.equal(retry.resources[0].resourceId, resourceId)
  const count = readOnly(join(data, 'memory.sqlite'))
  try {
    assert.equal(count.prepare('SELECT count(*) AS count FROM resources').get().count, 1)
  } finally { count.close() }
})

test('concurrent apply retries insert one resource and return one ID', async t => {
  const { root, project, data } = workspace(t)
  await cliJson(['project-add', 'p', project], cliEnv(data))
  await cliJson(['task-add', 'p', 't1'], cliEnv(data))
  const source = join(root, 'source.md')
  writeFileSync(source, 'concurrent only line')
  const selectionPath = writeJson(join(root, 'selection.json'), {
    projectId: 'p', taskId: 't1',
    sources: [{ path: source, label: '并发', segments: [{ startLine: 1, endLine: 1 }] }],
  })
  const batchPath = join(root, 'batch.json')
  await v2Batch(root, selectionPath, batchPath, data)
  const [first, second] = await Promise.all([
    cliJson(['legacy-resource-apply', batchPath], cliEnv(data)),
    cliJson(['legacy-resource-apply', batchPath], cliEnv(data)),
  ])
  assert.equal(first.resources[0].resourceId, second.resources[0].resourceId)
  assert.equal([first.alreadyImported, second.alreadyImported].sort().join(','), 'false,true')
  const check = readOnly(join(data, 'memory.sqlite'))
  try {
    assert.equal(check.prepare('SELECT count(*) AS count FROM resources').get().count, 1)
  } finally { check.close() }
})

test('apply rejects source changes, preview tampering and leaves no partial rows', async t => {
  const { root, project, data } = workspace(t)
  await cliJson(['project-add', 'p', project], cliEnv(data))
  await cliJson(['task-add', 'p', 't1'], cliEnv(data))
  const source = join(root, 'source.md')
  writeFileSync(source, 'line one\nline two\nline three')
  const selectionPath = writeJson(join(root, 'selection.json'), {
    projectId: 'p', taskId: 't1',
    sources: [{ path: source, label: '变更', segments: [{ startLine: 1, endLine: 2 }, { startLine: 3, endLine: 3 }] }],
  })
  const batchPath = join(root, 'batch.json')
  const batch = await v2Batch(root, selectionPath, batchPath, data)
  writeFileSync(source, 'line one\nline two CHANGED\nline three')
  const changed = await runCli(['legacy-resource-apply', batchPath], cliEnv(data))
  assert.notEqual(changed.code, 0)
  assert.match(changed.stderr, /changed since review/)

  const freshBatchPath = join(root, 'batch-fresh.json')
  writeFileSync(source, 'line one\nline two\nline three')
  await v2Batch(root, selectionPath, freshBatchPath, data)
  const tampered = JSON.parse(readFileSync(freshBatchPath, 'utf8'))
  tampered.sources[0].segments[0].preview.lastLine = 'tampered preview'
  tampered.batchSha256 = legacyBatchDigest(tampered)
  writeFileSync(freshBatchPath, JSON.stringify(tampered, null, 2))
  const previewChange = await runCli(['legacy-resource-apply', freshBatchPath], cliEnv(data))
  assert.notEqual(previewChange.code, 0)
  assert.match(previewChange.stderr, /preview changed/)

  const digestTampered = JSON.parse(readFileSync(freshBatchPath, 'utf8'))
  digestTampered.sources[0].label = 'tampered source label'
  writeFileSync(freshBatchPath, JSON.stringify(digestTampered, null, 2))
  const digestChange = await runCli(['legacy-resource-apply', freshBatchPath], cliEnv(data))
  assert.notEqual(digestChange.code, 0)
  assert.match(digestChange.stderr, /Batch digest does not match/)

  const check = readOnly(join(data, 'memory.sqlite'))
  try {
    assert.equal(check.prepare('SELECT count(*) AS count FROM resources').get().count, 0)
    assert.equal(check.prepare('SELECT count(*) AS count FROM receipts').get().count, 0)
  } finally { check.close() }
})

test('a failed insert rolls back the whole transaction and its receipt', async t => {
  const { root, project, data } = workspace(t)
  await cliJson(['project-add', 'p', project], cliEnv(data))
  await cliJson(['task-add', 'p', 't1'], cliEnv(data))
  const store = new MemoryStore(data)
  try {
    const scope = { project: 'p', task: 't1' }
    const item = {
      label: 'Atomic item', body: 'valid body', writer: 'operator',
      sourceSession: null, sourceEvidenceId: 'legacy:' + 'a'.repeat(64) + ':L1-L1:' + 'b'.repeat(64),
      sourceSha256: 'a'.repeat(64), segmentSha256: 'b'.repeat(64),
      startLine: 1, endLine: 1, eventStart: null, eventEnd: null,
    }
    assert.throws(() => store.importLegacyResources(scope, [item, { ...item, body: 'bad\0body' }], {
      binding: scope, operation: 'legacy-resource-import', requestId: 'c'.repeat(64), input: { test: 1 },
    }, 'c'.repeat(64)), /non-empty text/)
    assert.equal(store.one('SELECT count(*) AS count FROM resources').count, 0)
    assert.equal(store.one('SELECT count(*) AS count FROM receipts').count, 0)
  } finally {
    store.close()
  }
})

test('apply refuses to migrate an old store and leaves its version unchanged', async t => {
  const { root } = workspace(t)
  const directory = legacyV2(t, root)
  const source = join(root, 'old.md')
  writeFileSync(source, 'old line one\nold line two')
  const selectionPath = writeJson(join(root, 'selection.json'), {
    projectId: 'legacy', taskId: 'old',
    sources: [{ path: source, label: '旧库', segments: [{ startLine: 1, endLine: 1 }] }],
  })
  const batchPath = join(root, 'batch.json')
  await v2Batch(root, selectionPath, batchPath, directory)
  const refused = await runCli(['legacy-resource-apply', batchPath], cliEnv(directory))
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /requires schema v6/)
  const check = readOnly(join(directory, 'memory.sqlite'))
  try {
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2)
    assert.equal(check.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='relations'").get().count, 0)
    assert.equal(check.prepare('SELECT count(*) AS count FROM resources').get().count, 1)
  } finally { check.close() }
})

test('imported resources are isolated per task and readable from both hosts', async t => {
  const { root, project, data } = workspace(t)
  await cliJson(['project-add', 'p', project], cliEnv(data))
  await cliJson(['task-add', 'p', 'a'], cliEnv(data))
  await cliJson(['task-add', 'p', 'b'], cliEnv(data))
  const source = join(root, 'mixed-chat.md')
  writeFileSync(source, [
    'user: legacy mixed alpha topic', 'assistant: answer for alpha', 'user: legacy mixed beta topic',
  ].join('\n'))
  const selectionPath = writeJson(join(root, 'selection.json'), {
    projectId: 'p', taskId: 'a',
    sources: [{ path: source, label: '混聊 A', segments: [{ startLine: 1, endLine: 2 }] }],
  })
  const batchPath = join(root, 'batch.json')
  await v2Batch(root, selectionPath, batchPath, data)
  const applied = await cliJson(['legacy-resource-apply', batchPath], cliEnv(data))
  const resourceId = applied.resources[0].resourceId

  const marketplace = join(root, 'marketplace')
  const build = spawnSync(process.execPath, [buildCodex, '--out', marketplace], {
    cwd: repo, encoding: 'utf8', timeout: 120000,
  })
  assert.equal(build.status, 0, build.stderr)
  const serverEntry = join(marketplace, 'plugins', 'sessionrecall', 'runtime', 'server.js')

  async function codexClient(task) {
    const child = spawn(process.execPath, [serverEntry], {
      cwd: project,
      env: { ...cliEnv(data), SESSIONRECALL_DATA_DIR: data },
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const pending = new Map()
    let nextId = 1
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    const rejectPending = error => {
      for (const entry of pending.values()) entry.reject(error)
      pending.clear()
    }
    child.on('error', rejectPending)
    child.on('close', () => rejectPending(new Error(`codex MCP server closed\n${stderr.slice(-1000)}`)))
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line)
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    })
    const request = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`codex MCP request timed out: ${method}\n${stderr.slice(-1000)}`))
      }, 60000)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    const call = async (name, args = {}) => {
      const result = await request('tools/call', { name, arguments: args })
      const text = result.content?.[0]?.text
      if (result.isError) throw new Error(text)
      return JSON.parse(text)
    }
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-test', version: '1' } })
    await call('recall_bind', { taskId: task })
    return {
      call,
      close: () => new Promise(resolve => {
        if (child.exitCode !== null) { resolve(); return }
        const timer = setTimeout(() => { child.kill(); resolve() }, 3000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
        child.kill()
      }),
    }
  }

  const codex = await codexClient('a')
  let codexRevision
  try {
    const hits = await codex.call('recall_search', { query: 'legacy mixed alpha' })
    assert.equal(hits.results.length, 1, JSON.stringify(hits))
    assert.equal(hits.results[0].evidenceId, resourceId, JSON.stringify(hits))
    const read = await codex.call('recall_read', { evidenceId: resourceId, layer: 'L2' })
    assert.equal(read.text, 'user: legacy mixed alpha topic\nassistant: answer for alpha')
    const saved = await codex.call('recall_save', {
      expectedRevisionId: null, requestId: 'legacy-codex-save',
      draft: { ...draft, evidenceIds: [resourceId] },
    })
    codexRevision = saved.revisionId
  } finally { await codex.close() }

  const hostile = await codexClient('b')
  try {
    assert.equal((await hostile.call('recall_search', { query: 'legacy mixed alpha' })).results.length, 0)
    assert.equal((await hostile.call('recall_search', { query: 'legacy mixed beta' })).results.length, 0)
    await assert.rejects(hostile.call('recall_read', { evidenceId: resourceId }), /unavailable/)
  } finally { await hostile.close() }

  const session = { id: 'dsh-legacy-session', header: { id: 'dsh-legacy-session', cwd: project } }
  const store = new MemoryStore(data)
  const workflow = new Workflow({
    sessions: { get: id => id === session.id ? session : undefined, async flush() { return true } },
    sessionQuery: { async observeSession() { throw new Error('not used') }, async filterEvents() { return [] } },
    sessionPersistence: { open() {} },
  }, store, undefined, 'dsh-legacy-host')
  try {
    store.bind({ host: 'dsh-legacy-host', session: session.id, project: 'p', task: 'a' })
    const exec = { agent: { session } }
    const search = await workflow.search({ query: 'legacy mixed alpha', sourceType: 'resource' }, exec)
    assert.equal(search.results.length, 1, JSON.stringify(search))
    assert.equal(search.results[0].evidenceId, resourceId, JSON.stringify(search))
    const read = await workflow.read({ evidenceId: resourceId, layer: 'L2' }, exec)
    assert.equal(read.text, 'user: legacy mixed alpha topic\nassistant: answer for alpha')
    const state = store.task('p', 'a')
    assert.equal(state.current_revision, codexRevision)
    const saved = await workflow.save({
      expectedRevisionId: codexRevision, requestId: 'legacy-dsh-save',
      draft: { ...draft, evidenceIds: [resourceId] },
    }, exec)
    assert.equal(saved.parentRevisionId, codexRevision)
  } finally {
    store.close()
  }
})