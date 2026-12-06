import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { canonical, eventId, sha256 } from '../dist/core/model.js'
import { tutorialMarker, validateTutorialBody } from '../dist/core/tutorial.js'
import { apply } from '../dist/dsh-adapter/index.js'
import { isRecallCall } from '../dist/dsh-adapter/evidence.js'
import { startupHint, startupSource } from '../dist/dsh-adapter/startup-hint.js'
import {
  cancelLabel, confirmationQuestionId, newWorkLabel, parseTaskConfirmation,
} from '../dist/dsh-adapter/task-confirmation.js'
import { Workflow } from '../dist/dsh-adapter/workflow.js'
import { exportBackup, importBackup } from '../dist/storage/backup.js'
import { buildGapChecks } from '../dist/storage/hot-slice.js'
import { schemaV1 } from '../dist/storage/schema.js'
import { MemoryStore } from '../dist/storage/store.js'

function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-test-'))
  const project = join(root, 'project')
  const spill = join(root, 'spill')
  const data = join(root, 'memory')
  mkdirSync(project)
  mkdirSync(spill)
  const store = new MemoryStore(data)
  t.after(() => {
    store.close()
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  store.registerProject('p', project)
  store.addTask('p', 'v1')
  store.addTask('p', 'unrelated')
  const sessions = new Map()
  const logs = new Map()
  const inherited = new Map()
  let questions
  let flush = () => true
  let hostQueries = 0
  const ctx = {
    get(name) {
      return name === 'userQuestions' && questions !== undefined ? { ask: request => questions(request) } : undefined
    },
    sessions: { get: id => sessions.get(id), flush: session => flush(session) },
    sessionPersistence: { open() {} },
    sessionQuery: {
      async observeSession(id) {
        const events = structuredClone(logs.get(id))
        return {
          source: 'live', header: sessions.get(id).header,
          events, cursor: events.length - 1, inheritedEventCount: inherited.get(id) ?? 0, [Symbol.dispose]() {},
        }
      },
      async filterEvents(id, filters) {
        hostQueries++
        const query = filters.find(filter => filter.kind === 'text').text
        const start = filters.find(filter => filter.kind === 'seq').from
        return (logs.get(id) ?? []).filter(event => event.seq >= start && JSON.stringify(event).includes(query))
          .map(event => ({ seq: event.seq, type: event.type, text: event.data.message.content[0].text }))
      },
      async readEvent({ sessionId, seq }) {
        const target = logs.get(sessionId)?.[seq]
        return target && { session: sessions.get(sessionId).header, target, inheritedEventCount: 0 }
      },
    },
  }
  const bind = (id, task = 'v1') => store.bind({ host: 'testhost', session: id, project: 'p', task })
  const create = (id, task = 'v1') => {
    const session = { id, header: { id, cwd: project } }
    sessions.set(id, session)
    logs.set(id, [])
    if (task !== null) bind(id, task)
    return { agent: { session }, signal: new AbortController().signal }
  }
  const appendEvent = (id, type, data) => {
    const log = logs.get(id)
    log.push({ seq: log.length, type, data })
    return log.length - 1
  }
  const append = (id, text, type = 'tool/result') => {
    appendEvent(id, type, { message: { content: [{ type: 'text', text }] } })
  }
  const userMessage = (text, source = { kind: 'user' }) => ({ role: 'user', source, content: [{ type: 'text', text }] })
  let calls = 0
  const invoke = (exec, name = 'recall_resume') => {
    const callId = `${exec.agent.session.id}-call-${++calls}`
    appendEvent(exec.agent.session.id, 'tool/call', { turn: 1, step: 1, callId, name, arguments: '{}' })
    return { ...exec, callId }
  }
  const workflow = new Workflow(ctx, store, spill, 'testhost')
  return {
    root, project, spill, store, workflow, create, bind, append, appendEvent, userMessage, invoke, logs,
    hostQueries: () => hostQueries,
    setFlush(fn) { flush = fn },
    setQuestions(fn) { questions = fn },
    setInherited(id, count) { inherited.set(id, count) },
  }
}

const draft = {
  objective: 'Keep working', done: 'Collected the command result', decisions: '', identifiers: '',
  next: 'Look up 蓝鲸 and use the parameter', lessons: '', gaps: 'Read the captured tool output',
}

test('fresh sessions recover state, search original tool output, and continue with a new revision', async t => {
  const { workflow, store, create, bind, append } = harness(t)
  const a = create('A', null)
  const b = create('B')
  const c = create('C')
  assert.equal((await workflow.resume({}, a)).candidates.length, 2)
  bind('A')
  await workflow.resume({ taskId: 'v1' }, a)
  append('A', '合成工具原文：蓝鲸=314159')
  const incoming = await workflow.search({ query: '蓝鲸' }, a)
  const id = eventId('testhost', 'A', 0)
  assert.equal(incoming.results[0].evidenceId, id)
  const save = { requestId: 'save-A', expectedRevisionId: null, draft }
  const first = await workflow.save(save, a)
  assert.deepEqual(await workflow.save(save, a), first)
  await assert.rejects(workflow.save({ ...save, draft: { ...draft, done: 'different' } }, a), /different input/)
  const handoff = { requestId: 'handoff-A', expectedRevisionId: first.revisionId, evidenceIds: [id] }
  const receipt = await workflow.handoff(handoff, a)
  assert.equal(receipt.archivedThroughSeqExclusive, 1)
  assert.deepEqual(await workflow.handoff(handoff, a), receipt)
  const resume = await workflow.resume({ taskId: 'v1' }, b)
  assert.equal(resume.taskDraft.revisionId, first.revisionId)
  assert.equal(resume.hotSlice.length, 0)
  assert.ok(!JSON.stringify(resume).includes('314159'))
  assert.equal((await workflow.search({ query: '蓝鲸' }, b)).results[0].evidenceId, id)
  assert.equal((await workflow.search({ query: '合成工具原文' }, b)).results[0].evidenceId, id)
  const original = await workflow.read({ evidenceId: id }, b)
  const value = Number(JSON.parse(original.text).data.message.content[0].text.match(/\d+/)[0])
  const second = await workflow.save({ requestId: 'save-B', expectedRevisionId: first.revisionId,
    draft: { ...draft, done: 'Computed ' + (value + 1), evidenceIds: [id] } }, b)
  assert.equal(second.parentRevisionId, first.revisionId)
  const fresh = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, c)
  assert.equal(fresh.taskDraft.draft.done, 'Computed 314160')
  assert.equal(fresh.handoffIsStale, true)
  assert.match(fresh.hotSlice[0].text, /314159/)
  await assert.rejects(workflow.save({ ...save, requestId: 'stale' }, a), /Revision conflict/)
  const unrelated = create('D', 'unrelated')
  const another = create('E')
  await workflow.resume({ taskId: 'unrelated' }, unrelated)
  assert.equal((await workflow.search({ query: '蓝鲸' }, unrelated)).results.length, 0)
  await assert.rejects(workflow.read({ evidenceId: id }, unrelated), /unavailable/)
  await assert.rejects(workflow.resume({ taskId: 'v1' }, unrelated), /different task/)
  await workflow.resume({ taskId: 'v1' }, another)
  const step = { expectedRevisionId: second.revisionId, draft: { ...draft, done: 'Concurrent update' } }
  const competing = await Promise.allSettled([
    workflow.save({ ...step, requestId: 'concurrent-A' }, b),
    workflow.save({ ...step, requestId: 'concurrent-B' }, another),
  ])
  assert.equal(competing.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(store.watermark('testhost', 'A'), 1)
})

test('resource layers, scoped listing, and task-level handoff evidence', async t => {
  const { workflow, store, create, append } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const body = '# 第一章 开端\n\n' + '蓝鲸段落。'.repeat(400)
    + '\n\n## 第二节 证据\n\n' + '尾部独有标记。'.repeat(400)
  const taskResource = store.addResource('p', 'v1', '任务资料', body)
  const projectResource = store.addResource('p', null, '项目资料', '项目正文')
  const otherResource = store.addResource('p', 'unrelated', '别的任务', '别的正文')
  const smallResource = store.addResource('p', 'v1', '小资料', '短正文')

  const l0 = await workflow.read({ evidenceId: taskResource.evidenceId }, a)
  assert.equal(l0.layer, 'L0')
  assert.equal(l0.containsFullText, false)
  assert.equal(l0.title, '任务资料')
  assert.equal(l0.scope, 'task')
  assert.equal(l0.totalBytes, Buffer.byteLength(body))
  assert.equal(l0.sha256, sha256(body))
  assert.ok(l0.preview.length <= 300)
  assert.ok(body.startsWith(l0.preview))
  assert.ok(!('text' in l0))

  const l1 = await workflow.read({ evidenceId: taskResource.evidenceId, layer: 'L1' }, a)
  assert.equal(l1.layer, 'L1')
  assert.equal(l1.containsFullText, false)
  assert.ok(Buffer.byteLength(JSON.stringify(l1)) <= 2048)
  assert.ok(l1.headings.length >= 2)
  assert.ok(l1.excerpt.length > 0)
  assert.ok(!('text' in l1))

  let offset = 0
  let combined = ''
  let pages = 0
  do {
    const page = await workflow.read({ evidenceId: taskResource.evidenceId, layer: 'L2', offset }, a)
    assert.equal(page.layer, 'L2')
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192)
    assert.equal(page.sha256, sha256(body))
    assert.equal(page.hasMore, page.next !== null)
    assert.equal(page.containsFullText, false)
    combined += page.text
    offset = page.next
    pages++
  } while (offset !== null)
  assert.equal(combined, body)
  assert.ok(pages > 1)

  const small = await workflow.read({ evidenceId: smallResource.evidenceId, layer: 'L2' }, a)
  assert.equal(small.containsFullText, true)
  assert.equal(small.hasMore, false)
  assert.equal(small.next, null)
  assert.equal(small.text, '短正文')

  const legacyResource = await workflow.read({ evidenceId: smallResource.evidenceId, offset: 0 }, a)
  assert.equal(legacyResource.layer, 'L2')
  assert.equal(legacyResource.text, '短正文')

  append('A', 'event body')
  const event = await workflow.read({ evidenceId: eventId('testhost', 'A', 0) }, a)
  assert.equal(event.layer, 'L2')
  assert.equal(event.view, 'event')
  assert.equal(event.containsFullText, true)

  await assert.rejects(workflow.read({ evidenceId: smallResource.evidenceId, layer: 'L0', offset: 0 }, a), /cannot be combined/)
  await assert.rejects(workflow.read({ evidenceId: smallResource.evidenceId, layer: 'L1', view: 'event' }, a), /cannot be combined/)
  await assert.rejects(workflow.read({ evidenceId: eventId('testhost', 'A', 0), layer: 'L0' }, a), /only available for resources/)

  const listed = []
  let next = 0
  let total = null
  while (next !== null) {
    const page = await workflow.resourceList({ limit: 1, offset: next }, a)
    total ??= page.total
    listed.push(...page.items.map(item => item.evidenceId))
    next = page.next
  }
  assert.equal(total, 3)
  assert.equal(new Set(listed).size, listed.length)
  assert.ok(listed.includes(taskResource.evidenceId))
  assert.ok(listed.includes(projectResource.evidenceId))
  assert.ok(listed.includes(smallResource.evidenceId))
  assert.ok(!listed.includes(otherResource.evidenceId))

  const saved = await workflow.save({ requestId: 'resource-save', expectedRevisionId: null,
    draft: { ...draft, evidenceIds: [taskResource.evidenceId] } }, a)
  const receipt = await workflow.handoff({ requestId: 'resource-handoff', expectedRevisionId: saved.revisionId,
    evidenceIds: [taskResource.evidenceId] }, a)
  assert.deepEqual(receipt.evidenceIds, [taskResource.evidenceId])
  const revision = await workflow.read({ evidenceId: 'revision:' + saved.revisionId }, a)
  assert.equal(revision.layer, 'L2')
  assert.equal(revision.view, 'event')
  assert.equal(revision.containsFullText, true)
  await assert.rejects(workflow.handoff({ requestId: 'resource-cross', expectedRevisionId: saved.revisionId,
    evidenceIds: [otherResource.evidenceId] }, a), /unavailable|incomplete/)
})

