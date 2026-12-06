import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { canonical, eventId, sha256 } from '../dist/core/model.js'
import { exportBackup, importBackup } from '../dist/storage/backup.js'
import {
  batchSummary, relationSummary,
} from '../dist/storage/relations.js'
import { schemaV1, schemaV2 } from '../dist/storage/schema.js'
import { MemoryStore } from '../dist/storage/store.js'

const draft = {
  objective: 'Keep working', done: 'Collected the command result', decisions: '', identifiers: '',
  next: 'Look up 蓝鲸 and use the parameter', lessons: '', gaps: 'Read the captured tool output',
}
const tutorialBody = [
  '<!-- sessionrecall:tutorial:v1 -->',
  '## 类型', '工具问题', '## 适用范围', '项目本地', '## 关键词', '关键字',
  '## 何时使用', '明确要求时', '## 操作步骤', '1. 步骤', '## 验证方式', '2026-01-01 已复测',
  '## 例外或停止条件', '需要权限时停止', '## 来源', '本次会话',
].join('\n')

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-relations-'))
  const project = join(root, 'project')
  const data = join(root, 'memory')
  mkdirSync(project)
  const store = new MemoryStore(data)
  t.after(() => {
    try { store.close() } catch { /* already closed by a test */ }
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  store.registerProject('p', project)
  store.addTask('p', 'v1')
  store.addTask('p', 'other')
  return { root, project, data, store, scope: { project: 'p', task: 'v1' } }
}

function addEvent(store, seq, options = {}) {
  const host = 'h'
  const session = 's'
  const body = options.body ?? `archived tool text ${seq}`
  const searchable = options.searchable ?? body
  const id = eventId(host, session, seq)
  store.run(`INSERT INTO events(id,host,session,seq,type,observed_at,inherited,body,digest,original,completeness,searchable)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, host, session, seq, options.type ?? 'tool/result',
  '2026-01-01T00:00:00.000Z', 0, body, sha256(body), options.original ?? null,
  options.completeness ?? 'inline', searchable)
  return id
}

function propose(store, scope, requestId, proposals) {
  return store.proposeRelations(scope, requestId, proposals, { proposer: 'agent:test', sourceSession: 'S1' })
}

function review(store, scope, target) {
  return store.reviewRelations(scope, target)
}

function approve(store, scope, target, digest, approver = 'operator-a') {
  return store.approveRelations(scope, target, { approver, reviewDigest: digest })
}

function reject(store, scope, target, digest, reason = null, actor = 'operator-a') {
  return store.rejectRelations(scope, target, { actor, reviewDigest: digest, reason })
}

/** Propose, review and approve one edge; returns the propose response. */
function activeRelation(store, scope, requestId, proposal) {
  const created = propose(store, scope, requestId, [proposal])
  const reviewed = review(store, scope, { batchId: created.batchId })
  approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest)
  return created
}

/** Propose in chunks of the per-request limit, then review and approve each batch. */
function activateAll(store, scope, prefix, proposals) {
  for (let offset = 0; offset < proposals.length; offset += 20) {
    const chunk = proposals.slice(offset, offset + 20)
    const created = propose(store, scope, `${prefix}-${offset / 20}`, chunk)
    const reviewed = review(store, scope, { batchId: created.batchId })
    approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest)
  }
}

test('fresh database is schema v3 with one relation table and its indexes', t => {
  const { store } = workspace(t)
  assert.equal(store.one('PRAGMA user_version').user_version, 6)
  assert.equal(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='relations'").name, 'relations')
  const indexes = store.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='relations'")
    .map(row => row.name)
  for (const name of ['relations_source', 'relations_target', 'relations_pending', 'relations_open']) {
    assert.ok(indexes.includes(name), `${name} must exist`)
  }
  assert.equal(store.one('SELECT count(*) AS count FROM relations').count, 0)
})

test('v1 database upgrades to v3 preserving resources, drafts, handoff and watermarks', t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-relations-v1-'))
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
    insert('INSERT INTO bindings(host,session,project,task) VALUES(?,?,?,?)', 'h', 's', 'p', 'v1')
    insert('INSERT INTO revisions(id,project,task,parent,session,created,body) VALUES(?,?,?,?,?,?,?)',
      'rev-1', 'p', 'v1', null, 's', '2026-01-01T00:00:00.000Z', canonical(draft))
    insert('INSERT INTO resources(id,project,task,label,body,created) VALUES(?,?,?,?,?,?)',
      'resource:legacy', 'p', 'v1', '旧资料', '旧正文', '2026-01-01T00:00:00.000Z')
    insert('INSERT INTO handoffs(id,project,task,revision,host,session,end_seq,evidence_ids,created) VALUES(?,?,?,?,?,?,?,?,?)',
      'handoff-1', 'p', 'v1', 'rev-1', 'h', 's', 0, canonical(['resource:legacy']),
      '2026-01-01T00:00:00.000Z')
    const body = 'legacy event body 42'
    insert(`INSERT INTO events(id,host,session,seq,type,observed_at,inherited,body,digest,original,completeness,searchable)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, eventId('h', 's', 0), 'h', 's', 0, 'tool/result',
    '2026-01-01T00:00:00.000Z', 0, body, sha256(body), null, 'inline', body)
    insert('INSERT INTO archive_watermarks(host,session,end_seq) VALUES(?,?,?)', 'h', 's', 1)
  } finally {
    database.close()
  }
  const store = new MemoryStore(directory)
  try {
    assert.equal(store.one('PRAGMA user_version').user_version, 6)
    assert.equal(store.one('SELECT count(*) AS count FROM relations').count, 0)
    const binding = { host: 'h', session: 's', project: 'p', task: 'v1' }
    const resource = store.evidence(binding, 'resource:legacy')
    assert.equal(resource.event, '旧正文')
    assert.equal(resource.writer, 'unknown')
    assert.equal(resource.legacy, true)
    assert.equal(resource.state, 'active')
    assert.equal(store.current(binding).taskDraft.revisionId, 'rev-1')
    assert.deepEqual(store.current(binding).taskDraft.draft, draft)
    assert.deepEqual(store.current(binding).lastHandoff.evidenceIds, ['resource:legacy'])
    assert.equal(store.watermark('h', 's'), 1)
    assert.equal(store.evidence(binding, eventId('h', 's', 0)).event, 'legacy event body 42')
  } finally {
    store.close()
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  }
})

