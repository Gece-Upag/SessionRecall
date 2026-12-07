import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { eventId, sha256 } from '../dist/core/model.js'
import { schema, schemaV1, schemaV2, schemaV3, schemaV4, schemaV5 } from '../dist/storage/schema.js'
import { MemoryStore } from '../dist/storage/store.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const serverEntry = join(repo, 'dist', 'management', 'server.js')
const token = 'M'.repeat(43)
const versions = [
  [1, schemaV1], [2, schemaV2], [3, schemaV3], [4, schemaV4], [5, schemaV5], [6, schema],
]

/** One cleanup registry so servers always stop before their temp directories go away. */
function harness(t) {
  const cleanups = []
  t.after(async () => {
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch { /* best effort */ }
    }
  })
  return {
    cleanup: fn => cleanups.push(fn),
    temp(name) {
      const root = mkdtempSync(join(tmpdir(), `sessionrecall-management-${name}-`))
      const owned = realpathSync(root)
      assert.equal(dirname(owned), realpathSync(tmpdir()))
      cleanups.push(() => rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
      return owned
    },
    track(child) {
      cleanups.push(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return
        child.kill()
        await Promise.race([
          new Promise(resolve => child.once('exit', resolve)),
          new Promise(resolve => setTimeout(resolve, 3000)),
        ])
      })
      return child
    },
  }
}

async function startServer(h, database, launchToken = token) {
  const child = h.track(spawn(process.execPath, [
    serverEntry, '--database', database, '--port', '0', '--token', launchToken,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }))
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const lines = createInterface({ input: child.stdout })
  h.cleanup(() => lines.close())
  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('management server start timed out: ' + stderr)), 10_000)
    lines.once('line', line => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(line))
      } catch {
        reject(new Error('management server printed an unexpected line: ' + line))
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`management server exited with ${code}: ${stderr}`))
    })
  })
  return { child, info, token: launchToken, baseUrl: `http://127.0.0.1:${info.port}`, stderr: () => stderr }
}

function rawRequest(baseUrl, path, options = {}) {
  const url = new URL(baseUrl + path)
  const headers = { ...(options.headers || {}) }
  if (options.body !== undefined && headers['Content-Type'] === undefined) {
    headers['Content-Type'] = 'application/json'
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: options.method ?? 'GET',
      headers,
      timeout: 10_000,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body
        try { body = JSON.parse(text) } catch { body = text }
        resolve({ status: response.statusCode, headers: response.headers, body, text })
      })
    })
    request.on('timeout', () => { request.destroy(new Error('request timed out')) })
    request.on('error', reject)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

function browserHeaders(server, overrides = {}) {
  return {
    Host: `127.0.0.1:${server.info.port}`,
    Origin: `http://127.0.0.1:${server.info.port}`,
    'X-SessionRecall-Token': server.token,
    ...overrides,
  }
}

async function getJson(server, path, overrides = {}) {
  const response = await rawRequest(server.baseUrl, path, { headers: browserHeaders(server, overrides) })
  return response
}

async function postJson(server, path, payload, overrides = {}) {
  return rawRequest(server.baseUrl, path, {
    method: 'POST',
    headers: browserHeaders(server, overrides),
    body: JSON.stringify(payload),
  })
}

function draft(objective, next, extra = {}) {
  return {
    objective, done: 'done work', decisions: 'decisions', identifiers: 'ids',
    next, lessons: 'lessons', gaps: 'gaps', ...extra,
  }
}

function simpleWorkspace(h, name = 'workspace') {
  const root = h.temp(name)
  const project = join(root, 'project')
  mkdirSync(project)
  const data = join(root, 'memory')
  const store = new MemoryStore(data)
  store.registerProject('p', project)
  store.addTask('p', 't1')
  store.close()
  return { root, project, data, database: join(data, 'memory.sqlite') }
}