test('resume reports actionable hot-slice status when evidence is missing', async t => {
  const { workflow, store, create, append } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)

  const empty = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(empty.hotSlice.length, 0)
  assert.equal(empty.hotSliceStatus.state, 'empty')
  assert.equal(empty.hotSliceStatus.reason, 'no-evidence-ids')
  assert.match(empty.hotSliceStatus.action, /evidence/i)

  append('A', '现场参数 314159')
  const liveId = eventId('testhost', 'A', 0)
  const live = await workflow.save({ requestId: 'hot-live', expectedRevisionId: null,
    draft: { ...draft, evidenceIds: [liveId] } }, a)
  const unavailable = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(unavailable.hotSlice.length, 0)
  assert.equal(unavailable.hotSliceStatus.state, 'empty')
  assert.equal(unavailable.hotSliceStatus.reason, 'evidence-unavailable')
  assert.match(unavailable.hotSliceStatus.action, /recall_search|binding/i)

  const resource = store.addResource('p', 'v1', '热切片资料', '现场内容')
  const saved = await workflow.save({ requestId: 'hot-resource', expectedRevisionId: live.revisionId,
    draft: { ...draft, evidenceIds: [resource.evidenceId] } }, a)
  const ready = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(saved.parentRevisionId, live.revisionId)
  assert.equal(ready.hotSliceStatus.state, 'ready')
  assert.equal(ready.hotSliceStatus.included, 1)
  assert.equal(ready.hotSlice[0].evidenceId, resource.evidenceId)

  await workflow.save({ requestId: 'hot-partial', expectedRevisionId: saved.revisionId,
    draft: { ...draft, evidenceIds: [resource.evidenceId, liveId] } }, a)
  const partial = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(partial.hotSliceStatus.state, 'partial')
  assert.equal(partial.hotSliceStatus.reason, 'some-evidence-unavailable')
  assert.equal(partial.hotSliceStatus.included, 1)
  assert.equal(partial.hotSliceStatus.skipped, 1)
})

test('failed flush and missing required originals preserve the previous archive cutoff', async t => {
  const { append, create, spill, store, workflow, setFlush } = harness(t)
  const a = create('source')
  await workflow.resume({ taskId: 'v1' }, a)
  append('source', 'first')
  const save = await workflow.save({ draft, expectedRevisionId: null, requestId: 'save' }, a)
  const options = { expectedRevisionId: save.revisionId, requestId: 'handoff' }
  setFlush(() => false)
  await assert.rejects(workflow.handoff(options, a), /durability listener/)
  assert.equal(store.watermark('testhost', 'source'), 0)
  setFlush(() => { throw new Error('synthetic flush failure') })
  await assert.rejects(workflow.handoff(options, a), /synthetic flush failure/)
  setFlush(() => { append('source', 'Added while flushing'); return true })
  assert.equal((await workflow.handoff(options, a)).archivedThroughSeqExclusive, 1)
  setFlush(() => true)
  const path = join(spill, 'session-' + sha256('source').slice(0, 12), 'abcdef123456-read.txt')
  mkdirSync(join(path, '..'))
  append('source', 'short preview\n\n(Omitted 90000 bytes. Full formatted result stored at: ' + path +
    '. Use read with offset/limit, or grep this path to search within it.)')
  const id = eventId('testhost', 'source', 2)
  const second = { ...options, requestId: 'handoff-spill', evidenceIds: [id] }
  await assert.rejects(workflow.handoff(second, a), /incomplete/)
  assert.equal(store.watermark('testhost', 'source'), 1)
  const body = '🙂\\"\n'.repeat(1800) + '中段独有蓝鲸标记' + '尾部\n'.repeat(7100)
  writeFileSync(path, body, 'utf8')
  assert.equal((await workflow.handoff(second, a)).archivedThroughSeqExclusive, 3)
  rmSync(path)
  const b = create('recipient')
  await workflow.resume({ taskId: 'v1' }, b)
  assert.equal((await workflow.search({ query: '中段独有蓝鲸标记' }, b)).results[0].evidenceId, id)
  let offset = 0
  let combined = ''
  do {
    const page = await workflow.read({ evidenceId: id, offset }, b)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192)
    assert.equal(page.sha256, sha256(body))
    combined += page.text
    offset = page.next
  } while (offset !== null)
  assert.equal(combined, body)
})

test('rules become active only after operator approval and a verified JSONL backup can be restored', async t => {
  const { root, store, create, workflow } = harness(t)
  const session = create('A')
  await workflow.resume({ taskId: 'v1' }, session)
  const proposal = workflow.proposeRule({ expectedRevisionId: null, body: 'Check raw evidence.' }, session)
  assert.deepEqual((await workflow.resume({}, session)).rules, [])
  assert.throws(() => store.approve(proposal.proposalId, 'incorrect', 'operator'), /digest/)
  assert.equal(store.approve(proposal.proposalId, proposal.sha256, 'operator').scope, 'project:p')
  assert.equal((await workflow.resume({}, session)).rules[0].body, 'Check raw evidence.')
  const path = join(root, 'export.jsonl')
  const initial = await workflow.save({ draft, expectedRevisionId: null, requestId: 'state' }, session)
  exportBackup(store, path)
  assert.throws(() => exportBackup(store, path), /exist/i)
  const restore = new MemoryStore(join(root, 'restore'))
  try {
    importBackup(restore, path)
    assert.equal(restore.task('p', 'v1').current_revision, initial.revisionId)
    assert.equal(restore.rules('p')[0].body, 'Check raw evidence.')
    assert.throws(() => importBackup(restore, path), /empty/)
    writeFileSync(path, readFileSync(path, 'utf8').replace('Keep working', 'Modified working'))
    assert.throws(() => importBackup(restore, path), /checksum/)
  } finally { restore.close() }
})