test('v2 database upgrades to v3 without touching existing rows', t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-relations-v2-'))
  const directory = join(root, 'db')
  mkdirSync(directory)
  const database = new DatabaseSync(join(directory, 'memory.sqlite'))
  try {
    database.exec('PRAGMA foreign_keys=ON')
    database.exec(schemaV2)
    database.exec('PRAGMA user_version=2')
    const insert = (sql, ...values) => database.prepare(sql).run(...values)
    insert('INSERT INTO projects(id,root) VALUES(?,?)', 'p', join(root, 'project'))
    insert('INSERT INTO tasks(project,id,current_revision) VALUES(?,?,?)', 'p', 'v1', 'rev-1')
    insert('INSERT INTO bindings(host,session,project,task) VALUES(?,?,?,?)', 'h', 's', 'p', 'v1')
    insert('INSERT INTO revisions(id,project,task,parent,session,created,body) VALUES(?,?,?,?,?,?,?)',
      'rev-1', 'p', 'v1', null, 's', '2026-01-01T00:00:00.000Z', canonical(draft))
    insert(`INSERT INTO resources(
      id,project,task,label,body,created,parent,withdrawn_at,withdrawn_by,writer,source_session,
      source_evidence_id,possible_duplicate_of
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, 'resource:v2', 'p', 'v1', 'V2 资料', 'V2 正文',
    '2026-01-01T00:00:00.000Z', null, null, null, 'operator-a', null, null, null)
  } finally {
    database.close()
  }
  const store = new MemoryStore(directory)
  try {
    assert.equal(store.one('PRAGMA user_version').user_version, 6)
    const binding = { host: 'h', session: 's', project: 'p', task: 'v1' }
    const resource = store.evidence(binding, 'resource:v2')
    assert.equal(resource.event, 'V2 正文')
    assert.equal(resource.writer, 'operator-a')
    assert.equal(resource.legacy, false)
    assert.equal(store.current(binding).taskDraft.revisionId, 'rev-1')
    assert.equal(store.one('SELECT count(*) AS count FROM relations').count, 0)
  } finally {
    store.close()
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  }
})

test('proposal lifecycle: pending is invisible, approval activates, withdrawal keeps audit', t => {
  const { store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', '方案', '保存接口约定 314159')
  const target = store.addResource('p', 'v1', '实现', '实现保存接口 271828')
  const proposal = {
    source: source.evidenceId, target: target.evidenceId, type: 'implements', reason: '实现对应方案',
    citations: [{ evidenceId: source.evidenceId, quote: '接口约定' }],
  }
  const created = propose(store, scope, 'lifecycle-1', [proposal])
  assert.equal(created.relations.length, 1)
  assert.match(created.batchId, /^batch:/)
  assert.match(created.relations[0].relationId, /^relation:/)
  assert.equal(created.relations[0].status, 'pending')
  assert.equal(store.relations(scope, { status: 'active' }).total, 0)
  assert.equal(store.relations(scope, { status: 'pending' }).total, 1)

  const listing = store.relations(scope, { batchId: created.batchId, status: 'all' })
  assert.equal(listing.items[0].reason, '实现对应方案')
  assert.deepEqual(listing.items[0].citations, proposal.citations)
  assert.equal(listing.items[0].source.title, '方案')
  assert.equal(listing.items[0].target.title, '实现')
  assert.equal(listing.batchSummary, batchSummary([
    { relationId: created.relations[0].relationId, summary: listing.items[0].summary },
  ]))
  assert.equal(listing.items[0].summary, relationSummary({
    project: 'p', task: 'v1', type: 'implements', source: proposal.source, target: proposal.target,
    reason: proposal.reason, citations: proposal.citations,
  }))

  const reviewed = review(store, scope, { batchId: created.batchId })
  assert.equal(reviewed.batchId, created.batchId)
  assert.deepEqual(reviewed.relationIds, [created.relations[0].relationId])
  assert.match(reviewed.reviewDigest, /^[0-9a-f]{64}$/)
  const activated = approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest)
  assert.equal(activated.relations[0].status, 'active')
  assert.equal(activated.relations[0].approver, 'operator-a')
  assert.equal(activated.alreadyActive, false)
  const repeated = approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest)
  assert.equal(repeated.alreadyActive, true)
  assert.equal(store.relations(scope, { status: 'active' }).total, 1)

  const withdrawn = store.withdrawRelation(scope, created.relations[0].relationId, 'operator-b')
  assert.equal(withdrawn.relation.status, 'withdrawn')
  assert.equal(withdrawn.relation.withdrawnBy, 'operator-b')
  assert.equal(withdrawn.alreadyWithdrawn, false)
  assert.equal(store.withdrawRelation(scope, created.relations[0].relationId, 'operator-b').alreadyWithdrawn, true)
  const history = store.relations(scope, { status: 'all' }).items
  assert.equal(history.length, 1)
  assert.equal(history[0].status, 'withdrawn')
  assert.equal(history[0].approver, 'operator-a')
  assert.equal(history[0].withdrawnBy, 'operator-b')

  // A withdrawn edge can be proposed again; the old decision stays as history.
  const recreated = propose(store, scope, 'lifecycle-2', [proposal])
  assert.equal(recreated.relations[0].duplicate, false)
  assert.notEqual(recreated.relations[0].relationId, created.relations[0].relationId)
  assert.equal(store.relations(scope, { status: 'all' }).total, 2)
})

test('request retries and duplicate edges reuse receipts and existing rows', t => {
  const { store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', 'A', 'alpha evidence 111')
  const target = store.addResource('p', 'v1', 'B', 'beta evidence 222')
  const proposal = {
    source: source.evidenceId, target: target.evidenceId, type: 'related_to', reason: '同一模块',
    citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
  }
  const first = propose(store, scope, 'retry-1', [proposal])
  assert.deepEqual(propose(store, scope, 'retry-1', [proposal]), first)
  assert.equal(store.relations(scope, { status: 'all' }).total, 1)
  assert.throws(() => propose(store, scope, 'retry-1', [{ ...proposal, reason: '不同输入' }]),
    /already used with different input/)

  const duplicate = propose(store, scope, 'retry-2', [proposal])
  assert.equal(duplicate.batchId, null)
  assert.equal(duplicate.relations[0].duplicate, true)
  assert.equal(duplicate.relations[0].previouslyRejected, false)
  assert.equal(duplicate.relations[0].relationId, first.relations[0].relationId)
  assert.equal(store.relations(scope, { status: 'all' }).total, 1)

  const empty = propose(store, scope, 'retry-empty', [])
  assert.deepEqual(empty, { batchId: null, relations: [] })
  assert.deepEqual(propose(store, scope, 'retry-empty', []), empty)
  assert.equal(store.relations(scope, { status: 'all' }).total, 1)

  assert.throws(() => propose(store, scope, 'retry-big', Array.from({ length: 21 }, () => proposal)),
    /at most 20 relation proposals/)
})

test('rejected decisions are reused instead of re-entering the queue', t => {
  const { store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', 'A', 'alpha evidence 111')
  const target = store.addResource('p', 'v1', 'B', 'beta evidence 222')
  const proposal = {
    source: source.evidenceId, target: target.evidenceId, type: 'related_to', reason: '也许相关',
    citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
  }
  const created = propose(store, scope, 'reject-1', [proposal])
  const reviewed = review(store, scope, { batchId: created.batchId })
  const rejected = reject(store, scope, { batchId: created.batchId }, reviewed.reviewDigest, '理由不足')
  assert.equal(rejected.relations[0].status, 'rejected')
  assert.equal(rejected.relations[0].rejectedBy, 'operator-a')
  assert.equal(rejected.relations[0].rejectReason, '理由不足')
  assert.equal(rejected.alreadyRejected, false)

  const repeated = reject(store, scope, { batchId: created.batchId }, reviewed.reviewDigest, '理由不足')
  assert.equal(repeated.alreadyRejected, true)
  assert.equal(store.relations(scope, { status: 'all' }).total, 1)

  const exact = propose(store, scope, 'reject-2', [proposal])
  assert.equal(exact.batchId, null)
  assert.equal(exact.relations[0].duplicate, true)
  assert.equal(exact.relations[0].previouslyRejected, true)
  assert.equal(exact.relations[0].status, 'rejected')
  assert.equal(exact.relations[0].relationId, created.relations[0].relationId)
  assert.equal(store.relations(scope, { status: 'all' }).total, 1)

  const changed = propose(store, scope, 'reject-3', [{ ...proposal, reason: '新的具体理由' }])
  assert.equal(changed.relations[0].duplicate, false)
  assert.equal(changed.relations[0].status, 'pending')
  assert.equal(store.relations(scope, { status: 'all' }).total, 2)

  assert.throws(() => approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest),
    /rejected/)
})

test('review digest binds the selected set and the reviewed content', t => {
  const { store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', 'A', 'alpha evidence 111')
  const middle = store.addResource('p', 'v1', 'B', 'beta evidence 222')
  const target = store.addResource('p', 'v1', 'C', 'gamma evidence 333')
  const created = propose(store, scope, 'digest-1', [
    {
      source: source.evidenceId, target: middle.evidenceId, type: 'related_to', reason: '关联一',
      citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
    },
    {
      source: middle.evidenceId, target: target.evidenceId, type: 'derived_from', reason: '关联二',
      citations: [{ evidenceId: target.evidenceId, quote: 'gamma' }],
    },
  ])
  const ids = created.relations.map(relation => relation.relationId)
  const reviewed = review(store, scope, { ids })
  assert.ok(reviewed.reviewDigest)
  assert.equal(reviewed.batchId, created.batchId)

  // The same rows selected by batch produce a different digest than by IDs.
  const byBatch = review(store, scope, { batchId: created.batchId })
  assert.notEqual(byBatch.reviewDigest, reviewed.reviewDigest)
  assert.throws(() => approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest),
    /review digest does not match/)

  // A row replaced after review cannot be approved with the old digest.
  const stored = store.one('SELECT * FROM relations WHERE id=?', ids[0])
  const changedSummary = relationSummary({
    project: 'p', task: 'v1', type: stored.type, source: stored.source_id, target: stored.target_id,
    reason: '审阅后被替换', citations: JSON.parse(stored.citations),
  })
  store.run('UPDATE relations SET reason=?,summary=? WHERE id=?', '审阅后被替换', changedSummary, ids[0])
  assert.throws(() => approve(store, scope, { ids }, reviewed.reviewDigest), /review digest does not match/)
  assert.equal(store.relations(scope, { status: 'pending' }).total, 2)

  // A content edit that leaves the stored summary stale is caught by the summary check.
  const fresh = propose(store, scope, 'digest-2', [{
    source: target.evidenceId, target: source.evidenceId, type: 'implements', reason: '原始理由',
    citations: [{ evidenceId: target.evidenceId, quote: 'gamma' }],
  }])
  const freshReview = review(store, scope, { batchId: fresh.batchId })
  store.run('UPDATE relations SET reason=? WHERE id=?', '绕过摘要的理由', fresh.relations[0].relationId)
  assert.throws(() => approve(store, scope, { batchId: fresh.batchId }, freshReview.reviewDigest), /summary changed/)
})

test('approval is atomic when one endpoint changes after review', t => {
  const { store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', 'A', 'alpha evidence 111')
  const target = store.addResource('p', 'v1', 'B', 'beta evidence 222')
  const doomed = store.addResource('p', 'v1', 'C', 'gamma evidence 333')
  const created = propose(store, scope, 'atomic-1', [
    {
      source: source.evidenceId, target: target.evidenceId, type: 'related_to', reason: '关联一',
      citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
    },
    {
      source: doomed.evidenceId, target: target.evidenceId, type: 'related_to', reason: '关联二',
      citations: [{ evidenceId: doomed.evidenceId, quote: 'gamma' }],
    },
  ])
  const reviewed = review(store, scope, { batchId: created.batchId })
  store.withdrawResource('p', 'v1', doomed.evidenceId, 'operator-a')
  assert.throws(() => approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest), /withdrawn/)
  assert.equal(store.relations(scope, { status: 'pending' }).total, 2)
  assert.equal(store.relations(scope, { status: 'active' }).total, 0)
  // A stale candidate is still rejectable with the review the operator saw.
  const rejected = reject(store, scope, { batchId: created.batchId }, reviewed.reviewDigest, '端点已撤回')
  assert.equal(rejected.relations.every(relation => relation.status === 'rejected'), true)
})

test('endpoints and citations stay inside the bound task and valid evidence', t => {
  const { store, scope } = workspace(t)
  store.bind({ host: 'h', session: 's', project: 'p', task: 'v1' })
  const taskResource = store.addResource('p', 'v1', '任务资源', 'alpha evidence 111')
  const projectResource = store.addResource('p', null, '项目资源', 'project evidence 000')
  const otherResource = store.addResource('p', 'other', '别的任务', 'other evidence 555')
  const tutorial = store.addResource('p', 'v1', '教程', tutorialBody)
  const partner = store.addResource('p', 'v1', '另一陈述', 'delta evidence 888')
  const superseded = store.addResource('p', 'v1', '旧版本', 'old version body')
  const binding = { host: 'h', session: 's', project: 'p', task: 'v1' }
  store.saveResource(binding, '新版本', 'new version body', {
    parent: superseded.evidenceId, sourceEvidenceId: null,
  }, { binding, operation: 'resource-save', requestId: 'succ-1', input: { parent: superseded.evidenceId } })

  const preview = addEvent(store, 0, { body: 'preview text', completeness: 'preview-only' })
  const derived = addEvent(store, 1, { body: 'derived text', searchable: '' })
  assert.throws(() => propose(store, scope, 'scope-preview', [{
    source: preview, target: taskResource.evidenceId, type: 'related_to', reason: '预览',
    citations: [{ evidenceId: preview, quote: 'preview' }],
  }]), /preview-only/)
  assert.throws(() => propose(store, scope, 'scope-derived', [{
    source: derived, target: taskResource.evidenceId, type: 'related_to', reason: '派生',
    citations: [{ evidenceId: derived, quote: 'derived' }],
  }]), /derived/)

  for (const [requestId, label, id, pattern] of [
    ['scope-project', 'project', projectResource.evidenceId, /unavailable/],
    ['scope-other', 'other task', otherResource.evidenceId, /unavailable/],
    ['scope-tutorial', 'tutorial', tutorial.evidenceId, /tutorial/],
    ['scope-superseded', 'superseded', superseded.evidenceId, /superseded/],
  ]) {
    assert.throws(() => propose(store, scope, requestId, [{
      source: id, target: taskResource.evidenceId, type: 'related_to', reason: '越界',
      citations: [{ evidenceId: id, quote: label }],
    }]), pattern, label)
  }

  assert.throws(() => propose(store, scope, 'scope-citation', [{
    source: taskResource.evidenceId, target: taskResource.evidenceId, type: 'related_to', reason: '自环',
    citations: [{ evidenceId: taskResource.evidenceId, quote: 'alpha' }],
  }]), /same evidence/)

  assert.throws(() => propose(store, scope, 'scope-quote', [{
    source: taskResource.evidenceId, target: partner.evidenceId, type: 'related_to', reason: '引用',
    citations: [{ evidenceId: taskResource.evidenceId, quote: 'not present' }],
  }]), /quote/)

  assert.throws(() => propose(store, scope, 'scope-cross-citation', [{
    source: taskResource.evidenceId, target: partner.evidenceId, type: 'related_to', reason: '跨任务引用',
    citations: [{ evidenceId: otherResource.evidenceId, quote: 'other' }],
  }]), /citation is unavailable/)

  assert.throws(() => propose(store, scope, 'scope-contradicts', [{
    source: taskResource.evidenceId, target: partner.evidenceId, type: 'contradicts', reason: '冲突',
    citations: [{ evidenceId: taskResource.evidenceId, quote: 'alpha' }],
  }]), /each endpoint/)

  const contradiction = propose(store, scope, 'scope-contradicts-ok', [{
    source: taskResource.evidenceId, target: partner.evidenceId, type: 'contradicts',
    reason: '同一范围不能同时成立', citations: [
      { evidenceId: taskResource.evidenceId, quote: 'alpha' },
      { evidenceId: partner.evidenceId, quote: 'delta' },
    ],
  }])
  const row = store.one('SELECT source_id,target_id FROM relations WHERE id=?',
    contradiction.relations[0].relationId)
  assert.ok(row.source_id < row.target_id, 'symmetric endpoints are normalized')

  const event = addEvent(store, 2, { body: 'archived tool text 777' })
  const valid = propose(store, scope, 'scope-event', [{
    source: event, target: taskResource.evidenceId, type: 'derived_from', reason: '事件摘要',
    citations: [{ evidenceId: event, quote: 'archived tool text' }],
  }])
  assert.equal(valid.relations[0].status, 'pending')

  const external = addEvent(store, 3, {
    body: 'preview bytes 000', original: 'true original 999', searchable: 'preview bytes',
    completeness: 'external-original',
  })
  assert.throws(() => propose(store, scope, 'scope-external-preview', [{
    source: external, target: taskResource.evidenceId, type: 'related_to', reason: '预览引用',
    citations: [{ evidenceId: external, quote: 'preview bytes 000' }],
  }]), /quote/)
  const externalOk = propose(store, scope, 'scope-external-ok', [{
    source: external, target: taskResource.evidenceId, type: 'related_to', reason: '原件引用',
    citations: [{ evidenceId: external, quote: 'true original 999' }],
  }])
  assert.equal(externalOk.relations[0].status, 'pending')
})

test('draft citations accept the escaped JSON bytes and the logical field text', t => {
  const { store, scope } = workspace(t)
  store.bind({ host: 'h', session: 's', project: 'p', task: 'v1' })
  const binding = { host: 'h', session: 's', project: 'p', task: 'v1' }
  const revision = store.save(binding, null, {
    ...draft, objective: '第一行\n第二行 蓝鲸=314159', next: '继续',
  }, { binding, operation: 'save', requestId: 'draft-1', input: { expected: null, draft } })
  const revisionId = 'revision:' + revision.revisionId
  const target = store.addResource('p', 'v1', '资料', 'alpha evidence 111')
  const logical = propose(store, scope, 'draft-logical', [{
    source: revisionId, target: target.evidenceId, type: 'implements', reason: '草稿引用多行字段',
    citations: [{ evidenceId: revisionId, quote: '第一行\n第二行' }],
  }])
  assert.equal(logical.relations[0].status, 'pending')
  const escaped = propose(store, scope, 'draft-escaped', [{
    source: revisionId, target: target.evidenceId, type: 'derived_from', reason: '按回读字节引用',
    citations: [{ evidenceId: revisionId, quote: '第一行\\n第二行' }],
  }])
  assert.equal(escaped.relations[0].status, 'pending')
  assert.throws(() => propose(store, scope, 'draft-missing', [{
    source: revisionId, target: target.evidenceId, type: 'related_to', reason: '不存在的文字',
    citations: [{ evidenceId: revisionId, quote: '不存在的文字' }],
  }]), /quote/)
})

test('proposal bounds reject oversized or malformed input before writing', t => {
  const { store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', 'A', 'alpha evidence 111')
  const target = store.addResource('p', 'v1', 'B', 'beta evidence 222')
  const third = store.addResource('p', 'v1', 'C', 'gamma evidence 333')
  const base = {
    source: source.evidenceId, target: target.evidenceId, type: 'related_to', reason: '理由',
    citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
  }
  assert.throws(() => propose(store, scope, 'bound-quote', [{
    ...base, citations: [{ evidenceId: source.evidenceId, quote: 'x'.repeat(601) }],
  }]), /at most 600/)
  assert.throws(() => propose(store, scope, 'bound-count', [{
    ...base, citations: Array.from({ length: 4 }, () => ({ evidenceId: source.evidenceId, quote: 'alpha' })),
  }]), /1–3 citations/)
  assert.throws(() => propose(store, scope, 'bound-repeat', [{
    ...base, citations: [
      { evidenceId: source.evidenceId, quote: 'alpha' }, { evidenceId: source.evidenceId, quote: 'alpha' },
    ],
  }]), /repeats a citation/)
  assert.throws(() => propose(store, scope, 'bound-reason', [{
    ...base, reason: 'x'.repeat(2001),
  }]), /at most 2000/)
  assert.throws(() => propose(store, scope, 'bound-type', [{ ...base, type: 'supersedes' }]), /Relation type/)
  assert.throws(() => propose(store, scope, 'bound-field', [{ ...base, extra: true }]),
    /Unknown relation proposal field/)
  const good = {
    source: source.evidenceId, target: target.evidenceId, type: 'related_to', reason: '合法',
    citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
  }
  assert.throws(() => propose(store, scope, 'bound-partial', [good, {
    ...good, source: third.evidenceId, target: source.evidenceId,
    citations: [{ evidenceId: third.evidenceId, quote: 'absent' }],
  }]), /quote/)
  assert.equal(store.relations(scope, { status: 'all' }).total, 0, 'a bad item rolls back the whole batch')
})

test('expand walks approved edges in both directions with per-hop support', t => {
  const { store, scope } = workspace(t)
  const a = store.addResource('p', 'v1', 'A', 'alpha support 111')
  const b = store.addResource('p', 'v1', 'B', 'beta support 222')
  const c = store.addResource('p', 'v1', 'C', 'gamma support 333')
  const support = store.addResource('p', 'v1', '支撑', 'support quote 999')

  propose(store, scope, 'expand-pending', [{
    source: b.evidenceId, target: c.evidenceId, type: 'related_to', reason: '待审边不可见',
    citations: [{ evidenceId: b.evidenceId, quote: 'beta support' }],
  }])
  const active = activeRelation(store, scope, 'expand-1', {
    source: a.evidenceId, target: b.evidenceId, type: 'implements', reason: 'B 实现 A',
    citations: [{ evidenceId: a.evidenceId, quote: 'alpha support' }],
  })

  const forward = store.expand(scope, a.evidenceId)
  assert.equal(forward.seed, a.evidenceId)
  assert.equal(forward.maxDepth, 1)
  assert.equal(forward.limit, 5)
  assert.equal(forward.exploredDepth, 1)
  assert.equal(forward.truncated, false)
  assert.equal(forward.results.length, 1)
  assert.equal(forward.results[0].evidenceId, b.evidenceId)
  assert.equal(forward.results[0].type, 'resource')
  assert.equal(forward.results[0].title, 'B')
  assert.equal(forward.results[0].hop, 1)
  assert.equal(forward.results[0].conflict, false)
  assert.deepEqual(forward.results[0].path, [{
    relationId: active.relations[0].relationId, type: 'implements', direction: 'forward', reason: 'B 实现 A',
    evidenceId: b.evidenceId, refs: [{ evidenceId: a.evidenceId, quote: 'alpha support' }],
  }])
  assert.ok(Buffer.byteLength(JSON.stringify(forward)) <= 8192)

  const reverse = store.expand(scope, b.evidenceId)
  assert.equal(reverse.results.length, 1)
  assert.equal(reverse.results[0].evidenceId, a.evidenceId)
  assert.equal(reverse.results[0].path[0].direction, 'reverse')

  // A withdrawn edge immediately leaves expansion.
  store.withdrawRelation(scope, active.relations[0].relationId, 'operator-a')
  assert.equal(store.expand(scope, a.evidenceId).results.length, 0)

  // Invalid supporting evidence drops the edge instead of using it as transit.
  const supported = activeRelation(store, scope, 'expand-support', {
    source: b.evidenceId, target: c.evidenceId, type: 'derived_from', reason: 'c 派生自 b',
    citations: [{ evidenceId: support.evidenceId, quote: 'support quote' }],
  })
  assert.equal(store.expand(scope, b.evidenceId).results.length, 1)
  store.withdrawResource('p', 'v1', support.evidenceId, 'operator-a')
  assert.equal(store.expand(scope, b.evidenceId).results.length, 0)

  // An invalid endpoint also drops the edge.
  const doomed = activeRelation(store, scope, 'expand-endpoint', {
    source: a.evidenceId, target: c.evidenceId, type: 'derived_from', reason: 'c 派生自 a',
    citations: [{ evidenceId: a.evidenceId, quote: 'alpha support' }],
  })
  assert.equal(store.expand(scope, a.evidenceId).results.length, 1)
  store.withdrawResource('p', 'v1', c.evidenceId, 'operator-a')
  assert.equal(store.expand(scope, a.evidenceId).results.length, 0)
  assert.equal(store.one('SELECT status FROM relations WHERE id=?', doomed.relations[0].relationId).status,
    'active')
  assert.equal(store.one('SELECT status FROM relations WHERE id=?', supported.relations[0].relationId).status,
    'active')
})

test('expand enforces depth, type filters and argument bounds', t => {
  const { store, scope } = workspace(t)
  const nodes = Array.from({ length: 4 }, (_, index) =>
    store.addResource('p', 'v1', `N${index}`, `node ${index} marker`))
  activeRelation(store, scope, 'depth-1', {
    source: nodes[0].evidenceId, target: nodes[1].evidenceId, type: 'implements', reason: '一步',
    citations: [{ evidenceId: nodes[0].evidenceId, quote: 'node 0' }],
  })
  activeRelation(store, scope, 'depth-2', {
    source: nodes[1].evidenceId, target: nodes[2].evidenceId, type: 'related_to', reason: '两步',
    citations: [{ evidenceId: nodes[1].evidenceId, quote: 'node 1' }],
  })
  activeRelation(store, scope, 'depth-3', {
    source: nodes[2].evidenceId, target: nodes[3].evidenceId, type: 'derived_from', reason: '三步',
    citations: [{ evidenceId: nodes[2].evidenceId, quote: 'node 2' }],
  })
  assert.deepEqual(store.expand(scope, nodes[0].evidenceId).results.map(item => item.evidenceId),
    [nodes[1].evidenceId])
  const two = store.expand(scope, nodes[0].evidenceId, { maxDepth: 2 })
  assert.deepEqual(two.results.map(item => item.evidenceId).sort(),
    [nodes[1].evidenceId, nodes[2].evidenceId].sort())
  assert.equal(two.exploredDepth, 2)
  assert.equal(two.truncated, false)
  assert.throws(() => store.expand(scope, nodes[0].evidenceId, { maxDepth: 3 }), /maxDepth/)
  assert.throws(() => store.expand(scope, nodes[0].evidenceId, { maxDepth: 1.5 }), /maxDepth/)
  assert.throws(() => store.expand(scope, nodes[0].evidenceId, { limit: 11 }), /limit/)
  assert.throws(() => store.expand(scope, nodes[0].evidenceId, { limit: 0 }), /limit/)
  assert.throws(() => store.expand(scope, nodes[0].evidenceId, { relationTypes: [] }), /relationTypes/)
  assert.throws(() => store.expand(scope, nodes[0].evidenceId, { relationTypes: ['supersedes'] }), /Relation type/)
  assert.equal(store.expand(scope, nodes[1].evidenceId, { relationTypes: ['contradicts'] }).results.length, 0)
})

test('expand reports an unexplored deeper layer when the layer limit is exact', t => {
  const { store, scope } = workspace(t)
  const hub = store.addResource('p', 'v1', 'Hub', 'hub marker')
  const arms = Array.from({ length: 5 }, (_, index) =>
    store.addResource('p', 'v1', `Arm${index}`, `arm ${index} marker`))
  activateAll(store, scope, 'exact-layer1', [
    ...arms.map((arm, index) => ({
      source: hub.evidenceId, target: arm.evidenceId, type: 'related_to', reason: `臂 ${index}`,
      citations: [{ evidenceId: hub.evidenceId, quote: 'hub marker' }],
    })),
  ])
  activateAll(store, scope, 'exact-layer2', arms.map((arm, index) => {
    const tail = store.addResource('p', 'v1', `Tail${index}`, `tail ${index} marker`)
    return {
      source: arm.evidenceId, target: tail.evidenceId, type: 'implements', reason: `尾 ${index}`,
      citations: [{ evidenceId: arm.evidenceId, quote: `arm ${index}` }],
    }
  }))
  const response = store.expand(scope, hub.evidenceId, { maxDepth: 2, limit: 5 })
  assert.equal(response.results.length, 5)
  assert.equal(response.exploredDepth, 1)
  assert.equal(response.truncated, true)
  assert.equal(response.truncationReason, 'limit')
})

test('expand caps inspected edges per node and in total', t => {
  const { store, scope } = workspace(t)
  const hub = store.addResource('p', 'v1', 'Hub', 'hub marker')
  const wide = Array.from({ length: 25 }, (_, index) =>
    store.addResource('p', 'v1', `Wide${index}`, `wide ${index} marker`))
  activateAll(store, scope, 'wide', wide.map((target, index) => ({
    source: hub.evidenceId, target: target.evidenceId, type: 'related_to', reason: `宽 ${index}`,
    citations: [{ evidenceId: hub.evidenceId, quote: 'hub marker' }],
  })))
  const capped = store.expand(scope, hub.evidenceId, { limit: 10 })
  assert.equal(capped.inspectedEdges, 20, 'a node is inspected through at most 20 edges')
  assert.equal(capped.truncated, true)
  assert.equal(capped.truncationReason, 'edge-budget')

  // Six expandable branches with 20 edges each exceed the total 100-edge budget
  // on the second layer, while the first layer still leaves room under limit 10.
  store.addTask('p', 'fanout')
  const fanScope = { project: 'p', task: 'fanout' }
  const fanHub = store.addResource('p', 'fanout', 'Hub', 'fan hub marker')
  const branches = Array.from({ length: 6 }, (_, index) =>
    store.addResource('p', 'fanout', `Branch${index}`, `branch ${index} marker`))
  activateAll(store, fanScope, 'branches', branches.map((branch, index) => ({
    source: fanHub.evidenceId, target: branch.evidenceId, type: 'implements', reason: `枝 ${index}`,
    citations: [{ evidenceId: fanHub.evidenceId, quote: 'fan hub' }],
  })))
  const fanout = branches.flatMap((branch, branchIndex) =>
    Array.from({ length: 20 }, (_, index) => {
      const leaf = store.addResource('p', 'fanout', `Leaf${branchIndex}-${index}`,
        `leaf ${branchIndex} ${index} marker`)
      return {
        source: branch.evidenceId, target: leaf.evidenceId, type: 'related_to',
        reason: `叶 ${branchIndex}-${index}`,
        citations: [{ evidenceId: branch.evidenceId, quote: `branch ${branchIndex}` }],
      }
    }))
  activateAll(store, fanScope, 'fanout', fanout)
  const total = store.expand(fanScope, fanHub.evidenceId, { maxDepth: 2, limit: 10 })
  assert.equal(total.inspectedEdges, 100, 'one call inspects at most 100 edges')
  assert.equal(total.truncated, true)
  assert.equal(total.truncationReason, 'edge-budget')
})

test('expand keeps conflicts terminal without hiding expandable paths', t => {
  const { store, scope } = workspace(t)
  const a = store.addResource('p', 'v1', 'A', 'alpha marker')
  const b = store.addResource('p', 'v1', 'B', 'beta marker')
  const c = store.addResource('p', 'v1', 'C', 'gamma marker')
  const d = store.addResource('p', 'v1', 'D', 'delta marker')
  const e = store.addResource('p', 'v1', 'E', 'epsilon marker')
  activeRelation(store, scope, 'conflict-1', {
    source: a.evidenceId, target: b.evidenceId, type: 'contradicts', reason: '互相矛盾',
    citations: [
      { evidenceId: a.evidenceId, quote: 'alpha marker' },
      { evidenceId: b.evidenceId, quote: 'beta marker' },
    ],
  })
  activeRelation(store, scope, 'conflict-2', {
    source: a.evidenceId, target: c.evidenceId, type: 'related_to', reason: '一般关联',
    citations: [{ evidenceId: a.evidenceId, quote: 'alpha marker' }],
  })
  activeRelation(store, scope, 'conflict-3', {
    source: c.evidenceId, target: d.evidenceId, type: 'implements', reason: 'c 实现 d',
    citations: [{ evidenceId: c.evidenceId, quote: 'gamma marker' }],
  })
  activeRelation(store, scope, 'conflict-4', {
    source: b.evidenceId, target: e.evidenceId, type: 'implements', reason: '冲突终点不继续',
    citations: [{ evidenceId: b.evidenceId, quote: 'beta marker' }],
  })
  const response = store.expand(scope, a.evidenceId, { maxDepth: 2 })
  const byId = new Map(response.results.map(item => [item.evidenceId, item]))
  assert.equal(byId.get(b.evidenceId).conflict, true)
  assert.equal(byId.get(c.evidenceId).conflict, false)
  assert.equal(byId.get(d.evidenceId).hop, 2)
  assert.equal(byId.has(e.evidenceId), false, 'a conflict-terminated node is never traversed')

  // The same node reached by both a conflict and a non-conflict edge keeps the
  // expandable path so the next layer is still reachable.
  activeRelation(store, scope, 'conflict-5', {
    source: a.evidenceId, target: c.evidenceId, type: 'contradicts', reason: '同一节点也有冲突边',
    citations: [
      { evidenceId: a.evidenceId, quote: 'alpha marker' },
      { evidenceId: c.evidenceId, quote: 'gamma marker' },
    ],
  })
  const shadowed = store.expand(scope, a.evidenceId, { maxDepth: 2 })
  const node = shadowed.results.find(item => item.evidenceId === c.evidenceId)
  assert.equal(node.conflict, false, 'the non-conflict path is the representative')
  assert.ok(shadowed.results.some(item => item.evidenceId === d.evidenceId), 'the deeper layer is still explored')
})

test('expand rejects unavailable seeds and stays inside the bound task', t => {
  const { store, scope } = workspace(t)
  store.bind({ host: 'h', session: 's', project: 'p', task: 'v1' })
  const taskResource = store.addResource('p', 'v1', '任务', 'task marker')
  const projectResource = store.addResource('p', null, '项目', 'project marker')
  const otherResource = store.addResource('p', 'other', '别处', 'other marker')
  const tutorial = store.addResource('p', 'v1', '教程', tutorialBody)
  const preview = addEvent(store, 0, { body: 'preview marker', completeness: 'preview-only' })
  assert.deepEqual(store.expand(scope, taskResource.evidenceId).results, [])
  for (const seed of [projectResource.evidenceId, otherResource.evidenceId, tutorial.evidenceId,
    preview, 'resource:missing']) {
    assert.throws(() => store.expand(scope, seed), /unavailable/)
  }
  assert.throws(() => store.expand({ project: 'p', task: 'other' }, taskResource.evidenceId), /unavailable/)
})

test('expand trims whole candidates to 8 KiB of UTF-8 JSON with a reason', t => {
  const { store, scope } = workspace(t)
  const hub = store.addResource('p', 'v1', 'Hub', 'hub marker')
  const longQuote = 'q'.repeat(500)
  const quoteIds = [1, 2, 3].map(index => {
    const body = longQuote + index
    return { body, id: store.addResource('p', 'v1', `引用${index}`, body).evidenceId }
  })
  const targets = Array.from({ length: 6 }, (_, index) =>
    store.addResource('p', 'v1', `目标${index}`, `target ${index} marker`))
  activateAll(store, scope, 'trim', targets.map((target, index) => ({
    source: hub.evidenceId, target: target.evidenceId, type: 'related_to',
    reason: `长理由 ${index} ` + 'r'.repeat(800),
    citations: quoteIds.map(quote => ({ evidenceId: quote.id, quote: longQuote })),
  })))
  const response = store.expand(scope, hub.evidenceId, { limit: 10 })
  const serialized = Buffer.byteLength(JSON.stringify(response))
  assert.ok(serialized <= 8192, `response is ${serialized} bytes`)
  assert.equal(response.truncated, true)
  assert.equal(response.truncationReason, 'byte-budget')
  assert.ok(response.dropped > 0)
  assert.ok(response.results.length > 0 && response.results.length < 6)
  assert.equal(response.results[0].path[0].refs.length, 3)
  assert.deepEqual(response.results[0].path[0].refs.map(ref => ref.quote), [longQuote, longQuote, longQuote])
})

test('expand dedupes cycles and keeps the shortest multi-path result', t => {
  const { store, scope } = workspace(t)
  const a = store.addResource('p', 'v1', 'A', 'cycle alpha marker')
  const b = store.addResource('p', 'v1', 'B', 'cycle beta marker')
  const c = store.addResource('p', 'v1', 'C', 'cycle gamma marker')
  activeRelation(store, scope, 'cycle-1', {
    source: a.evidenceId, target: b.evidenceId, type: 'related_to', reason: 'a 到 b',
    citations: [{ evidenceId: a.evidenceId, quote: 'cycle alpha' }],
  })
  activeRelation(store, scope, 'cycle-2', {
    source: b.evidenceId, target: a.evidenceId, type: 'implements', reason: 'b 回到 a',
    citations: [{ evidenceId: b.evidenceId, quote: 'cycle beta' }],
  })
  activeRelation(store, scope, 'cycle-3', {
    source: a.evidenceId, target: c.evidenceId, type: 'implements', reason: '一跳直达 c',
    citations: [{ evidenceId: a.evidenceId, quote: 'cycle alpha' }],
  })
  activeRelation(store, scope, 'cycle-4', {
    source: b.evidenceId, target: c.evidenceId, type: 'derived_from', reason: '两跳再到 c',
    citations: [{ evidenceId: b.evidenceId, quote: 'cycle beta' }],
  })
  const response = store.expand(scope, a.evidenceId, { maxDepth: 2 })
  const ids = response.results.map(item => item.evidenceId)
  assert.equal(new Set(ids).size, ids.length, 'results are unique')
  assert.equal(ids.includes(a.evidenceId), false, 'the seed is never returned')
  assert.equal(ids.length, 2)
  assert.ok(ids.includes(b.evidenceId))
  assert.ok(ids.includes(c.evidenceId))
  assert.equal(response.results.find(item => item.evidenceId === c.evidenceId).hop, 1)
  assert.equal(response.results.find(item => item.evidenceId === c.evidenceId).path.length, 1)
})

test('operator CLI proposes, reviews, approves, rejects and withdraws', t => {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-relations-cli-'))
  const project = join(root, 'project')
  const data = join(root, 'data')
  mkdirSync(project)
  const store = new MemoryStore(data)
  let source
  let target
  let third
  try {
    store.registerProject('p', project)
    store.addTask('p', 'v1')
    source = store.addResource('p', 'v1', '来源', 'alpha evidence 111')
    target = store.addResource('p', 'v1', '目标', 'beta evidence 222')
    third = store.addResource('p', 'v1', '第三', 'gamma evidence 333')
  } finally {
    store.close()
  }
  t.after(() => {
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  const env = { ...process.env, SESSIONRECALL_DATA_DIR: data }
  const admin = (...args) => spawnSync(process.execPath, [join('dist', 'admin.js'), ...args], {
    env, encoding: 'utf8',
  })
  const ok = (result) => {
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const writeProposal = (name, requestId, proposal) => {
    const path = join(root, name)
    writeFileSync(path, canonical({ requestId, proposals: [proposal] }))
    return path
  }

  const first = ok(admin('relation-propose', 'p', 'v1', writeProposal('one.json', 'cli-1', {
    source: source.evidenceId, target: target.evidenceId, type: 'implements', reason: '实现对应方案',
    citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
  })))
  assert.match(first.batchId, /^batch:/)
  const pending = ok(admin('relation-list', 'p', 'v1'))
  assert.equal(pending.total, 1)
  assert.deepEqual(pending.items[0].citations, [{ evidenceId: source.evidenceId, quote: 'alpha' }])
  assert.equal(pending.items[0].source.title, '来源')
  assert.equal(pending.items[0].batchId, first.batchId)
  assert.match(pending.items[0].summary, /^[0-9a-f]{64}$/)

  const reviewed = ok(admin('relation-review', 'p', 'v1', first.batchId))
  assert.equal(reviewed.target, first.batchId, 'the batch prefix must survive parsing')
  assert.match(reviewed.approveCommand, /relation-approve p v1 "batch:/)
  assert.match(reviewed.rejectCommand, /relation-reject p v1 "batch:/)
  assert.equal(reviewed.batchSummary, ok(admin('relation-list', 'p', 'v1', first.batchId)).batchSummary)

  const wrong = admin('relation-approve', 'p', 'v1', first.batchId, 'not-a-digest')
  assert.notEqual(wrong.status, 0)
  assert.match(wrong.stderr, /review digest/)

  const approved = ok(admin('relation-approve', 'p', 'v1', first.batchId, reviewed.reviewDigest))
  assert.equal(approved.relations[0].status, 'active')
  assert.equal(approved.relations[0].approver, userInfo().username)

  const second = ok(admin('relation-propose', 'p', 'v1', writeProposal('two.json', 'cli-2', {
    source: target.evidenceId, target: third.evidenceId, type: 'related_to', reason: '相关',
    citations: [{ evidenceId: third.evidenceId, quote: 'gamma' }],
  })))
  const secondReview = ok(admin('relation-review', 'p', 'v1', second.batchId))
  const rejected = ok(admin('relation-reject', 'p', 'v1', second.batchId, secondReview.reviewDigest, '证据不足'))
  assert.equal(rejected.relations[0].status, 'rejected')
  assert.equal(rejected.relations[0].rejectReason, '证据不足')

  const withdrawn = ok(admin('relation-withdraw', 'p', 'v1', first.relations[0].relationId))
  assert.equal(withdrawn.relation.status, 'withdrawn')
  const all = ok(admin('relation-list', 'p', 'v1', 'all'))
  assert.deepEqual(all.items.map(item => item.status).sort(), ['rejected', 'withdrawn'])

  const unknown = admin('relation-approve', 'p', 'v1', 'batch:missing', 'x')
  assert.notEqual(unknown.status, 0)
  assert.match(unknown.stderr, /No relations match that batch/)
})

test('v3 backup carries relations and validates their scope', t => {
  const { root, store, scope } = workspace(t)
  const source = store.addResource('p', 'v1', 'A', 'alpha evidence 111')
  const target = store.addResource('p', 'v1', 'B', 'beta evidence 222')
  const other = store.addResource('p', 'other', '别处', 'other evidence 555')
  const created = propose(store, scope, 'backup-1', [{
    source: source.evidenceId, target: target.evidenceId, type: 'implements', reason: '实现',
    citations: [{ evidenceId: source.evidenceId, quote: 'alpha' }],
  }])
  const reviewed = review(store, scope, { batchId: created.batchId })
  approve(store, scope, { batchId: created.batchId }, reviewed.reviewDigest)

  const path = join(root, 'backup-v3.jsonl')
  exportBackup(store, path)
  const restored = new MemoryStore(join(root, 'restored'))
  try {
    importBackup(restored, path)
    const row = restored.one('SELECT * FROM relations')
    assert.equal(row.id, created.relations[0].relationId)
    assert.equal(row.status, 'active')
    assert.equal(row.approver, 'operator-a')
    assert.equal(restored.one('PRAGMA user_version').user_version, 6)
  } finally {
    restored.close()
  }

  const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
  const manifest = lines.pop()
  const header = JSON.parse(lines.shift())
  const rows = lines.map(line => JSON.parse(line))

  // v1/v2 backups must not smuggle relation rows in.
  const legacyHeader = { ...header, schemaVersion: 2 }
  const forbidden = [canonical(legacyHeader), ...rows.map(row => canonical(row))]
  const payload = forbidden.join('\n') + '\n'
  writeFileSync(join(root, 'legacy-with-relations.jsonl'), payload
    + canonical({ rows: rows.length, sha256: sha256(payload) }) + '\n')
  const legacyTarget = new MemoryStore(join(root, 'legacy-target'))
  try {
    assert.throws(() => importBackup(legacyTarget, join(root, 'legacy-with-relations.jsonl')),
      /relations require schema v3 or newer/)
  } finally {
    legacyTarget.close()
  }

  // A v2 backup without relation rows still restores into the current schema.
  const withoutRelations = rows.filter(row => row.table !== 'relations')
  const legacyRows = [canonical(legacyHeader), ...withoutRelations.map(row => canonical(row))]
  const legacyPayload = legacyRows.join('\n') + '\n'
  writeFileSync(join(root, 'legacy-clean.jsonl'), legacyPayload
    + canonical({ rows: withoutRelations.length, sha256: sha256(legacyPayload) }) + '\n')
  const legacyClean = new MemoryStore(join(root, 'legacy-clean'))
  try {
    importBackup(legacyClean, join(root, 'legacy-clean.jsonl'))
    assert.equal(legacyClean.one('PRAGMA user_version').user_version, 6)
    assert.equal(legacyClean.one('SELECT count(*) AS count FROM relations').count, 0)
  } finally {
    legacyClean.close()
  }

  // Relation endpoints must exist inside the same task; withdrawn history is fine.
  const crossScope = rows.map(row => {
    if (row.table !== 'relations') return canonical(row)
    const values = [...row.values]
    values[5] = other.evidenceId
    values[9] = relationSummary({
      project: values[2], task: values[3], type: values[4], source: values[5], target: values[6],
      reason: values[7], citations: JSON.parse(values[8]),
    })
    return canonical({ table: row.table, values })
  })
  const crossPayload = [canonical(header), ...crossScope].join('\n') + '\n'
  writeFileSync(join(root, 'cross-scope.jsonl'), crossPayload
    + canonical({ rows: crossScope.length, sha256: sha256(crossPayload) }) + '\n')
  const crossTarget = new MemoryStore(join(root, 'cross-target'))
  try {
    assert.throws(() => importBackup(crossTarget, join(root, 'cross-scope.jsonl')),
      /inconsistent relation endpoints/)
  } finally {
    crossTarget.close()
  }

  // A tampered summary is rejected.
  const tampered = rows.map(row => {
    if (row.table !== 'relations') return canonical(row)
    const values = [...row.values]
    values[7] = '被篡改的理由'
    return canonical({ table: row.table, values })
  })
  const tamperedPayload = [canonical(header), ...tampered].join('\n') + '\n'
  writeFileSync(join(root, 'tampered.jsonl'), tamperedPayload
    + canonical({ rows: tampered.length, sha256: sha256(tamperedPayload) }) + '\n')
  const tamperedTarget = new MemoryStore(join(root, 'tampered-target'))
  try {
    assert.throws(() => importBackup(tamperedTarget, join(root, 'tampered.jsonl')), /Invalid relation summary/)
  } finally {
    tamperedTarget.close()
  }
  assert.equal(manifest.includes('"rows"'), true)
})