function fullWorkspace(h) {
  const root = h.temp('full')
  const project = join(root, 'project')
  const other = join(root, 'other')
  mkdirSync(project)
  mkdirSync(other)
  const store = new MemoryStore(join(root, 'memory'))
  store.registerProject('p', project)
  store.registerProject('q', other)
  store.addTask('p', 't1')
  store.addTask('p', 't2')
  store.addTask('q', 'x')

  const bigBody = [
    'bigresource-unique-token',
    ...Array.from({ length: 220 }, (_, index) =>
      `第${index}行 SessionRecall 完整正文 🙂 ` + 'x'.repeat(40)),
  ].join('\n')
  const shared = store.addResource('p', null, 'project shared', 'project-shared-body-ABC')
  const big = store.addResource('p', 't1', 'big resource', bigBody)
  const taskTwo = store.addResource('p', 't2', 'task two resource', 'task-two-secret-xyz')
  const otherResource = store.addResource('q', 'x', 'q resource', 'other-project-secret-xyz')

  const bindingOne = { host: 'h1', session: 's1', project: 'p', task: 't1' }
  const bindingTwo = { host: 'h2', session: 's2', project: 'p', task: 't2' }
  const bindingOther = { host: 'h3', session: 's3', project: 'q', task: 'x' }
  store.bind(bindingOne)
  store.bind(bindingTwo)
  store.bind(bindingOther)

  const firstDraft = draft('First objective', 'First next')
  const secondDraft = draft('Second objective changed', 'Second next changed')
  const firstRevision = store.save(bindingOne, null, firstDraft, {
    binding: { project: 'p', task: 't1' }, operation: 'save', requestId: 'fixture-rev-1', input: firstDraft,
  })
  const secondRevision = store.save(bindingOne, firstRevision.revisionId, secondDraft, {
    binding: { project: 'p', task: 't1' }, operation: 'save', requestId: 'fixture-rev-2', input: secondDraft,
  })
  const otherDraft = draft('Other task objective', 'Other next')
  const otherRevision = store.save(bindingTwo, null, otherDraft, {
    binding: { project: 'p', task: 't2' }, operation: 'save', requestId: 'fixture-rev-other', input: otherDraft,
  })

  const original = 'original external text 🙂 ' + 'o'.repeat(2500)
  const preview = 'preview body one'
  const oneEvent = eventId('h1', 's1', 0)
  const twoEvent = eventId('h2', 's2', 0)
  const otherEvent = eventId('h3', 's3', 0)
  const insertEvent = (id, host, session, body, searchable, eventOriginal, completeness) => {
    store.run(`INSERT INTO events(id,host,session,seq,type,observed_at,inherited,body,digest,original,completeness,searchable)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, host, session, 0, 'tool/result', '2026-01-01T00:00:00.000Z', 0, body, sha256(body),
    eventOriginal, completeness, searchable)
  }
  insertEvent(oneEvent, 'h1', 's1', preview, preview, original, 'external-original')
  insertEvent(twoEvent, 'h2', 's2', 'task two event secret-xyz', 'task two event secret-xyz', null, 'inline')
  insertEvent(otherEvent, 'h3', 's3', 'other project event secret-xyz', 'other project event secret-xyz', null, 'inline')

  store.run(`INSERT INTO handoffs(id,project,task,revision,host,session,end_seq,evidence_ids,created)
    VALUES(?,?,?,?,?,?,?,?,?)`,
  'handoff:fixture', 'p', 't1', secondRevision.revisionId, 'h1', 's1', 1,
  JSON.stringify([oneEvent]), '2026-01-03T00:00:00.000Z')
  store.run(`INSERT INTO handoff_attempts(
      project,task,request_id,expected_revision,revision,host,session,phase,status,cut,recoverable,
      error,handoff_id,updated
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  'p', 't1', 'fixture-handoff-request', secondRevision.revisionId, secondRevision.revisionId,
  'h1', 's1', 'completed', 'completed', 1, 0, null, 'handoff:fixture', '2026-01-03T00:00:00.000Z')

  const ruleOne = store.propose('global', null, 'global rule line one\nshared line', null)
  const ruleRevisionOne = store.approve(ruleOne.proposalId, ruleOne.sha256, 'fixture-approver')
  const ruleTwo = store.propose('global', ruleRevisionOne.revisionId, 'global rule line one\nchanged line two', null)
  const ruleRevisionTwo = store.approve(ruleTwo.proposalId, ruleTwo.sha256, 'fixture-approver')
  const projectRule = store.propose('project:p', null, 'project p rule body', null)
  const projectRuleRevision = store.approve(projectRule.proposalId, projectRule.sha256, 'fixture-approver')
  const otherRule = store.propose('project:q', null, 'project q rule body', null)
  store.approve(otherRule.proposalId, otherRule.sha256, 'fixture-approver')
  const pendingRule = store.propose('global', ruleRevisionTwo.revisionId, 'pending global rule body', null)

  const relation = store.proposeRelations({ project: 'p', task: 't1' }, 'fixture-relation', [{
    source: big.evidenceId,
    target: 'revision:' + secondRevision.revisionId,
    type: 'implements',
    reason: 'fixture relation reason',
    citations: [{ evidenceId: big.evidenceId, quote: 'bigresource-unique-token' }],
  }], { proposer: 'agent:fixture', sourceSession: 's1' })
  const otherDraftTwo = draft('Other project objective', 'Other project next')
  const otherRevisionTwo = store.save(bindingOther, null, otherDraftTwo, {
    binding: { project: 'q', task: 'x' }, operation: 'save', requestId: 'fixture-rev-q', input: otherDraftTwo,
  })
  const otherRelation = store.proposeRelations({ project: 'q', task: 'x' }, 'fixture-relation-q', [{
    source: otherResource.evidenceId,
    target: 'revision:' + otherRevisionTwo.revisionId,
    type: 'related_to',
    reason: 'other relation',
    citations: [{ evidenceId: otherResource.evidenceId, quote: 'other-project-secret-xyz' }],
  }], { proposer: 'agent:fixture', sourceSession: 's3' })
  store.close()

  return {
    root, project, database: join(root, 'memory', 'memory.sqlite'),
    bigBody, big, shared, taskTwo, otherResource,
    bindingOne, bindingTwo, bindingOther,
    firstRevision, secondRevision, otherRevision,
    oneEvent, twoEvent, otherEvent, original, preview,
    ruleRevisionOne, ruleRevisionTwo, projectRuleRevision, pendingRule,
    relation, otherRelation,
  }
}

function createVersionDatabase(h, version, ddl) {
  const root = h.temp('v' + version)
  const directory = join(root, 'memory')
  mkdirSync(directory)
  const databasePath = join(directory, 'memory.sqlite')
  const database = new DatabaseSync(databasePath)
  database.exec(ddl)
  database.exec(`PRAGMA user_version=${version}`)
  database.prepare('INSERT INTO projects(id,root,current_revision) VALUES(?,?,?)')
    .run('p', join(root, 'project'), null)
  database.prepare('INSERT INTO tasks(project,id,current_revision) VALUES(?,?,?)').run('p', 't1', null)
  database.prepare('INSERT INTO resources(id,project,task,label,body,created) VALUES(?,?,?,?,?,?)')
    .run('resource:legacy', 'p', 't1', 'legacy resource', 'legacy body v' + version, '2026-01-01T00:00:00.000Z')
  database.prepare('INSERT INTO rule_proposals(id,scope,expected,body,digest,source_session,created) VALUES(?,?,?,?,?,?,?)')
    .run('proposal:legacy', 'global', null, 'legacy rule body', sha256('legacy rule body'), null,
      '2026-01-01T00:00:00.000Z')
  database.close()
  return { root, databasePath }
}

function readVersion(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return Number(database.prepare('PRAGMA user_version').get().user_version)
  } finally {
    database.close()
  }
}

function tableNames(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map(row => row.name)
  } finally {
    database.close()
  }
}