test('v1 database upgrades in place preserving resources, drafts and handoff references', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-v1-'))
  const directory = join(root, 'db')
  mkdirSync(directory)
  const database = new DatabaseSync(join(directory, 'memory.sqlite'))
  try {
    database.exec('PRAGMA foreign_keys=ON')
    database.exec(schemaV1)
    database.exec('PRAGMA user_version=1')
    const insert = (sql, ...values) => database.prepare(sql).run(...values)
    insert('INSERT INTO projects(id,root) VALUES(?,?)', 'p', join(root, 'project'))
    insert('INSERT INTO tasks(project,id,current_revision) VALUES(?,?,?)', 'p', 'v1', 'rev-1')
    insert('INSERT INTO bindings(host,session,project,task) VALUES(?,?,?,?)', 'testhost', 'A', 'p', 'v1')
    insert('INSERT INTO revisions(id,project,task,parent,session,created,body) VALUES(?,?,?,?,?,?,?)',
      'rev-1', 'p', 'v1', null, 'A', '2026-01-01T00:00:00.000Z', canonical(draft))
    insert('INSERT INTO resources(id,project,task,label,body,created) VALUES(?,?,?,?,?,?)',
      'resource:legacy', 'p', 'v1', '旧资料', '旧正文', '2026-01-01T00:00:00.000Z')
    insert('INSERT INTO handoffs(id,project,task,revision,host,session,end_seq,evidence_ids,created) VALUES(?,?,?,?,?,?,?,?,?)',
      'handoff-1', 'p', 'v1', 'rev-1', 'testhost', 'A', 0, canonical(['resource:legacy']),
      '2026-01-01T00:00:00.000Z')
  } finally {
    database.close()
  }
  const store = new MemoryStore(directory)
  try {
    assert.equal(store.one('PRAGMA user_version').user_version, 6)
    const binding = { host: 'testhost', session: 'A', project: 'p', task: 'v1' }
    const evidence = store.evidence(binding, 'resource:legacy')
    assert.equal(evidence.event, '旧正文')
    assert.equal(evidence.writer, 'unknown')
    assert.equal(evidence.legacy, true)
    assert.equal(evidence.state, 'active')
    assert.equal(evidence.parent, null)
    const current = store.current(binding)
    assert.equal(current.taskDraft.revisionId, 'rev-1')
    assert.deepEqual(current.taskDraft.draft, draft)
    assert.deepEqual(current.lastHandoff.evidenceIds, ['resource:legacy'])
    const listed = store.resources(binding, 10, 0)
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0].writer, 'unknown')
    assert.equal(listed.items[0].legacy, true)
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v1 JSONL backup imports into the current schema without changing resource identity', async t => {
  const { root, store, workflow, create } = harness(t)
  const session = create('A')
  await workflow.resume({ taskId: 'v1' }, session)
  const resource = store.addResource('p', 'v1', '旧备份', '旧备份正文', { writer: 'legacy-op' })
  const path = join(root, 'backup.jsonl')
  exportBackup(store, path)
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
  lines.pop()
  const header = JSON.parse(lines.shift())
  header.schemaVersion = 1
  const rows = lines.map(line => {
    const row = JSON.parse(line)
    if (row.table === 'resources') row.values = row.values.slice(0, 6)
    return canonical(row)
  })
  const payload = [canonical(header), ...rows].join('\n') + '\n'
  const v1Path = join(root, 'backup-v1.jsonl')
  writeFileSync(v1Path, payload + canonical({ rows: rows.length, sha256: sha256(payload) }) + '\n')
  const restored = new MemoryStore(join(root, 'restored'))
  try {
    importBackup(restored, v1Path)
    const binding = { host: 'testhost', session: 'A', project: 'p', task: 'v1' }
    const evidence = restored.evidence(binding, resource.evidenceId)
    assert.equal(evidence.event, '旧备份正文')
    assert.equal(evidence.writer, 'unknown')
    assert.equal(evidence.legacy, true)
    assert.equal(restored.one('PRAGMA user_version').user_version, 6)
  } finally {
    restored.close()
  }
})

test('resource save versions, withdraws, audits and isolates tasks', async t => {
  const { workflow, store, create, append } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  append('A', '来源工具结果')
  const sourceId = eventId('testhost', 'A', 0)
  const binding = { host: 'testhost', session: 'A', project: 'p', task: 'v1' }
  const first = await workflow.resourceSave({
    label: '任务资料', body: '第一版 蓝鲸', sourceEvidenceId: sourceId, requestId: 'resource-1',
  }, a)
  assert.equal(first.parent, null)
  assert.equal(first.writer, 'agent')
  assert.equal(first.sourceSession, 'A')
  assert.equal(first.sourceEvidenceId, sourceId)
  const retry = await workflow.resourceSave({
    label: '任务资料', body: '第一版 蓝鲸', sourceEvidenceId: sourceId, requestId: 'resource-1',
  }, a)
  assert.equal(retry.evidenceId, first.evidenceId)
  await assert.rejects(workflow.resourceSave({
    label: '任务资料', body: '不同正文', sourceEvidenceId: sourceId, requestId: 'resource-1',
  }, a), /different input/)
  const stored = store.evidence(binding, first.evidenceId)
  assert.equal(stored.writer, 'agent')
  assert.equal(stored.sourceSession, 'A')
  assert.equal(stored.sourceEvidenceId, sourceId)
  assert.equal(stored.state, 'active')

  const second = await workflow.resourceSave({
    label: '任务资料', body: '第二版 蓝鲸', parent: first.evidenceId, requestId: 'resource-2',
  }, a)
  assert.equal(second.parent, first.evidenceId)
  assert.equal(store.evidence(binding, first.evidenceId).state, 'superseded')
  assert.deepEqual(store.resources(binding, 10, 0).items.map(item => item.evidenceId), [second.evidenceId])
  const searchAfterAppend = store.search(binding, '第二版', 10)
  assert.ok(searchAfterAppend.some(hit => hit.id === second.evidenceId))
  assert.ok(!searchAfterAppend.some(hit => hit.id === first.evidenceId))
  await assert.rejects(workflow.resourceSave({
    label: '任务资料', body: '第三版 蓝鲸', parent: first.evidenceId, requestId: 'resource-3',
  }, a), /superseded|successor/)

  const duplicate = await workflow.resourceSave({
    label: '重复资料', body: '第二版   蓝鲸', requestId: 'resource-4',
  }, a)
  assert.equal(duplicate.possibleDuplicateOf, second.evidenceId)

  const b = create('B', 'unrelated')
  await workflow.resume({ taskId: 'unrelated' }, b)
  await assert.rejects(workflow.read({ evidenceId: first.evidenceId }, b), /unavailable/)
  await assert.rejects(workflow.resourceSave({
    label: '跨任务', body: 'x', sourceEvidenceId: sourceId, requestId: 'resource-5',
  }, b), /unavailable/)

  const withdrawn = store.withdrawResource('p', 'v1', second.evidenceId, 'operator')
  assert.equal(withdrawn.withdrawnBy, 'operator')
  assert.equal(withdrawn.alreadyWithdrawn, false)
  assert.equal(store.evidence(binding, second.evidenceId).state, 'withdrawn')
  assert.ok(!store.resources(binding, 10, 0).items.some(item => item.evidenceId === second.evidenceId))
  const searchAfterWithdraw = store.search(binding, '第二版', 10)
  assert.ok(!searchAfterWithdraw.some(hit => hit.id === second.evidenceId))
  const oldPage = await workflow.read({ evidenceId: second.evidenceId, layer: 'L0' }, a)
  assert.equal(oldPage.state, 'withdrawn')
})

test('duplicate hints stay inside project-level or same-task scope', async t => {
  const { store } = harness(t)
  const projectFirst = store.addResource('p', null, '项目一', '同一 正文', { writer: 'cli-user' })
  const projectSecond = store.addResource('p', null, '项目二', '同一    正文', { writer: 'cli-user' })
  assert.equal(projectSecond.possibleDuplicateOf, projectFirst.evidenceId)
  const taskResource = store.addResource('p', 'v1', '任务同文', '同一 正文', { writer: 'cli-user' })
  assert.equal(taskResource.possibleDuplicateOf, null)
  const taskSecond = store.addResource('p', 'v1', '任务同文二', '同一    正文', { writer: 'cli-user' })
  assert.equal(taskSecond.possibleDuplicateOf, taskResource.evidenceId)
  const fullWidth = store.addResource('p', 'v1', '全角', 'ＡＢＣ', { writer: 'cli-user' })
  const narrow = store.addResource('p', 'v1', '半角', 'ABC', { writer: 'cli-user' })
  assert.equal(narrow.possibleDuplicateOf, fullWidth.evidenceId)
  const binding = { host: 'testhost', session: 'A', project: 'p', task: 'v1' }
  const evidence = store.evidence(binding, projectFirst.evidenceId)
  assert.equal(evidence.writer, 'cli-user')
  assert.equal(evidence.legacy, false)
})

test('search ranks resources and tool results before newer chat and filters source types', async t => {
  const { workflow, store, create, append } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  append('A', '旧工具结果 共同词 314159', 'tool/result')
  for (let index = 0; index < 25; index++) append('A', `聊天提及 共同词 ${index}`, 'assistant/message')
  const resource = store.addResource('p', 'v1', '资源', '资源正文 共同词')
  const saved = await workflow.save({
    requestId: 'rank-save', expectedRevisionId: null, draft: { ...draft, done: '草稿 共同词' },
  }, a)
  await workflow.handoff({ requestId: 'rank-handoff', expectedRevisionId: saved.revisionId }, a)
  const b = create('B')
  await workflow.resume({ taskId: 'v1' }, b)

  const all = await workflow.search({ query: '共同词' }, b)
  assert.equal(all.limited, true)
  const types = all.results.map(result => result.sourceType)
  assert.equal(types[0], 'resource')
  const toolIndex = types.indexOf('tool-result')
  const chatIndex = types.indexOf('chat-message')
  assert.ok(toolIndex > 0)
  assert.ok(chatIndex > toolIndex)

  const tool = await workflow.search({ query: '共同词', sourceType: 'tool-result' }, b)
  assert.ok(tool.results.length > 0)
  assert.ok(tool.results.every(result => result.sourceType === 'tool-result'))
  const chat = await workflow.search({ query: '共同词', sourceType: 'chat-message' }, b)
  assert.ok(chat.results.length > 0)
  assert.ok(chat.results.every(result => result.sourceType === 'chat-message'))
  const resourceOnly = await workflow.search({ query: '共同词', sourceType: 'resource' }, b)
  assert.equal(resourceOnly.results[0].evidenceId, resource.evidenceId)
  const draftOnly = await workflow.search({ query: '共同词', sourceType: 'draft' }, b)
  assert.ok(draftOnly.results.length > 0)
  assert.ok(draftOnly.results.every(result => result.sourceType === 'draft'))
})

test('recall wrapper results stay out of the evidence index', async t => {
  const { workflow, create, logs } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  logs.get('A').push({
    seq: 0, type: 'tool/call', data: { name: 'recall_resource_save', arguments: '{"body":"蓝鲸"}' },
  })
  logs.get('A').push({
    seq: 1, type: 'tool/result', data: { message: { content: [{ type: 'text', text: '蓝鲸 314159' }] } },
    sourceEventSeqs: [0],
  })
  assert.equal(isRecallCall(logs.get('A')[0]), true)
  const saved = await workflow.save({ requestId: 'wrapper-save', expectedRevisionId: null, draft }, a)
  await workflow.handoff({ requestId: 'wrapper-handoff', expectedRevisionId: saved.revisionId }, a)
  const b = create('B')
  await workflow.resume({ taskId: 'v1' }, b)
  const found = await workflow.search({ query: '314159' }, b)
  assert.equal(found.results.length, 0)
  assert.ok(!found.results.some(result => result.type === 'tool/result'))
})

test('recall_status reports the loaded entry, entry digest and schema version', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-status-'))
  const previous = process.env.SESSIONRECALL_DATA_DIR
  process.env.SESSIONRECALL_DATA_DIR = join(root, 'data')
  const tools = []
  const cleanups = []
  const ctx = {
    tools: { register(definition) { tools.push(definition) } },
    effect(factory) { cleanups.push(factory()) },
    on() { return () => {} },
    sessions: { get() { return undefined }, async flush() { return true } },
    sessionQuery: { async observeSession() { throw new Error('not used') } },
    sessionPersistence: { open() {} },
  }
  try {
    apply(ctx)
    const status = tools.find(tool => tool.name === 'recall_status')
    assert.ok(status)
    const value = JSON.parse(await status.execute({}, {}))
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(value.bundleVersion, manifest.version)
    assert.equal(value.schemaVersion, 6)
    assert.ok(value.entry.replaceAll('\\', '/').endsWith('dist/dsh-adapter/index.js'))
    assert.match(value.entrySha256, /^[0-9a-f]{64}$/)
    assert.equal(tools.filter(tool => tool.name.startsWith('recall_')).length, 13)
    const resume = tools.find(tool => tool.name === 'recall_resume')
    assert.deepEqual(Object.keys(resume.parameters.properties).sort(), ['confirmSelection', 'includeGapChecks', 'includeHotSlice', 'taskId'])
    assert.match(resume.description, /confirm/i)
    const expand = tools.find(tool => tool.name === 'recall_expand')
    assert.deepEqual(Object.keys(expand.parameters.properties).sort(), ['evidenceId', 'limit', 'maxDepth', 'relationTypes'])
    assert.deepEqual(expand.parameters.required, ['evidenceId'])
    const relationPropose = tools.find(tool => tool.name === 'recall_relation_propose')
    assert.deepEqual(relationPropose.parameters.required, ['requestId', 'proposals'])
  } finally {
    for (const cleanup of cleanups) cleanup()
    if (previous === undefined) delete process.env.SESSIONRECALL_DATA_DIR
    else process.env.SESSIONRECALL_DATA_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('startup hint listener skips resumes, subagents, bound and unregistered sessions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-startup-'))
  const project = join(root, 'project')
  const other = join(root, 'other')
  const data = join(root, 'data')
  mkdirSync(project)
  mkdirSync(other)
  const previousData = process.env.SESSIONRECALL_DATA_DIR
  const previousHost = process.env.SESSIONRECALL_HOST_STORE_ID
  process.env.SESSIONRECALL_DATA_DIR = data
  process.env.SESSIONRECALL_HOST_STORE_ID = 'startup-host'
  const setup = new MemoryStore(data)
  try {
    setup.registerProject('p', project)
    setup.addTask('p', 'v1')
    setup.bind({ host: 'startup-host', session: 'bound', project: 'p', task: 'v1' })
  } finally {
    setup.close()
  }
  const listeners = []
  const cleanups = []
  const ctx = {
    tools: { register() {} },
    effect(factory) { cleanups.push(factory()) },
    on(event, listener) { if (event === 'agent/created') listeners.push(listener); return () => {} },
    sessions: { get() { return undefined }, async flush() { return true } },
    sessionQuery: { async observeSession() { throw new Error('not used') } },
    sessionPersistence: { open() {} },
  }
  const messages = []
  const makeAgent = (id, cwd, header = {}) => ({
    session: { id, header: { cwd, ...header } },
    inject(message) { messages.push(message) },
  })
  try {
    apply(ctx)
    assert.equal(listeners.length, 1)
    const created = listeners[0]
    const fresh = makeAgent('fresh', project)
    created({ agent: fresh, source: 'startup' })
    created({ agent: fresh, source: 'startup' })
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source.kind, startupSource)
    assert.equal(messages[0].content[0].text, startupHint)
    assert.match(startupHint, /recall_resume with no taskId/)
    assert.match(startupHint, /If this is new work, proceed normally/)
    assert.ok(!startupHint.includes('fixture'))
    assert.ok(!startupHint.includes('\\') && !startupHint.includes('/'))
    created({ agent: makeAgent('resume', project), source: 'resume' })
    created({ agent: makeAgent('bound', project), source: 'startup' })
    created({ agent: makeAgent('subagent', project, { origin: 'subagent' }), source: 'startup' })
    created({ agent: makeAgent('seeded', project, { isSeeded: true }), source: 'startup' })
    created({ agent: makeAgent('unregistered', other), source: 'startup' })
    created({ agent: makeAgent('nocwd', undefined), source: 'startup' })
    assert.equal(messages.length, 1)
  } finally {
    for (const cleanup of cleanups) cleanup()
    if (previousData === undefined) delete process.env.SESSIONRECALL_DATA_DIR
    else process.env.SESSIONRECALL_DATA_DIR = previousData
    if (previousHost === undefined) delete process.env.SESSIONRECALL_HOST_STORE_ID
    else process.env.SESSIONRECALL_HOST_STORE_ID = previousHost
    rmSync(root, { recursive: true, force: true })
  }
})

test('candidate discovery lists tasks without reading a draft', async t => {
  const { workflow, store, create, appendEvent, userMessage, invoke } = harness(t)
  const binding = { host: 'testhost', session: 'seed', project: 'p', task: 'v1' }
  const marked = { ...draft, objective: 'MARKER_OBJECTIVE_SHOULD_NOT_LEAK' }
  store.save(binding, null, marked, {
    binding, operation: 'save', requestId: 'seed-draft', input: { expected: null, draft: marked },
  })
  const exec = create('A', null)
  const discovered = await workflow.resume({}, exec)
  assert.equal(discovered.projectId, 'p')
  assert.equal(discovered.candidates.length, 2)
  assert.equal(store.getBinding('testhost', 'A'), undefined)
  assert.ok(!('taskDraft' in discovered))
  assert.ok(!('lastHandoff' in discovered))
  assert.ok(!JSON.stringify(discovered).includes('MARKER_OBJECTIVE_SHOULD_NOT_LEAK'))
  const guess = await workflow.resume({ taskId: 'v1' }, invoke(exec))
  assert.equal(guess.confirmationRequired, true)
  assert.equal(store.getBinding('testhost', 'A'), undefined)
  assert.ok(!('taskDraft' in guess))
  assert.ok(!JSON.stringify(guess).includes('MARKER_OBJECTIVE_SHOULD_NOT_LEAK'))
  appendEvent('A', 'turn/start', { turn: 1 })
  appendEvent('A', 'user/message', userMessage('resume task v1'))
  const selected = await workflow.resume({ taskId: 'v1' }, invoke(exec))
  assert.equal(selected.taskDraft.draft.objective, 'MARKER_OBJECTIVE_SHOULD_NOT_LEAK')
})

const confirmationForms = ['resume task v1', 'confirm task v1', '确认任务 v1', '继续任务 v1']

function seedMarkedDraft(store) {
  const seed = { host: 'testhost', session: 'seed', project: 'p', task: 'v1' }
  const marked = { ...draft, objective: 'MARKER_OBJECTIVE_SHOULD_NOT_LEAK' }
  store.save(seed, null, marked, {
    binding: seed, operation: 'save', requestId: 'seed-marker', input: { expected: null, draft: marked },
  })
}

test('exact confirmation grammar rejects prose, quotes and partial matches', () => {
  for (const form of confirmationForms) assert.equal(parseTaskConfirmation(form), 'v1', form)
  assert.equal(parseTaskConfirmation('  resume task v1\n'), 'v1')
  assert.equal(parseTaskConfirmation('Resume Task v1'), 'v1')
  // Parsing extracts any well-formed ID; authorization separately compares it with the requested task.
  assert.equal(parseTaskConfirmation('resume task other'), 'other')
  assert.equal(parseTaskConfirmation('确认任务 walkcalc'), 'walkcalc')
  for (const text of ['resume task v1 please', '> resume task v1', '"resume task v1"',
    'please resume task v1', 'resume task', 'resumetask v1', 'resume task v1!',
    'resume task v1\nresume task v1', '']) {
    assert.equal(parseTaskConfirmation(text), undefined, text)
  }
})