test('management rejects missing, invalid and non-store database paths without creating anything', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-management-paths-'))
  const owned = realpathSync(root)
  assert.equal(dirname(owned), realpathSync(tmpdir()))
  try {
    const run = args => spawnSync(process.execPath, [serverEntry, ...args], { encoding: 'utf8', timeout: 15_000 })
    const missingArgument = run([])
    assert.equal(missingArgument.status, 1)
    assert.match(missingArgument.stderr, /--database is required/u)

    const missing = join(owned, 'missing', 'memory.sqlite')
    const missingResult = run(['--database', missing])
    assert.equal(missingResult.status, 1)
    assert.match(missingResult.stderr, /does not exist/u)
    assert.equal(existsSync(join(owned, 'missing')), false)

    const textDirectory = join(owned, 'text')
    mkdirSync(textDirectory)
    const textFile = join(textDirectory, 'memory.sqlite')
    writeFileSync(textFile, 'not a sqlite database')
    const textResult = run(['--database', textFile])
    assert.equal(textResult.status, 1)
    assert.match(textResult.stderr, /Unsupported SessionRecall schema version|not a database|missing tables/iu)
    assert.equal(readFileSync(textFile, 'utf8'), 'not a sqlite database')

    const emptyDirectory = join(owned, 'empty')
    mkdirSync(emptyDirectory)
    const emptyFile = join(emptyDirectory, 'memory.sqlite')
    new DatabaseSync(emptyFile).close()
    const emptyResult = run(['--database', emptyFile])
    assert.equal(emptyResult.status, 1)
    assert.match(emptyResult.stderr, /Unsupported SessionRecall schema version/u)
    assert.equal(existsSync(join(emptyDirectory, 'memory.sqlite-wal')), false)

    const wrongName = join(owned, 'wrong.sqlite')
    new DatabaseSync(wrongName).close()
    const wrongNameResult = run(['--database', wrongName])
    assert.equal(wrongNameResult.status, 1)
    assert.match(wrongNameResult.stderr, /must point at memory\.sqlite/u)

    const futureDirectory = join(owned, 'future')
    mkdirSync(futureDirectory)
    const futureFile = join(futureDirectory, 'memory.sqlite')
    const future = new DatabaseSync(futureFile)
    future.exec(schema)
    future.exec('PRAGMA user_version=7')
    future.close()
    const futureResult = run(['--database', futureFile])
    assert.equal(futureResult.status, 1)
    assert.match(futureResult.stderr, /Unsupported SessionRecall schema version: 7/u)
    assert.equal(readVersion(futureFile), 7)
  } finally {
    rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('MemoryStore existing-only entry never creates a database or migrates an old schema', async t => {
  const h = harness(t)
  const absent = h.temp('existing-absent')
  assert.throws(() => MemoryStore.openExistingCurrent(join(absent, 'memory.sqlite')),
    /does not exist/u)
  assert.equal(existsSync(join(absent, 'memory.sqlite')), false)

  const old = createVersionDatabase(h, 5, schemaV5)
  const beforeVersion = readVersion(old.databasePath)
  assert.equal(beforeVersion, 5)
  const beforeTables = tableNames(old.databasePath)
  const beforeBytes = sha256(readFileSync(old.databasePath).toString('base64'))
  assert.throws(() => MemoryStore.openExistingCurrent(old.databasePath),
    /Existing-only opening accepts only the current schema v6|v5/u)
  assert.equal(readVersion(old.databasePath), 5)
  assert.deepEqual(tableNames(old.databasePath), beforeTables)
  assert.equal(sha256(readFileSync(old.databasePath).toString('base64')), beforeBytes)
  assert.equal(existsSync(old.databasePath + '-wal'), false)

  const workspace = simpleWorkspace(h, 'existing-current')
  assert.throws(() => MemoryStore.openExistingCurrent(workspace.database, { dev: 1n, ino: 1n }),
    /replaced|identity/u)
  const store = MemoryStore.openExistingCurrent(workspace.database)
  try {
    const saved = store.addResource('p', 't1', 'existing current', 'existing body')
    assert.match(saved.evidenceId, /^resource:/u)
    assert.equal(store.one('PRAGMA user_version').user_version, 6)
  } finally {
    store.close()
  }

  // The ordinary constructor keeps its documented create/migrate behavior.
  const migrated = new MemoryStore(dirname(old.databasePath))
  migrated.close()
  assert.equal(readVersion(old.databasePath), 6)
})

test('management scopes projects, tasks, resources, drafts, evidence, relations and rules', async t => {
  const h = harness(t)
  const fixture = fullWorkspace(h)
  const server = await startServer(h, fixture.database)
  assert.equal(server.info.schemaVersion, 6)

  const session = await getJson(server, '/api/session')
  assert.equal(session.status, 200)
  assert.equal(session.body.database.path, realpathSync.native(fixture.database))
  assert.equal(session.body.schemaVersion, 6)
  assert.equal(session.body.writable, true)
  assert.equal(session.body.approval, 'cli-only')
  assert.deepEqual(session.body.projects.map(project => project.id), ['p', 'q'])

  const tasks = await getJson(server, '/api/projects/p/tasks')
  assert.deepEqual(tasks.body.items.map(task => task.id), ['t1', 't2'])

  const resources = await getJson(server, '/api/projects/p/tasks/t1/resources?limit=50')
  assert.equal(resources.status, 200)
  const ids = resources.body.items.map(item => item.evidenceId)
  assert.ok(ids.includes(fixture.big.evidenceId))
  assert.ok(ids.includes(fixture.shared.evidenceId), 'project-scoped resources stay visible in a task')
  assert.ok(!ids.includes(fixture.taskTwo.evidenceId), 'another task resource must not leak')
  assert.ok(!ids.includes(fixture.otherResource.evidenceId), 'another project resource must not leak')

  const crossTask = await getJson(server,
    '/api/projects/p/tasks/t1/resources/' + encodeURIComponent(fixture.taskTwo.evidenceId))
  assert.equal(crossTask.status, 404)
  const crossProject = await getJson(server,
    '/api/projects/p/tasks/t1/resources/' + encodeURIComponent(fixture.otherResource.evidenceId))
  assert.equal(crossProject.status, 404)

  const leaked = await getJson(server,
    '/api/projects/p/tasks/t1/evidence?query=' + encodeURIComponent('task-two-secret-xyz'))
  assert.equal(leaked.body.total, 0)
  const ownSearch = await getJson(server,
    '/api/projects/p/tasks/t2/evidence?query=' + encodeURIComponent('task-two-secret-xyz'))
  assert.equal(ownSearch.body.total, 1)
  const projectLeak = await getJson(server,
    '/api/projects/p/tasks/t1/evidence?query=' + encodeURIComponent('other-project-secret-xyz'))
  assert.equal(projectLeak.body.total, 0)
  const otherSearch = await getJson(server,
    '/api/projects/q/tasks/x/evidence?query=' + encodeURIComponent('other-project-secret-xyz'))
  assert.equal(otherSearch.body.total, 1)

  const sqlInjection = await getJson(server,
    '/api/projects/p/tasks/t1/evidence?query=' + encodeURIComponent("' OR 1=1 --"))
  assert.equal(sqlInjection.status, 200)
  assert.equal(sqlInjection.body.total, 0)

  const drafts = await getJson(server, '/api/projects/p/tasks/t1/revisions')
  assert.equal(drafts.body.items.length, 2)
  assert.equal(drafts.body.items[0].revisionId, fixture.secondRevision.revisionId)
  assert.equal(drafts.body.items[0].current, true)
  assert.equal(drafts.body.items[1].revisionId, fixture.firstRevision.revisionId)
  const otherTaskDraft = await getJson(server,
    '/api/projects/p/tasks/t1/revisions/' + fixture.otherRevision.revisionId)
  assert.equal(otherTaskDraft.status, 404)

  const relations = await getJson(server, '/api/projects/p/tasks/t1/relations?status=all')
  assert.equal(relations.body.available, true)
  assert.equal(relations.body.total, 1)
  assert.equal(relations.body.items[0].relationId, fixture.relation.relations[0].relationId)
  const otherRelations = await getJson(server, '/api/projects/q/tasks/x/relations?status=all')
  assert.equal(otherRelations.body.total, 1)

  const rules = await getJson(server, '/api/projects/p/tasks/t1/rules')
  assert.equal(rules.body.active.length, 2)
  assert.deepEqual(rules.body.active.map(rule => rule.scope).sort(), ['global', 'project:p'])
  assert.equal(rules.body.pending.length, 1)
  assert.equal(rules.body.pending[0].proposalId, fixture.pendingRule.proposalId)
  const otherRules = await getJson(server, '/api/projects/q/tasks/x/rules')
  assert.deepEqual(otherRules.body.active.map(rule => rule.scope).sort(), ['global', 'project:q'])

  const handoff = await getJson(server, '/api/projects/p/tasks/t1/handoffs/latest')
  assert.equal(handoff.body.handoff.handoffId, 'handoff:fixture')
  assert.equal(handoff.body.handoff.revisionId, fixture.secondRevision.revisionId)
  assert.equal(handoff.body.stale, false)
  assert.equal(handoff.body.attempt.request_id, 'fixture-handoff-request')

  const shell = await rawRequest(server.baseUrl, '/?project=SECRETPROJECT&task=SECRETTASK', {
    headers: { Host: `127.0.0.1:${server.info.port}` },
  })
  assert.equal(shell.status, 200)
  assert.match(shell.headers['content-type'], /text\/html/u)
  assert.match(shell.headers['content-security-policy'], /default-src 'none'/u)
  assert.ok(!shell.text.includes(realpathSync.native(fixture.database)),
    'the unauthenticated shell must not reveal the selected database path')
  assert.ok(!shell.text.includes('SECRETPROJECT'), 'the unauthenticated shell must not echo selected project metadata')
  assert.ok(!shell.text.includes('SECRETTASK'), 'the unauthenticated shell must not echo selected task metadata')
  assert.ok(!shell.text.includes('sr-database'), 'no database metadata meta tag may remain in the shell')
  assert.ok(shell.text.includes('id="top-database">认证后显示'))
  assert.ok(shell.text.includes('id="top-schema">—'))
  assert.ok(!shell.text.includes('<script>alert(1)</script>'))
})

test('management serves complete paginated bodies with source, version and state metadata', async t => {
  const h = harness(t)
  const fixture = fullWorkspace(h)
  const server = await startServer(h, fixture.database)

  let offset = 0
  let text = ''
  let pages = 0
  for (;;) {
    const page = await getJson(server,
      '/api/projects/p/tasks/t1/resources/' + encodeURIComponent(fixture.big.evidenceId)
      + '/body?offset=' + offset + '&chars=997')
    assert.equal(page.status, 200)
    assert.equal(page.body.evidenceId, fixture.big.evidenceId)
    assert.equal(page.body.state, 'active')
    assert.equal(page.body.scope, 'task')
    assert.equal(page.body.writer, 'operator')
    assert.ok(page.body.version)
    assert.equal(page.body.totalChars, Array.from(fixture.bigBody).length)
    assert.equal(page.body.totalBytes, Buffer.byteLength(fixture.bigBody))
    text += page.body.text
    pages++
    if (page.body.next === null) break
    offset = page.body.next
    assert.ok(pages < 100)
  }
  assert.equal(text, fixture.bigBody)
  assert.ok(pages > 1)

  const event = await getJson(server,
    '/api/projects/p/tasks/t1/evidence/' + encodeURIComponent(fixture.oneEvent))
  assert.equal(event.status, 200)
  assert.equal(event.body.completeness, 'external-original')
  assert.equal(event.body.hasOriginal, true)
  assert.equal(event.body.source.host, 'h1')
  assert.equal(event.body.source.seq, 0)

  offset = 0
  let originalText = ''
  for (;;) {
    const page = await getJson(server,
      '/api/projects/p/tasks/t1/evidence/' + encodeURIComponent(fixture.oneEvent)
      + '/body?view=original&offset=' + offset + '&chars=800')
    assert.equal(page.status, 200)
    assert.equal(page.body.view, 'original')
    originalText += page.body.text
    if (page.body.next === null) break
    offset = page.body.next
  }
  assert.equal(originalText, fixture.original)

  const storedBody = await getJson(server,
    '/api/projects/p/tasks/t1/evidence/' + encodeURIComponent(fixture.oneEvent) + '/body?view=body')
  assert.equal(storedBody.body.view, 'body')
  assert.equal(storedBody.body.text, fixture.preview)

  const revision = await getJson(server,
    '/api/projects/p/tasks/t1/revisions/' + fixture.secondRevision.revisionId)
  assert.equal(revision.status, 200)
  assert.equal(revision.body.scope, 'task')
  assert.equal(revision.body.session, 's1')
  assert.equal(revision.body.current, true)
  assert.deepEqual(revision.body.draft.objective, 'Second objective changed')
  assert.equal(JSON.parse(revision.body.body).objective, 'Second objective changed')

  let resourceOffset = 0
  const collected = []
  for (;;) {
    const page = await getJson(server,
      '/api/projects/p/tasks/t1/resources?offset=' + resourceOffset + '&limit=1')
    assert.equal(page.status, 200)
    collected.push(...page.body.items.map(item => item.evidenceId))
    if (page.body.next === null) break
    resourceOffset = page.body.next
  }
  assert.equal(new Set(collected).size, collected.length)
  assert.ok(collected.includes(fixture.big.evidenceId))
  assert.ok(collected.includes(fixture.shared.evidenceId))
})

test('management highlights draft and rule version diffs', async t => {
  const h = harness(t)
  const fixture = fullWorkspace(h)
  const server = await startServer(h, fixture.database)

  const diff = await getJson(server,
    '/api/projects/p/tasks/t1/revisions/' + fixture.secondRevision.revisionId + '/diff?against=parent')
  assert.equal(diff.status, 200)
  assert.equal(diff.body.parsed, true)
  assert.equal(diff.body.from.revisionId, fixture.firstRevision.revisionId)
  assert.equal(diff.body.to.revisionId, fixture.secondRevision.revisionId)
  const objective = diff.body.fields.find(field => field.field === 'objective')
  assert.equal(objective.changed, true)
  const kinds = objective.parts.map(part => part.kind)
  assert.ok(kinds.includes('insert'))
  assert.ok(kinds.includes('delete'))
  const inserted = objective.parts.filter(part => part.kind === 'insert').flatMap(part => part.lines).join('\n')
  const deleted = objective.parts.filter(part => part.kind === 'delete').flatMap(part => part.lines).join('\n')
  assert.match(inserted, /Second objective changed/u)
  assert.match(deleted, /First objective/u)

  const ruleDiff = await getJson(server,
    '/api/projects/p/tasks/t1/rules/' + fixture.ruleRevisionTwo.revisionId + '/diff?against=parent')
  assert.equal(ruleDiff.status, 200)
  assert.equal(ruleDiff.body.scope, 'global')
  assert.equal(ruleDiff.body.from.revisionId, fixture.ruleRevisionOne.revisionId)
  assert.ok(ruleDiff.body.parts.some(part => part.kind === 'insert'))
  assert.ok(ruleDiff.body.parts.some(part => part.kind === 'delete'))

  const pending = await getJson(server,
    '/api/projects/p/tasks/t1/rules/' + fixture.pendingRule.proposalId)
  assert.equal(pending.status, 200)
  assert.equal(pending.body.kind, 'proposal')
  assert.equal(pending.body.approved, false)
  assert.match(pending.body.approveCommand, /rule-approve/u)
  assert.ok(pending.body.approveCommand.includes(fixture.pendingRule.proposalId))
  assert.ok(pending.body.approveCommand.includes(fixture.pendingRule.sha256))

  const relation = await getJson(server,
    '/api/projects/p/tasks/t1/relations/' + fixture.relation.relations[0].relationId)
  assert.equal(relation.status, 200)
  assert.equal(relation.body.direction.symmetric, false)
  assert.equal(relation.body.endpoints.source.title, 'big resource')
  assert.equal(relation.body.endpoints.target.kind, 'draft')
  assert.equal(relation.body.citations.length, 1)
  assert.equal(relation.body.citations[0].found, true)
  assert.equal(relation.body.citations[0].available, true)
  assert.match(relation.body.review.command, /relation-review/u)
  assert.ok(relation.body.review.command.includes(fixture.relation.relations[0].batchId))
  assert.equal(relation.body.review.approval, 'cli-only')
})

test('management Resource create, revision and soft withdrawal use MemoryStore with conflict protection', async t => {
  const h = harness(t)
  const workspace = simpleWorkspace(h)
  const server = await startServer(h, workspace.database)
  const root = '/api/projects/p/tasks/t1'

  const target = await getJson(server, root + '/write-target')
  assert.equal(target.status, 200)
  assert.equal(target.body.database, realpathSync.native(workspace.database))
  assert.equal(target.body.schemaVersion, 6)
  assert.equal(target.body.writable, true)
  assert.equal(target.body.writableReason, null)

  const confirmation = { database: target.body.database, schemaVersion: 6 }
  const missingConfirm = await postJson(server, root + '/resources', { label: 'no target', body: 'body' })
  assert.equal(missingConfirm.status, 400)
  const wrongConfirm = await postJson(server, root + '/resources', {
    label: 'wrong target', body: 'body',
    confirmTarget: { database: join(workspace.root, 'elsewhere', 'memory.sqlite'), schemaVersion: 6 },
  })
  assert.equal(wrongConfirm.status, 409)
  assert.equal(wrongConfirm.body.error.code, 'target-mismatch')

  const created = await postJson(server, root + '/resources', {
    label: 'lifecycle resource', body: 'first immutable body', confirmTarget: confirmation,
  })
  assert.equal(created.status, 201)
  assert.match(created.body.evidenceId, /^resource:/u)
  const resourceId = created.body.evidenceId

  const createdDetail = await getJson(server, root + '/resources/' + encodeURIComponent(resourceId))
  assert.equal(createdDetail.body.state, 'active')
  assert.equal(createdDetail.body.writer, userInfo().username)
  assert.equal(createdDetail.body.parent, null)

  const preflight = await getJson(server, root + '/write-target?parent=' + encodeURIComponent(resourceId))
  assert.equal(preflight.status, 200)
  assert.equal(preflight.body.parent.evidenceId, resourceId)
  assert.equal(preflight.body.parent.sha256, sha256('first immutable body'))
  assert.equal(preflight.body.parent.state, 'active')
  assert.equal(preflight.body.parent.hasSuccessor, false)

  const staleParent = await postJson(server,
    root + '/resources/' + encodeURIComponent(resourceId) + '/revisions',
    {
      label: 'stale parent', body: 'stale body', parentSha256: '0'.repeat(64),
      requestId: 'fixture-request-stale', confirmTarget: confirmation,
    })
  assert.equal(staleParent.status, 409)
  assert.equal(staleParent.body.error.code, 'parent-conflict')

  const revisionPayload = {
    label: 'lifecycle resource v2', body: 'second immutable body',
    parentSha256: sha256('first immutable body'),
    requestId: 'fixture-request-revision', confirmTarget: confirmation,
  }
  const revision = await postJson(server,
    root + '/resources/' + encodeURIComponent(resourceId) + '/revisions', revisionPayload)
  assert.equal(revision.status, 201)
  assert.equal(revision.body.parent, resourceId)
  const revisionId = revision.body.evidenceId
  assert.notEqual(revisionId, resourceId)

  const parentAfter = await getJson(server, root + '/resources/' + encodeURIComponent(resourceId))
  assert.equal(parentAfter.body.state, 'superseded')
  assert.equal(parentAfter.body.version.successor.id, revisionId)
  const parentBody = await getJson(server,
    root + '/resources/' + encodeURIComponent(resourceId) + '/body')
  assert.equal(parentBody.body.text, 'first immutable body')

  const replay = await postJson(server,
    root + '/resources/' + encodeURIComponent(resourceId) + '/revisions', revisionPayload)
  assert.equal(replay.status, 201)
  assert.equal(replay.body.evidenceId, revisionId)

  const conflict = await postJson(server,
    root + '/resources/' + encodeURIComponent(resourceId) + '/revisions',
    {
      label: 'another child', body: 'third body', parentSha256: sha256('first immutable body'),
      requestId: 'fixture-request-conflict', confirmTarget: confirmation,
    })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'write-conflict')

  const withdrawn = await postJson(server,
    root + '/resources/' + encodeURIComponent(revisionId) + '/withdraw', { confirmTarget: confirmation })
  assert.equal(withdrawn.status, 200)
  assert.equal(withdrawn.body.alreadyWithdrawn, false)
  const withdrawnAgain = await postJson(server,
    root + '/resources/' + encodeURIComponent(revisionId) + '/withdraw', { confirmTarget: confirmation })
  assert.equal(withdrawnAgain.status, 200)
  assert.equal(withdrawnAgain.body.alreadyWithdrawn, true)

  const withdrawnDetail = await getJson(server, root + '/resources/' + encodeURIComponent(revisionId))
  assert.equal(withdrawnDetail.body.state, 'withdrawn')
  const activeList = await getJson(server, root + '/resources?state=active')
  assert.ok(!activeList.body.items.some(item => item.evidenceId === revisionId))
  const withdrawnList = await getJson(server, root + '/resources?state=withdrawn')
  assert.ok(withdrawnList.body.items.some(item => item.evidenceId === revisionId))

  const reviseWithdrawn = await postJson(server,
    root + '/resources/' + encodeURIComponent(revisionId) + '/revisions',
    {
      label: 'child of withdrawn', body: 'body', parentSha256: sha256('second immutable body'),
      requestId: 'fixture-request-withdrawn', confirmTarget: confirmation,
    })
  assert.equal(reviseWithdrawn.status, 409)

  const withdrawUnknown = await postJson(server,
    root + '/resources/resource:00000000-0000-4000-8000-000000000000/withdraw',
    { confirmTarget: confirmation })
  assert.equal(withdrawUnknown.status, 404)

  const database = new DatabaseSync(workspace.database, { readOnly: true })
  try {
    assert.equal(Number(database.prepare('PRAGMA user_version').get().user_version), 6)
    const rows = database.prepare('SELECT id,parent,withdrawn_at,writer FROM resources ORDER BY rowid').all()
    assert.equal(rows.length, 2)
    assert.equal(rows[0].id, resourceId)
    assert.equal(rows[0].parent, null)
    assert.equal(rows[0].writer, userInfo().username)
    assert.equal(rows[1].id, revisionId)
    assert.equal(rows[1].parent, resourceId)
    assert.notEqual(rows[1].withdrawn_at, null)
  } finally {
    database.close()
  }

  const badRevisionBody = await postJson(server,
    root + '/resources/' + encodeURIComponent(resourceId) + '/revisions',
    { label: '', body: 'x', parentSha256: '0'.repeat(64), requestId: 'fixture-empty-label', confirmTarget: confirmation })
  assert.equal(badRevisionBody.status, 400)
})

test('management refuses writes after the selected database is replaced by an older schema file', async t => {
  const h = harness(t)
  const workspace = simpleWorkspace(h, 'replaced-target')
  const server = await startServer(h, workspace.database)
  const root = '/api/projects/p/tasks/t1'
  const target = await getJson(server, root + '/write-target')
  assert.equal(target.body.schemaVersion, 6)
  assert.equal(target.body.writable, true)

  const old = createVersionDatabase(h, 5, schemaV5)
  assert.equal(readVersion(old.databasePath), 5)
  const oldTables = tableNames(old.databasePath)
  copyFileSync(old.databasePath, workspace.database)
  assert.equal(readVersion(workspace.database), 5)

  const replaced = await postJson(server, root + '/resources', {
    label: 'must be refused', body: 'body',
    confirmTarget: { database: target.body.database, schemaVersion: 6 },
  })
  assert.equal(replaced.status, 409)
  assert.ok(['schema-write-refused', 'target-mismatch', 'stale-database'].includes(replaced.body.error.code),
    'the replaced older target must be refused: ' + replaced.body.error.code)
  assert.equal(readVersion(workspace.database), 5, 'the replaced target must not be migrated')
  assert.deepEqual(tableNames(workspace.database), oldTables, 'the replaced target must not gain new tables')
})

test('management reads v1-v5 databases read-only and refuses writes without migrating', async t => {
  for (const [version, ddl] of versions.slice(0, 5)) {
    await t.test('schema v' + version, async t2 => {
      const h = harness(t2)
      const fixture = createVersionDatabase(h, version, ddl)
      const before = sha256(readFileSync(fixture.databasePath).toString('base64'))
      const beforeTables = tableNames(fixture.databasePath)
      const server = await startServer(h, fixture.databasePath)
      const root = '/api/projects/p/tasks/t1'

      const session = await getJson(server, '/api/session')
      assert.equal(session.status, 200)
      assert.equal(session.body.schemaVersion, version)
      assert.equal(session.body.writable, false)

      const resources = await getJson(server, root + '/resources')
      assert.equal(resources.status, 200)
      assert.equal(resources.body.items.length, 1)
      assert.equal(resources.body.items[0].evidenceId, 'resource:legacy')
      assert.equal(resources.body.items[0].state, 'active')

      const activeResources = await getJson(server, root + '/resources?state=active')
      assert.equal(activeResources.status, 200)
      assert.equal(activeResources.body.items.length, 1)

      const overview = await getJson(server, root)
      assert.equal(overview.status, 200)
      assert.equal(overview.body.counts.resources, 1)
      assert.equal(overview.body.counts.activeResources, 1)
      assert.equal(overview.body.latestHandoff.handoff, null)

      const detail = await getJson(server, root + '/resources/resource:legacy')
      assert.equal(detail.status, 200)
      assert.equal(detail.body.state, 'active')
      assert.equal(detail.body.version.depth, 0)

      const body = await getJson(server, root + '/resources/resource:legacy/body')
      assert.equal(body.status, 200)
      assert.equal(body.body.text, 'legacy body v' + version)

      const evidence = await getJson(server, root + '/evidence?query=' + encodeURIComponent('legacy resource'))
      assert.equal(evidence.status, 200)
      assert.equal(evidence.body.total, 1)

      const handoff = await getJson(server, root + '/handoffs/latest')
      assert.equal(handoff.status, 200)
      assert.equal(handoff.body.handoff, null)

      const parentTarget = await getJson(server, root + '/write-target?parent=resource:legacy')
      assert.equal(parentTarget.status, 200)
      assert.equal(parentTarget.body.parent.evidenceId, 'resource:legacy')
      assert.equal(parentTarget.body.parent.sha256, sha256('legacy body v' + version))

      const revisions = await getJson(server, root + '/revisions')
      assert.equal(revisions.status, 200)
      assert.equal(revisions.body.items.length, 0)

      const rules = await getJson(server, root + '/rules')
      assert.equal(rules.status, 200)

      const relations = await getJson(server, root + '/relations')
      assert.equal(relations.status, 200)
      if (version < 3) {
        assert.equal(relations.body.available, false)
        assert.equal(relations.body.items.length, 0)
      } else {
        assert.equal(relations.body.available, true)
      }

      const target = await getJson(server, root + '/write-target')
      assert.equal(target.body.writable, false)
      assert.match(target.body.writableReason, new RegExp('v' + version, 'u'))

      const refused = await postJson(server, root + '/resources', {
        label: 'must not write', body: 'body',
        confirmTarget: { database: target.body.database, schemaVersion: version },
      })
      assert.equal(refused.status, 409)
      assert.equal(refused.body.error.code, 'schema-write-refused')

      await new Promise(resolve => setTimeout(resolve, 50))
      const after = sha256(readFileSync(fixture.databasePath).toString('base64'))
      assert.equal(after, before, 'read-only browsing must not change the database bytes')
      assert.equal(readVersion(fixture.databasePath), version)
      assert.deepEqual(tableNames(fixture.databasePath), beforeTables)
      assert.equal(existsSync(fixture.databasePath + '-wal'), false)
    })
  }
})

test('management enforces loopback Host/Origin, launch token and request bounds', async t => {
  const h = harness(t)
  const workspace = simpleWorkspace(h)
  const server = await startServer(h, workspace.database)
  const root = '/api/projects/p/tasks/t1'
  const origin = `http://127.0.0.1:${server.info.port}`

  const good = await rawRequest(server.baseUrl, '/api/session', { headers: browserHeaders(server) })
  assert.equal(good.status, 200)

  const evilHost = await rawRequest(server.baseUrl, '/api/session', {
    headers: browserHeaders(server, { Host: 'evil.example' }),
  })
  assert.equal(evilHost.status, 403)
  assert.equal(evilHost.body.error.code, 'bad-host')

  const evilStaticHost = await rawRequest(server.baseUrl, '/', { headers: { Host: 'evil.example' } })
  assert.equal(evilStaticHost.status, 403)

  const localhostHost = await rawRequest(server.baseUrl, '/api/session', {
    headers: browserHeaders(server, { Host: `localhost:${server.info.port}` }),
  })
  assert.equal(localhostHost.status, 200)

  const wrongPortHost = await rawRequest(server.baseUrl, '/api/session', {
    headers: browserHeaders(server, { Host: '127.0.0.1:1' }),
  })
  assert.equal(wrongPortHost.status, 403)

  const evilOrigin = await rawRequest(server.baseUrl, '/api/session', {
    headers: browserHeaders(server, { Origin: 'http://evil.example' }),
  })
  assert.equal(evilOrigin.status, 403)
  assert.equal(evilOrigin.body.error.code, 'bad-origin')

  const crossSiteWrite = await rawRequest(server.baseUrl, root + '/resources', {
    method: 'POST',
    headers: browserHeaders(server, { Origin: 'http://evil.example' }),
    body: JSON.stringify({
      label: 'csrf attempt', body: 'body',
      confirmTarget: { database: server.info.database, schemaVersion: 6 },
    }),
  })
  assert.equal(crossSiteWrite.status, 403)
  const resourcesAfter = await getJson(server, root + '/resources')
  assert.equal(resourcesAfter.body.total, 0)

  const noToken = await rawRequest(server.baseUrl, '/api/session', {
    headers: { Host: `127.0.0.1:${server.info.port}`, Origin: origin },
  })
  assert.equal(noToken.status, 401)
  assert.equal(noToken.body.error.code, 'bad-token')

  const wrongToken = await rawRequest(server.baseUrl, '/api/session', {
    headers: { Host: `127.0.0.1:${server.info.port}`, Origin: origin, 'X-SessionRecall-Token': 'x'.repeat(43) },
  })
  assert.equal(wrongToken.status, 401)

  const payload = {
    label: 'origin matched', body: 'origin body',
    confirmTarget: { database: server.info.database, schemaVersion: 6 },
  }
  const missingOrigin = await rawRequest(server.baseUrl, root + '/resources', {
    method: 'POST',
    headers: {
      Host: `127.0.0.1:${server.info.port}`,
      'X-SessionRecall-Token': server.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  assert.equal(missingOrigin.status, 403)
  assert.equal(missingOrigin.body.error.code, 'bad-origin')

  const crossName = await rawRequest(server.baseUrl, root + '/resources', {
    method: 'POST',
    headers: {
      Host: `127.0.0.1:${server.info.port}`,
      Origin: `http://localhost:${server.info.port}`,
      'X-SessionRecall-Token': server.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  assert.equal(crossName.status, 403, 'POST Origin must use the same loopback host as Host')

  const crossNameTwo = await rawRequest(server.baseUrl, root + '/resources', {
    method: 'POST',
    headers: {
      Host: `localhost:${server.info.port}`,
      Origin: `http://127.0.0.1:${server.info.port}`,
      'X-SessionRecall-Token': server.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  assert.equal(crossNameTwo.status, 403, 'POST Host and Origin must name the same loopback host')

  const localhostMatched = await rawRequest(server.baseUrl, root + '/resources', {
    method: 'POST',
    headers: {
      Host: `localhost:${server.info.port}`,
      Origin: `http://localhost:${server.info.port}`,
      'X-SessionRecall-Token': server.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  assert.equal(localhostMatched.status, 201)
  assert.match(localhostMatched.body.evidenceId, /^resource:/u)

  const shellWithoutToken = await rawRequest(server.baseUrl, '/', {
    headers: { Host: `127.0.0.1:${server.info.port}` },
  })
  assert.equal(shellWithoutToken.status, 200, 'the static shell carries no data and needs no token')
  assert.ok(!shellWithoutToken.text.includes(server.info.database))
  const script = await rawRequest(server.baseUrl, '/app.js', {
    headers: { Host: `127.0.0.1:${server.info.port}` },
  })
  assert.equal(script.status, 200)
  assert.match(script.text, /sessionStorage/u)
  assert.match(script.text, /history\.replaceState/u)

  const longUrl = await rawRequest(server.baseUrl, '/api/session?pad=' + 'a'.repeat(9000), {
    headers: browserHeaders(server),
  })
  assert.equal(longUrl.status, 414)

  const badInteger = await getJson(server, root + '/resources?limit=9999')
  assert.equal(badInteger.status, 400)

  const badContentType = await rawRequest(server.baseUrl, root + '/resources', {
    method: 'POST',
    headers: browserHeaders(server, { 'Content-Type': 'text/plain' }),
    body: 'label=x',
  })
  assert.equal(badContentType.status, 415)

  const oversized = await new Promise(resolve => {
    const url = new URL(server.baseUrl + root + '/resources')
    const request = httpRequest({
      hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
      headers: browserHeaders(server, { 'Content-Type': 'application/json', 'Content-Length': String(80 * 1024 * 1024) }),
      timeout: 5_000,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        let body
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = null }
        resolve({ status: response.statusCode, body })
      })
    })
    request.on('error', error => resolve({ status: 0, error }))
    request.end()
  })
  assert.ok(oversized.status === 413 || oversized.status === 0,
    'an oversized declared body must be rejected before reading it')
  if (oversized.status === 413) assert.equal(oversized.body.error.code, 'request-failed')
})

test('management exposes no Web approval routes and leaves review state untouched', async t => {
  const h = harness(t)
  const fixture = fullWorkspace(h)
  const server = await startServer(h, fixture.database)
  const relationId = fixture.relation.relations[0].relationId
  const batchId = fixture.relation.relations[0].batchId
  const root = '/api/projects/p/tasks/t1'

  const approvalPaths = [
    root + '/relations/approve',
    root + '/relations/' + encodeURIComponent(relationId) + '/approve',
    root + '/relations/' + encodeURIComponent(batchId) + '/reject',
    root + '/relations/review',
    root + '/rules/approve',
    root + '/rules/' + fixture.pendingRule.proposalId + '/approve',
    '/api/relations/approve',
    '/api/rules/approve',
  ]
  for (const path of approvalPaths) {
    const post = await postJson(server, path, {
      reviewDigest: 'a'.repeat(64), reason: 'web approval must not exist',
    })
    assert.equal(post.status, 404, 'POST ' + path + ' must not exist')
    const get = await getJson(server, path)
    assert.equal(get.status, 404, 'GET ' + path + ' must not exist')
  }

  const relations = await getJson(server, root + '/relations?status=all')
  assert.equal(relations.body.items[0].status, 'pending')
  const rules = await getJson(server, root + '/rules')
  assert.equal(rules.body.pending.length, 1)
  assert.equal(rules.body.pending[0].proposalId, fixture.pendingRule.proposalId)

  const database = new DatabaseSync(fixture.database, { readOnly: true })
  try {
    const relation = database.prepare('SELECT status,approver,approved_at FROM relations WHERE id=?')
      .get(relationId)
    assert.equal(relation.status, 'pending')
    assert.equal(relation.approver, null)
    const proposal = database.prepare(
      'SELECT p.id,rr.id AS revision FROM rule_proposals p LEFT JOIN rule_revisions rr ON rr.proposal=p.id WHERE p.id=?')
      .get(fixture.pendingRule.proposalId)
    assert.equal(proposal.revision, null)
    assert.equal(Number(database.prepare('PRAGMA user_version').get().user_version), 6)
  } finally {
    database.close()
  }
})