test('first binding needs the newest real user message of the open turn', async t => {
  const { workflow, store, create, appendEvent, userMessage, invoke, setInherited } = harness(t)
  seedMarkedDraft(store)
  const attempt = async (id, prepare) => {
    const exec = create(id, null)
    prepare(id)
    const result = await workflow.resume({ taskId: 'v1' }, invoke(exec))
    return { result, binding: store.getBinding('testhost', id) }
  }
  const turn = id => appendEvent(id, 'turn/start', { turn: 1 })
  const say = (id, text, source) => appendEvent(id, 'user/message', userMessage(text, source))

  // A model guess with no user message stays unbound and reads nothing.
  const guess = await workflow.resume({ taskId: 'v1' }, invoke(create('none', null)))
  assert.equal(guess.confirmationRequired, true)
  assert.equal(guess.reason, 'confirmation-required')
  assert.equal(store.getBinding('testhost', 'none'), undefined)
  assert.ok(!('taskDraft' in guess) && !('lastHandoff' in guess))
  assert.ok(!JSON.stringify(guess).includes('MARKER_OBJECTIVE_SHOULD_NOT_LEAK'))
  assert.deepEqual(guess.candidates.map(candidate => candidate.id), ['unrelated', 'v1'])
  assert.match(guess.nativeSelection, /confirmSelection/)
  assert.match(guess.howToConfirm, /confirmSelection/)
  assert.match(guess.howToConfirm, /resume task/)

  // The newest real user message decides, even when it is unusable.
  const prose = await attempt('prose', id => {
    turn(id)
    say(id, 'resume task v1')
    say(id, 'please resume task v1 now')
  })
  assert.equal(prose.result.confirmationRequired, true)
  assert.equal(prose.binding, undefined)

  const wrongId = await attempt('wrong', id => { turn(id); say(id, 'resume task other') })
  assert.equal(wrongId.result.confirmationRequired, true)
  assert.equal(wrongId.binding, undefined)

  const closedTurn = await attempt('closed', id => {
    turn(id)
    say(id, 'resume task v1')
    appendEvent(id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    turn(id)
    appendEvent(id, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'continuing' }] } })
  })
  assert.equal(closedTurn.result.confirmationRequired, true)
  assert.equal(closedTurn.binding, undefined)

  const injected = await attempt('injected', id => {
    turn(id)
    say(id, 'resume task v1', { kind: startupSource })
    say(id, 'resume task v1', { kind: 'user-question-reply' })
  })
  assert.equal(injected.result.confirmationRequired, true)

  const image = await attempt('image', id => {
    turn(id)
    appendEvent(id, 'user/message', {
      role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'resume task v1' }, { type: 'image', attachmentId: 'a1' }],
    })
  })
  assert.equal(image.result.confirmationRequired, true)

  const blank = await attempt('blank', id => {
    turn(id)
    appendEvent(id, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '  ' }] })
  })
  assert.equal(blank.result.confirmationRequired, true)

  const forged = await attempt('forged', id => {
    turn(id)
    appendEvent(id, 'tool/result', { message: { content: [{ type: 'text', text: 'resume task v1' }] } })
  })
  assert.equal(forged.result.confirmationRequired, true)

  for (const [id] of [['inherited']]) {
    const exec = create(id, null)
    turn(id)
    say(id, 'resume task v1')
    setInherited(id, 2)
    const result = await workflow.resume({ taskId: 'v1' }, invoke(exec))
    assert.equal(result.confirmationRequired, true)
    assert.equal(store.getBinding('testhost', id), undefined)
  }

  // No recorded call for this invocation, or a mismatched one, fails closed.
  const bare = create('bare', null)
  turn('bare')
  say('bare', 'resume task v1')
  assert.equal((await workflow.resume({ taskId: 'v1' }, bare)).confirmationRequired, true)
  const mismatched = await workflow.resume({ taskId: 'v1' }, { ...invoke(create('mismatch', null)), callId: 'forged-call' })
  assert.equal(mismatched.confirmationRequired, true)

  // A complete command in the open turn, before this call, binds and reads state.
  for (const form of confirmationForms) {
    const id = 'ok-' + confirmationForms.indexOf(form)
    const exec = create(id, null)
    turn(id)
    say(id, form)
    const state = await workflow.resume({ taskId: 'v1' }, invoke(exec))
    assert.equal(state.taskId, 'v1', form)
    assert.equal(state.taskDraft.draft.objective, 'MARKER_OBJECTIVE_SHOULD_NOT_LEAK', form)
    assert.equal(store.getBinding('testhost', id).task, 'v1', form)
  }

  // A bound Session keeps working, and cross-task access stays rejected.
  const bound = create('bound')
  const reopened = await workflow.resume({}, bound)
  assert.equal(reopened.taskDraft.draft.objective, 'MARKER_OBJECTIVE_SHOULD_NOT_LEAK')
  await assert.rejects(workflow.resume({ taskId: 'unrelated' }, bound), /different task/)
})

test('native selection binds only one exact offered option', async t => {
  const { workflow, store, create, setQuestions } = harness(t)
  seedMarkedDraft(store)
  const subagent = create('sub', null)
  subagent.agent.session.header.origin = 'subagent'

  const unavailable = await workflow.resume({ confirmSelection: true }, create('noservice', null))
  assert.equal(unavailable.reason, 'user-questions-unavailable')
  assert.equal(unavailable.bound, false)
  assert.ok(!JSON.stringify(unavailable).includes('confirmSelection'))
  assert.equal(store.getBinding('testhost', 'noservice'), undefined)

  const subagentResult = await workflow.resume({ confirmSelection: true }, subagent)
  assert.equal(subagentResult.reason, 'subagent-session')
  assert.equal(store.getBinding('testhost', 'sub'), undefined)

  let asked
  setQuestions(async request => {
    asked = request.questions[0]
    return { answers: [{ id: confirmationQuestionId, selected: ['v1'] }] }
  })
  const picked = await workflow.resume({ confirmSelection: true }, create('P', null))
  assert.equal(asked.id, confirmationQuestionId)
  assert.deepEqual(asked.options.map(option => option.label),
    ['unrelated', 'v1', newWorkLabel, cancelLabel])
  assert.equal(picked.taskId, 'v1')
  assert.equal(picked.taskDraft.draft.objective, 'MARKER_OBJECTIVE_SHOULD_NOT_LEAK')

  const refused = async (answer, id) => {
    setQuestions(async () => answer)
    const result = await workflow.resume({ confirmSelection: true }, create(id, null))
    assert.equal(store.getBinding('testhost', id), undefined, id)
    return result
  }
  const declined = await refused({ answers: [{ id: confirmationQuestionId, selected: [cancelLabel] }] }, 'cancel')
  assert.equal(declined.reason, 'selection-declined')
  assert.equal(declined.bound, false)
  assert.match(declined.note, /stays unbound/)
  assert.ok(!JSON.stringify(declined).includes('confirmSelection'))
  assert.equal((await refused({ answers: [{ id: confirmationQuestionId, selected: [newWorkLabel] }] }, 'newwork')).reason,
    'selection-declined')
  assert.equal((await refused({ answers: [{ id: confirmationQuestionId, selected: [], custom: 'v1' }] }, 'custom')).reason,
    'selection-invalid')
  assert.equal((await refused({ answers: [{ id: 'other-question', selected: ['v1'] }] }, 'wrongquestion')).reason,
    'selection-invalid')
  assert.equal((await refused({ answers: [{ id: confirmationQuestionId, selected: ['v1', 'unrelated'] }] }, 'multi')).reason,
    'selection-invalid')
  assert.equal((await refused({ answers: [{ id: confirmationQuestionId, selected: ['not-a-task'] }] }, 'unknown')).reason,
    'selection-invalid')
  const broken = await refused(Promise.reject(new Error('NO_PROVIDER')), 'broken')
  assert.equal(broken.reason, 'user-questions-unavailable')
  assert.ok(!JSON.stringify(broken).includes('MARKER_OBJECTIVE_SHOULD_NOT_LEAK'))

  // Cancelling an aborted request surfaces the abort instead of a refusal.
  const controller = new AbortController()
  setQuestions(async () => { controller.abort(); throw new Error('late') })
  const aborted = create('aborted', null)
  await assert.rejects(workflow.resume({ confirmSelection: true }, { ...aborted, signal: controller.signal }), /abort/i)
  assert.equal(store.getBinding('testhost', 'aborted'), undefined)

  // Too many candidates keeps the typed command as the only path.
  for (const task of ['t1', 't2', 't3', 't4', 't5']) store.addTask('p', task)
  let asked2 = false
  setQuestions(async () => { asked2 = true; return { answers: [] } })
  const crowded = await workflow.resume({ confirmSelection: true }, create('crowded', null))
  assert.equal(crowded.reason, 'too-many-candidates')
  assert.equal(asked2, false)
  assert.ok(!JSON.stringify(crowded).includes('confirmSelection'))
})

test('moving the project root during the question refuses the binding', async t => {
  const { root, workflow, store, create, setQuestions } = harness(t)
  const moved = create('moved', null)
  const newRoot = join(root, 'relocated')
  mkdirSync(newRoot)
  setQuestions(async () => {
    store.registerProject('p', newRoot, true)
    return { answers: [{ id: confirmationQuestionId, selected: ['v1'] }] }
  })
  const changed = await workflow.resume({ confirmSelection: true }, moved)
  assert.equal(changed.reason, 'project-changed')
  assert.equal(changed.bound, false)
  assert.equal(store.getBinding('testhost', 'moved'), undefined)
})

test('one confirmation dialogue per Session and no rebinding after the answer', async t => {
  const { workflow, store, create, setQuestions, bind } = harness(t)
  const exec = create('A', null)
  let release
  const gate = new Promise(resolve => { release = resolve })
  let asked = 0
  let started
  const opened = new Promise(resolve => { started = resolve })
  setQuestions(async () => {
    asked++
    started()
    await gate
    return { answers: [{ id: confirmationQuestionId, selected: ['v1'] }] }
  })
  const first = workflow.resume({ confirmSelection: true }, exec)
  await opened
  const second = await workflow.resume({ confirmSelection: true }, exec)
  assert.equal(second.reason, 'selection-in-progress')
  assert.equal(asked, 1)
  release()
  const settled = await first
  assert.equal(settled.taskId, 'v1')
  assert.equal(store.getBinding('testhost', 'A').task, 'v1')

  // A concurrent binding while the question is open must not be overwritten.
  const racing = create('B', null)
  let release2
  const gate2 = new Promise(resolve => { release2 = resolve })
  let opened2
  const asking2 = new Promise(resolve => { opened2 = resolve })
  setQuestions(async () => {
    opened2()
    await gate2
    bind('B', 'unrelated')
    return { answers: [{ id: confirmationQuestionId, selected: ['v1'] }] }
  })
  const pending = workflow.resume({ confirmSelection: true }, racing)
  const outcome = pending.then(value => ({ value }), error => ({ error }))
  await asking2
  const held = await workflow.resume({ confirmSelection: true }, racing)
  assert.equal(held.reason, 'selection-in-progress')
  release2()
  const settledRace = await outcome
  assert.match(String(settledRace.error?.message), /different task/)
  assert.equal(store.getBinding('testhost', 'B').task, 'unrelated')
})

test('persisted startup hint is excluded from keyword evidence', async t => {
  const { workflow, create, logs } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const phrase = 'startup hint unique marker 847291'
  logs.get('A').push({
    seq: 0, type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: phrase }], source: { kind: startupSource } },
  })
  const saved = await workflow.save({ requestId: 'startup-save', expectedRevisionId: null, draft }, a)
  await workflow.handoff({ requestId: 'startup-handoff', expectedRevisionId: saved.revisionId }, a)
  const b = create('B')
  await workflow.resume({ taskId: 'v1' }, b)
  assert.equal((await workflow.search({ query: '847291' }, b)).results.length, 0)
})

test('JSONL import rejects resource pointers to themselves', async t => {
  const { root, store, workflow, create } = harness(t)
  const session = create('A')
  await workflow.resume({ taskId: 'v1' }, session)
  store.addResource('p', 'v1', '自身', '自身正文')
  const path = join(root, 'self.jsonl')
  exportBackup(store, path)
  const base = readFileSync(path, 'utf8').trimEnd().split('\n')
  base.pop()
  const header = JSON.parse(base.shift())
  const rows = base.map(line => JSON.parse(line))
  for (const field of [6, 12]) {
    const changed = rows.map(row => {
      if (row.table !== 'resources') return canonical(row)
      const values = [...row.values]
      values[field] = values[0]
      return canonical({ table: row.table, values })
    })
    const payload = [canonical(header), ...changed].join('\n') + '\n'
    const badPath = join(root, `self-${field}.jsonl`)
    writeFileSync(badPath, payload + canonical({ rows: changed.length, sha256: sha256(payload) }) + '\n')
    const restored = new MemoryStore(join(root, `self-${field}`))
    try {
      assert.throws(() => importBackup(restored, badPath), /inconsistent references/)
    } finally {
      restored.close()
    }
  }
})

test('JSONL import rejects cross-scope resource pointers', async t => {
  const { root, store, workflow, create } = harness(t)
  const session = create('A')
  await workflow.resume({ taskId: 'v1' }, session)
  store.addResource('p', null, '项目级', '项目级正文')
  store.addResource('p', 'v1', '任务级', '任务级正文')
  const path = join(root, 'scope.jsonl')
  exportBackup(store, path)
  const base = readFileSync(path, 'utf8').trimEnd().split('\n')
  base.pop()
  const header = JSON.parse(base.shift())
  const rows = base.map(line => JSON.parse(line))
  const resources = rows.filter(row => row.table === 'resources')
  const projectResource = resources.find(row => row.values[2] === null)
  const taskResource = resources.find(row => row.values[2] === 'v1')
  for (const field of [6, 12]) {
    const changed = rows.map(row => {
      if (row !== taskResource) return canonical(row)
      const values = [...row.values]
      values[field] = projectResource.values[0]
      return canonical({ table: row.table, values })
    })
    const payload = [canonical(header), ...changed].join('\n') + '\n'
    const badPath = join(root, `scope-${field}.jsonl`)
    writeFileSync(badPath, payload + canonical({ rows: changed.length, sha256: sha256(payload) }) + '\n')
    const restored = new MemoryStore(join(root, `scope-${field}`))
    try {
      assert.throws(() => importBackup(restored, badPath), /inconsistent references/)
    } finally {
      restored.close()
    }
  }
})

test('operator CLI records writer/source and reports missing source files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-cli-'))
  const project = join(root, 'project')
  const data = join(root, 'data')
  mkdirSync(project)
  const store = new MemoryStore(data)
  try {
    store.registerProject('p', project)
    store.addTask('p', 'v1')
  } finally {
    store.close()
  }
  const env = { ...process.env, SESSIONRECALL_DATA_DIR: data }
  const missing = spawnSync(process.execPath, [
    join('dist', 'admin.js'), 'resource-add', 'p', 'v1', 'missing', join(root, 'missing.md'),
  ], { env, encoding: 'utf8' })
  assert.equal(missing.error, undefined)
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /Source file does not exist/)

  const source = join(root, 'source.md')
  writeFileSync(source, 'CLI 正文')
  const added = spawnSync(process.execPath, [
    join('dist', 'admin.js'), 'resource-add', 'p', 'v1', 'CLI 资料', source,
  ], { env, encoding: 'utf8' })
  assert.equal(added.error, undefined)
  assert.equal(added.status, 0, added.stderr)
  const receipt = JSON.parse(added.stdout)
  const binding = { host: 'testhost', session: 'A', project: 'p', task: 'v1' }
  const reopened = new MemoryStore(data)
  try {
    const evidence = reopened.evidence(binding, receipt.evidenceId)
    assert.equal(evidence.writer, userInfo().username)
    assert.equal(evidence.sourceSession, null)
    assert.equal(evidence.legacy, false)
  } finally {
    reopened.close()
  }
  const withdrawn = spawnSync(process.execPath, [
    join('dist', 'admin.js'), 'resource-withdraw', 'p', 'v1', receipt.evidenceId,
  ], { env, encoding: 'utf8' })
  assert.equal(withdrawn.error, undefined)
  assert.equal(withdrawn.status, 0, withdrawn.stderr)
  const result = JSON.parse(withdrawn.stdout)
  assert.equal(result.withdrawnBy, userInfo().username)
  assert.equal(result.alreadyWithdrawn, false)
  const final = new MemoryStore(data)
  try {
    assert.equal(final.evidence(binding, receipt.evidenceId).state, 'withdrawn')
  } finally {
    final.close()
    rmSync(root, { recursive: true, force: true })
  }
})

const tutorialSections = ['类型', '适用范围', '关键词', '何时使用', '操作步骤', '验证方式', '例外或停止条件', '来源']
function tutorialBody({ newline = '\n', type = '工具问题', omit, empty, duplicate } = {}) {
  const values = {
    '类型': type,
    '适用范围': '本项目的本地开发环境；不适用于生产。',
    '关键词': '蓝鲸, 314159, 端口占用',
    '何时使用': '用户明确要求查询已存教程时。',
    '操作步骤': '1. 打开证据\n2. 核对参数',
    '验证方式': '最后一次验证：2026-11-25，已复测。',
    '例外或停止条件': '需要生产权限时停止并交回用户。',
    '来源': '本次会话的工具输出。',
  }
  const lines = [tutorialMarker]
  for (const name of tutorialSections) {
    if (name === omit) continue
    lines.push(`## ${name}`, name === empty ? '' : values[name])
    if (name === duplicate) lines.push(`## ${name}`, values[name])
  }
  return lines.join(newline)
}

test('tutorial resources keep the marked template and answer only explicit queries', async t => {
  const { workflow, store, create } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)

  const ordinary = store.addResource('p', 'v1', '普通资料', '蓝鲸 常规说明 314159')
  await assert.rejects(workflow.resourceSave({
    label: '缺节', body: tutorialBody({ omit: '验证方式' }), requestId: 'tut-bad-missing',
  }, a), /Tutorial/)
  await assert.rejects(workflow.resourceSave({
    label: '空节', body: tutorialBody({ empty: '操作步骤' }), requestId: 'tut-bad-empty',
  }, a), /Tutorial/)
  await assert.rejects(workflow.resourceSave({
    label: '重复节', body: tutorialBody({ duplicate: '来源' }), requestId: 'tut-bad-duplicate',
  }, a), /Tutorial/)
  await assert.rejects(workflow.resourceSave({
    label: '坏类型', body: tutorialBody({ type: '其他类型' }), requestId: 'tut-bad-kind',
  }, a), /Tutorial/)
  assert.throws(() => store.addResource('p', 'v1', 'CLI 坏教程', tutorialBody({ omit: '来源' })), /Tutorial/)
  assert.doesNotThrow(() => validateTutorialBody(tutorialMarker
    + '\n## 类型\n工具问题\n## 适用范围\nx\n## 关键词\nx\n## 何时使用\nx'
    + '\n## 操作步骤\n```markdown\n## 来源\n## 类型\n```\n## 验证方式\nx\n## 例外或停止条件\nx\n## 来源\nx'))
  assert.throws(() => validateTutorialBody(tutorialMarker
    + '\n## 类型\n工具问题\n## 适用范围\nx\n## 关键词\nx\n## 何时使用\nx'
    + '\n## 操作步骤\n```markdown\n## 来源\n```\n## 验证方式\nx\n## 例外或停止条件\nx'), /requires a "## 来源"/)
  assert.throws(() => validateTutorialBody(tutorialMarker
    + '\n## 类型\n工具问题\n## 适用范围\nx\n## 关键词\nx\n## 何时使用\nx'
    + '\n## 操作步骤\n```text\n```js\n## 来源\n```\n## 验证方式\nx\n## 例外或停止条件\nx'), /requires a "## 来源"/)
  assert.throws(() => validateTutorialBody(tutorialMarker
    + '\n## 类型\n工具问题\n## 适用范围\nx\n## 关键词\nx\n## 何时使用\nx'
    + '\n## 操作步骤\n~~~\n~~~示例\n## 来源\n~~~\n## 验证方式\nx\n## 例外或停止条件\nx'), /requires a "## 来源"/)

  const ids = {}
  for (const [index, kind] of ['工具问题', '用户习惯', '项目流程'].entries()) {
    const saved = await workflow.resourceSave({
      label: `教程 ${kind}`,
      body: tutorialBody({ type: kind, newline: index === 1 ? '\r\n' : '\n' }),
      requestId: `tut-good-${index}`,
    }, a)
    ids[kind] = saved.evidenceId
  }

  const normal = await workflow.search({ query: '蓝鲸' }, a)
  assert.deepEqual(normal.results.map(result => result.evidenceId), [ordinary.evidenceId])
  assert.ok(!JSON.stringify(normal).includes(tutorialMarker))
  const resourceOnly = await workflow.search({ query: '蓝鲸', sourceType: 'resource' }, a)
  assert.deepEqual(resourceOnly.results.map(result => result.evidenceId), [ordinary.evidenceId])

  const listed = await workflow.resourceList({ limit: 50 }, a)
  assert.equal(listed.total, 1)
  assert.deepEqual(listed.items.map(item => item.evidenceId), [ordinary.evidenceId])

  const tutorials = []
  let offset = 0
  let total
  while (offset !== null) {
    const page = await workflow.resourceList({ limit: 2, offset, tutorialOnly: true }, a)
    total ??= page.total
    tutorials.push(...page.items.map(item => item.evidenceId))
    offset = page.next
  }
  assert.equal(total, 3)
  assert.deepEqual(new Set(tutorials), new Set(Object.values(ids)))

  const explicit = await workflow.search({ query: '蓝鲸', tutorialOnly: true }, a)
  assert.equal(explicit.results.length, 3)
  assert.ok(explicit.results.every(result => Object.values(ids).includes(result.evidenceId)))
  assert.ok(explicit.results.every(result => result.sourceType === 'resource'))
  const explicitResource = await workflow.search({ query: '蓝鲸', tutorialOnly: true, sourceType: 'resource' }, a)
  assert.equal(explicitResource.results.length, 3)
  await assert.rejects(workflow.search({ query: '蓝鲸', tutorialOnly: true, sessionId: 'A' }, a), /sessionId/)
  await assert.rejects(workflow.search({ query: '蓝鲸', tutorialOnly: true, sourceType: 'tool-result' }, a), /sourceType/)
  await assert.rejects(workflow.search({ query: '蓝鲸', tutorialOnly: 'yes' }, a), /boolean/)

  const l0 = await workflow.read({ evidenceId: ids['工具问题'] }, a)
  assert.equal(l0.layer, 'L0')
  assert.ok(l0.preview.startsWith(tutorialMarker))
  const l1 = await workflow.read({ evidenceId: ids['用户习惯'], layer: 'L1' }, a)
  assert.equal(l1.layer, 'L1')
  assert.ok(l1.headings.includes('## 来源'))
  const l2 = await workflow.read({ evidenceId: ids['项目流程'], layer: 'L2' }, a)
  assert.equal(l2.text, tutorialBody({ type: '项目流程' }))
})

test('tutorial versions keep their marker, scope and hot-slice boundaries', async t => {
  const { workflow, store, create } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const first = await workflow.resourceSave({ label: '教程', body: tutorialBody(), requestId: 'tut-v1' }, a)
  const second = await workflow.resourceSave({
    label: '教程', body: tutorialBody({ type: '项目流程' }), parent: first.evidenceId, requestId: 'tut-v2',
  }, a)
  assert.equal(second.parent, first.evidenceId)
  const only = await workflow.search({ query: '蓝鲸', tutorialOnly: true }, a)
  assert.deepEqual(only.results.map(result => result.evidenceId), [second.evidenceId])

  const ordinary = store.addResource('p', 'v1', '普通资源', '无关正文')
  await assert.rejects(workflow.resourceSave({
    label: '普通转教程', body: tutorialBody(), parent: ordinary.evidenceId, requestId: 'tut-mismatch-1',
  }, a), /Tutorial marker/)
  await assert.rejects(workflow.resourceSave({
    label: '教程去标记', body: '没有标记的正文', parent: second.evidenceId, requestId: 'tut-mismatch-2',
  }, a), /Tutorial marker/)

  const converted = store.addResource('p', 'v1', '整理成教程', tutorialBody({ type: '用户习惯' }))
  const projectTutorial = store.addResource('p', null, '项目教程', tutorialBody({ type: '项目流程' }))

  const b = create('B', 'unrelated')
  await workflow.resume({ taskId: 'unrelated' }, b)
  const visible = await workflow.search({ query: '蓝鲸', tutorialOnly: true }, b)
  assert.deepEqual(visible.results.map(result => result.evidenceId), [projectTutorial.evidenceId])

  const other = { host: 'testhost', session: 'X', project: 'q', task: 'unrelated' }
  assert.equal(store.evidence(other, projectTutorial.evidenceId), undefined)
  assert.equal(store.search(other, '蓝鲸', 10, undefined, undefined, true).length, 0)
  assert.equal(store.resources(other, 10, 0, true).total, 0)

  store.withdrawResource('p', null, projectTutorial.evidenceId, 'operator')
  assert.equal((await workflow.search({ query: '蓝鲸', tutorialOnly: true }, b)).results.length, 0)
  const withdrawn = await workflow.read({ evidenceId: projectTutorial.evidenceId, layer: 'L0' }, b)
  assert.equal(withdrawn.state, 'withdrawn')

  const plain = store.addResource('p', 'v1', '普通一', '普通正文一')
  await workflow.save({ requestId: 'tut-hot', expectedRevisionId: null,
    draft: { ...draft, evidenceIds: [first.evidenceId, second.evidenceId, converted.evidenceId, plain.evidenceId] } }, a)
  const state = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(state.hotSlice.length, 1)
  assert.equal(state.hotSlice[0].evidenceId, plain.evidenceId)
  assert.equal(state.hotSliceStatus.reason, 'some-tutorial-reference-only')
  assert.ok(!JSON.stringify(state).includes(tutorialMarker))
})

test('tutorial-only search never reads host events', async t => {
  const { workflow, create, append, hostQueries } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  append('A', '教程指引 蓝鲸 314159', 'assistant/message')
  const empty = await workflow.search({ query: '蓝鲸', tutorialOnly: true }, a)
  assert.deepEqual(empty.results, [])
  assert.equal(hostQueries(), 0)
  const saved = await workflow.resourceSave({ label: '缓存教程', body: tutorialBody(), requestId: 'tut-host' }, a)
  assert.equal(hostQueries(), 0)
  const found = await workflow.search({ query: '蓝鲸', tutorialOnly: true }, a)
  assert.deepEqual(found.results.map(result => result.evidenceId), [saved.evidenceId])
  assert.equal(hostQueries(), 0)
  const normal = await workflow.search({ query: '蓝鲸' }, a)
  assert.ok(normal.results.some(result => result.type === 'assistant/message'))
  assert.equal(hostQueries(), 1)
})

test('operator CLI accepts a marked tutorial and rejects a broken template', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-cli-tutorial-'))
  const project = join(root, 'project')
  const data = join(root, 'data')
  mkdirSync(project)
  const store = new MemoryStore(data)
  try {
    store.registerProject('p', project)
    store.addTask('p', 'v1')
  } finally {
    store.close()
  }
  const env = { ...process.env, SESSIONRECALL_DATA_DIR: data }
  const good = join(root, 'tutorial.md')
  writeFileSync(good, tutorialBody(), 'utf8')
  const added = spawnSync(process.execPath, [
    join('dist', 'admin.js'), 'resource-add', 'p', '-', '项目教程', good,
  ], { env, encoding: 'utf8' })
  assert.equal(added.error, undefined)
  assert.equal(added.status, 0, added.stderr)
  const receipt = JSON.parse(added.stdout)
  const binding = { host: 'testhost', session: 'A', project: 'p', task: 'v1' }
  const reopened = new MemoryStore(data)
  try {
    assert.equal(reopened.evidence(binding, receipt.evidenceId).scope, 'project')
    assert.equal(reopened.resources(binding, 10, 0).total, 0)
    assert.equal(reopened.resources(binding, 10, 0, true).total, 1)
  } finally {
    reopened.close()
  }

  const bad = join(root, 'broken.md')
  writeFileSync(bad, tutorialBody({ omit: '关键词' }), 'utf8')
  const rejected = spawnSync(process.execPath, [
    join('dist', 'admin.js'), 'resource-add', 'p', 'v1', '坏教程', bad,
  ], { env, encoding: 'utf8' })
  assert.equal(rejected.error, undefined)
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /Tutorial/)
  rmSync(root, { recursive: true, force: true })
})

test('recall_expand and recall_relation_propose follow the bound task and shared approval', async t => {
  const { workflow, store, create } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const source = await workflow.resourceSave({ label: '方案', body: 'alpha 314159', requestId: 'rel-source' }, a)
  const target = await workflow.resourceSave({ label: '实现', body: 'beta 271828', requestId: 'rel-target' }, a)
  const proposals = [{
    source: source.evidenceId, target: target.evidenceId, type: 'implements', reason: '实现对应方案',
    citations: [{ evidenceId: source.evidenceId, quote: '314159' }],
  }]
  const proposed = await workflow.relationPropose({ requestId: 'rel-1', proposals }, a)
  assert.equal(proposed.relations[0].status, 'pending')
  assert.equal((await workflow.expand({ evidenceId: source.evidenceId }, a)).results.length, 0)

  // Approval stays in the CLI; this test supplies the same shared-store call.
  const scope = { project: 'p', task: 'v1' }
  const reviewed = store.reviewRelations(scope, { batchId: proposed.batchId })
  store.approveRelations(scope, { batchId: proposed.batchId },
    { approver: 'operator', reviewDigest: reviewed.reviewDigest })
  const expanded = await workflow.expand({ evidenceId: source.evidenceId }, a)
  assert.equal(expanded.results[0].evidenceId, target.evidenceId)
  assert.equal(expanded.results[0].path[0].direction, 'forward')
  assert.deepEqual(expanded.results[0].path[0].refs,
    [{ evidenceId: source.evidenceId, quote: '314159' }])
  assert.deepEqual(await workflow.relationPropose({ requestId: 'rel-1', proposals }, a), proposed)

  const b = create('B', 'unrelated')
  await workflow.resume({ taskId: 'unrelated' }, b)
  await assert.rejects(workflow.expand({ evidenceId: source.evidenceId }, b), /unavailable/)
  await assert.rejects(workflow.relationPropose({ requestId: 'rel-2', proposals: [{
    source: source.evidenceId, target: target.evidenceId, type: 'related_to', reason: '越权',
    citations: [{ evidenceId: source.evidenceId, quote: '314159' }],
  }] }, b), /unavailable/)
})

test('hot slice prioritizes draft refs, marks history and supplements from the last handoff', async t => {
  const { workflow, store, create, append } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const draftRef = store.addResource('p', 'v1', 'draft focus', 'draft focus 1111')
  const handoffRef = store.addResource('p', 'v1', 'handoff important', 'handoff important 2222')
  append('A', 'archived tool error EADDRINUSE 3333')
  const saved = await workflow.save({
    requestId: 'hot-order', expectedRevisionId: null,
    draft: { ...draft, next: 'handoff important', evidenceIds: [draftRef.evidenceId] },
  }, a)
  await workflow.handoff({
    requestId: 'hot-order-handoff', expectedRevisionId: saved.revisionId,
    evidenceIds: [handoffRef.evidenceId],
  }, a)

  const resumed = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(resumed.hotSlice.length, 3)
  assert.equal(resumed.hotSlice[0].evidenceId, draftRef.evidenceId)
  assert.equal(resumed.hotSlice[0].source, 'draft')
  assert.equal(resumed.hotSlice[1].evidenceId, handoffRef.evidenceId)
  assert.equal(resumed.hotSlice[1].source, 'handoff')
  assert.equal(resumed.hotSlice[2].source, 'archive')
  assert.equal(resumed.hotSliceStatus.supplemented, 1)
  assert.match(resumed.hotSliceStatus.note, /historical/i)
  for (const item of resumed.hotSlice) {
    assert.equal(item.historical, true)
    assert.match(item.origin.digest, /^[0-9a-f]{64}$/)
  }

  await workflow.save({
    requestId: 'hot-order-stale', expectedRevisionId: saved.revisionId,
    draft: { ...draft, next: 'handoff important', evidenceIds: [draftRef.evidenceId] },
  }, a)
  const stale = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(stale.hotSliceStatus.staleHandoff, true)
  assert.match(stale.hotSliceStatus.note, /newer than the last handoff/)
})

test('hot slice supplements from the last handoff when the draft has no evidence IDs', async t => {
  const { workflow, create, append } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const quiet = await workflow.resume({ taskId: 'v1' }, a)
  assert.equal('gapChecks' in quiet, false)
  const noDraft = await workflow.resume({ taskId: 'v1', includeGapChecks: true }, a)
  assert.equal(noDraft.gapChecks.status, 'no-draft')
  append('A', 'archived failure ENOENT 5555')
  const saved = await workflow.save({
    requestId: 'hot-empty-ids', expectedRevisionId: null, draft: { ...draft, evidenceIds: [] },
  }, a)
  await workflow.handoff({ requestId: 'hot-empty-handoff', expectedRevisionId: saved.revisionId }, a)
  const resumed = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  assert.equal(resumed.hotSlice.length, 1)
  assert.equal(resumed.hotSlice[0].source, 'archive')
  assert.equal(resumed.hotSliceStatus.reason, 'no-evidence-ids')
  assert.equal(resumed.hotSliceStatus.state, 'partial')
  assert.equal(resumed.hotSliceStatus.supplemented, 1)
  assert.match(resumed.hotSliceStatus.note, /not current workspace/i)
})

test('Gaps checks exclude the current revision and leave current files unverified', async t => {
  const { workflow, store, create, project } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  writeFileSync(join(project, 'current.txt'), 'current version 9876')
  const historical = store.addResource('p', 'v1', '历史记录', 'historical version 1234 for current.txt')
  const saved = await workflow.save({
    requestId: 'gap-file', expectedRevisionId: null,
    draft: {
      ...draft,
      gaps: 'Check current.txt compare historical notes with the current file\nInvestigate token-zzz-unknown',
      evidenceIds: [historical.evidenceId],
    },
  }, a)
  const resumed = await workflow.resume({ taskId: 'v1', includeGapChecks: true }, a)
  assert.equal(resumed.gapChecks.status, 'ready')
  assert.equal(resumed.gapChecks.items.length, 2)
  const first = resumed.gapChecks.items[0]
  assert.equal(first.status, 'evidence')
  assert.equal(first.requiresCurrentWorkspace, true)
  assert.equal(first.candidates[0].evidenceId, historical.evidenceId)
  assert.deepEqual(first.candidates[0].read.arguments,
    { evidenceId: historical.evidenceId, layer: 'L2' })
  assert.match(first.action, /current workspace|actual current/i)
  assert.equal(resumed.gapChecks.items[1].status, 'no-hit')
  assert.match(resumed.gapChecks.items[1].action, /current workspace/i)
  assert.equal(JSON.stringify(resumed.gapChecks.items).includes('revision:' + saved.revisionId), false)

  const history = await workflow.read({ evidenceId: historical.evidenceId, layer: 'L2' }, a)
  const current = readFileSync(join(project, 'current.txt'), 'utf8')
  assert.equal(history.text, 'historical version 1234 for current.txt')
  assert.equal(current, 'current version 9876')
  assert.notEqual(history.text, current)
  assert.doesNotMatch(JSON.stringify(resumed.gapChecks), /verified/i)
})

test('hot slice keeps a bounded Unicode budget', async t => {
  const { workflow, store, create } = harness(t)
  const a = create('A')
  await workflow.resume({ taskId: 'v1' }, a)
  const body = '🐋'.repeat(2500)
  const resource = store.addResource('p', 'v1', 'emoji', body)
  await workflow.save({
    requestId: 'hot-unicode', expectedRevisionId: null,
    draft: { ...draft, evidenceIds: [resource.evidenceId] },
  }, a)
  const resumed = await workflow.resume({ taskId: 'v1', includeHotSlice: true }, a)
  const item = resumed.hotSlice[0]
  assert.equal(Array.from(item.text).length, 2000)
  assert.ok(item.text.endsWith('🐋'))
  assert.equal(item.omitted, true)
  assert.equal(item.totalBytes, Buffer.byteLength('emoji\n' + body))
  assert.equal(item.textBytes, Buffer.byteLength(item.text))
})

test('Gaps candidates keep an external original view', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-gap-original-'))
  const project = join(root, 'project')
  const data = join(root, 'memory')
  mkdirSync(project)
  mkdirSync(data)
  const store = new MemoryStore(data)
  t.after(() => {
    store.close()
    rmSync(realpathSync(root), { recursive: true, force: true })
  })
  store.registerProject('p', project)
  store.addTask('p', 'v1')
  const binding = store.bind({ host: 'h', session: 's', project: 'p', task: 'v1' })
  const body = 'preview token 1357'
  const id = eventId('h', 's', 0)
  store.run(`INSERT INTO events(id,host,session,seq,type,observed_at,inherited,body,digest,original,completeness,searchable)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, 'h', 's', 0, 'tool/result', '2026-01-01T00:00:00.000Z', 0,
  body, sha256(body), 'external original 2468', 'external-original', body)
  store.run('INSERT INTO event_text(id,body) VALUES(?,?)', id, body)
  store.save(binding, null, { ...draft, gaps: 'verify preview token', evidenceIds: [] }, {
    binding, operation: 'save', requestId: 'gap-original', input: { expected: null, draft },
  })
  const checks = buildGapChecks(store, binding, store.current(binding))
  const candidates = checks.items[0].candidates
  assert.equal(candidates[0].evidenceId, id)
  assert.equal(candidates[0].read.arguments.view, 'original')
  assert.match(candidates[0].readCommand, /view/)
})
