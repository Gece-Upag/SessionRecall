import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { MemoryStore } from '../dist/storage/store.js'
import { embedTexts, embeddingConfig } from '../dist/storage/semantic.js'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'sessionrecall-steps4-7-'))
  const project = join(root, 'project')
  const data = join(root, 'memory')
  mkdirSync(project)
  mkdirSync(data)
  const store = new MemoryStore(data)
  t.after(() => {
    store.close()
    const owned = realpathSync(root)
    assert.equal(dirname(owned), realpathSync(tmpdir()))
    rmSync(owned, { recursive: true, force: true })
  })
  store.registerProject('p', project)
  store.addTask('p', 'a')
  store.addTask('p', 'b')
  const binding = store.bind({ host: 'h', session: 's', project: 'p', task: 'a' })
  return { root, project, data, store, binding }
}
const draft = {
  objective: 'test', done: 'test', decisions: '', identifiers: '', next: 'next', lessons: '', gaps: '',
}

test('semantic config is loopback-only and rejects credentials', () => {
  assert.throws(() => embeddingConfig({}), /not configured/)
  assert.throws(() => embeddingConfig({
    SESSIONRECALL_EMBEDDING_URL: 'https://example.com/v1/embeddings',
    SESSIONRECALL_EMBEDDING_MODEL: 'm',
  }), /loopback/)
  assert.throws(() => embeddingConfig({
    SESSIONRECALL_EMBEDDING_URL: 'http://user:pass@127.0.0.1:9/v1/embeddings',
    SESSIONRECALL_EMBEDDING_MODEL: 'm',
  }), /credentials/)
  const config = embeddingConfig({
    SESSIONRECALL_EMBEDDING_URL: 'http://127.0.0.1:9/v1/embeddings',
    SESSIONRECALL_EMBEDDING_MODEL: 'm',
  })
  assert.equal(config.signature, 'm@http://127.0.0.1:9')
})

test('semantic embedding client parses an OpenAI-compatible response', async t => {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const parsed = JSON.parse(body)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        data: parsed.input.map((_text, index) => ({ index, embedding: [index + 1, 0, 0] })),
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port
  const config = embeddingConfig({
    SESSIONRECALL_EMBEDDING_URL: `http://127.0.0.1:${port}/v1/embeddings`,
    SESSIONRECALL_EMBEDDING_MODEL: 'm',
  })
  const result = await embedTexts(['one', 'two'], config)
  assert.equal(result.dimensions, 3)
  assert.deepEqual(result.vectors, [[1, 0, 0], [2, 0, 0]])
})

test('semantic index is task-scoped, replaceable and digest-checked', t => {
  const { store, binding } = workspace(t)
  const first = store.addResource('p', 'a', 'alpha', 'semantic alpha content')
  const second = store.addResource('p', 'a', 'beta', 'semantic beta content')
  const project = store.addResource('p', null, 'project', 'project semantic')
  const tutorial = store.addResource('p', 'a', 'tutorial',
    '<!-- sessionrecall:tutorial:v1 -->\n## 类型\n工具问题\n## 适用范围\nx\n## 关键词\nx\n## 何时使用\nx\n## 操作步骤\nx\n## 验证方式\nx\n## 例外或停止条件\nx\n## 来源\nx')
  assert.throws(() => store.indexSemantic(binding, [project.evidenceId], [[1, 0, 0]], 'm@test'), /task-scoped/)
  assert.throws(() => store.indexSemantic(binding, [tutorial.evidenceId], [[1, 0, 0]], 'm@test'), /tutorial/)
  const indexed = store.indexSemantic(binding, [first.evidenceId, second.evidenceId],
    [[1, 0, 0], [0, 1, 0]], 'm@test')
  assert.equal(indexed.indexed, 2)
  const hits = store.semanticSearch(binding, [1, 0, 0], 'm@test', 5)
  assert.equal(hits.results[0].evidenceId, first.evidenceId)
  store.indexSemantic(binding, [first.evidenceId], [[0, 0, 1]], 'm@test')
  assert.equal(store.one('SELECT count(*) AS count FROM embeddings WHERE evidence_id=?', first.evidenceId).count, 1)
  store.run('UPDATE resources SET body=? WHERE id=?', 'mutated body', first.evidenceId)
  assert.equal(store.semanticSearch(binding, [1, 0, 0], 'm@test', 5).results
    .some(hit => hit.evidenceId === first.evidenceId), false)
})

test('handoff attempts record start, failure and completion without overwriting', t => {
  const { store, binding } = workspace(t)
  store.beginHandoffAttempt(binding, 'manual-1', 'rev-1')
  assert.equal(store.latestHandoffAttempt(binding).phase, 'started')
  store.recordHandoffFailure(binding, 'manual-1', 'rev-1', 3, 'flush unavailable', true)
  const failed = store.latestHandoffAttempt(binding)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.recoverable, 1)
  assert.equal(failed.cut, 3)
  const saved = store.save(binding, null, draft, {
    binding, operation: 'save', requestId: 'state-1', input: { expected: null, draft },
  })
  const receipt = store.commitHandoff(binding, saved.revisionId, 0, [], [], {
    binding, operation: 'handoff', requestId: 'manual-1', input: { expected: saved.revisionId, extra: [] },
  })
  const completed = store.handoffAttempt(binding, 'manual-1')
  assert.equal(completed.status, 'completed')
  assert.equal(completed.handoff_id, receipt.handoffId)
  store.recordHandoffFailure(binding, 'manual-1', saved.revisionId, 0, 'late failure', true)
  assert.equal(store.handoffAttempt(binding, 'manual-1').status, 'completed')
})

test('rule history and rollback require an explicit expected active revision', t => {
  const { store } = workspace(t)
  const first = store.propose('project:p', null, 'rule one', null)
  const firstRevision = store.approve(first.proposalId, first.sha256, 'operator-a')
  const second = store.propose('project:p', firstRevision.revisionId, 'rule two', null)
  const secondRevision = store.approve(second.proposalId, second.sha256, 'operator-a')
  const history = store.ruleHistory('project:p')
  assert.equal(history.length, 2)
  assert.equal(history.find(row => row.id === firstRevision.revisionId).active, 0)
  assert.throws(() => store.rollbackRule('project:p', firstRevision.revisionId, null, 'operator-b'), /rollback conflict/)
  const rolledBack = store.rollbackRule('project:p', firstRevision.revisionId, secondRevision.revisionId, 'operator-b')
  assert.equal(rolledBack.previous, secondRevision.revisionId)
  assert.equal(store.rules('p')[0].body, 'rule one')
  assert.equal(store.ruleRevision(rolledBack.revisionId).approver, 'operator-b')
  const third = store.ruleHistory('project:p')
  assert.equal(third.length, 3)
})

test('dispatch batches are idempotent and enforce task boundaries and transitions', t => {
  const { store } = workspace(t)
  const input = [
    { task: 'a', role: 'implementer', model: 'model-a', fallbackModel: 'model-b' },
    { task: 'b', role: 'reviewer', model: 'model-c' },
  ]
  const first = store.createDispatches('p', 'dispatch-req-1', input, 'operator')
  const retry = store.createDispatches('p', 'dispatch-req-1', input, 'operator')
  assert.equal(retry.alreadyCreated, true)
  assert.equal(retry.batchId, first.batchId)
  assert.equal(store.listDispatches('p').summary.queued, 2)
  assert.equal(store.listDispatches('p', { task: 'a' }).total, 1)
  assert.throws(() => store.createDispatches('p', 'dispatch-req-2',
    [{ task: 'missing', role: 'x', model: 'y' }], 'operator'), /Unknown task/)
  assert.throws(() => store.createDispatches('p', 'dispatch-req-1', input.slice(0, 1), 'operator'),
    /different dispatches/)
  const dispatch = first.dispatches[0].dispatchId
  store.updateDispatch('p', dispatch, 'queued', 'running', 'started')
  store.updateDispatch('p', dispatch, 'running', 'failed', null, 'model unavailable')
  const fallen = store.applyDispatchFallback('p', dispatch)
  assert.equal(fallen.status, 'queued')
  assert.equal(fallen.model, 'model-b')
  assert.equal(fallen.fallback_model, null)
  assert.throws(() => store.updateDispatch('p', dispatch, 'running', 'completed'), /Invalid dispatch transition/)
  store.updateDispatch('p', dispatch, 'queued', 'running', 'retry')
  const completed = store.updateDispatch('p', dispatch, 'running', 'completed', 'done')
  assert.equal(completed.status, 'completed')
  assert.throws(() => store.switchDispatchModel('p', dispatch, 'model-z'), /cannot switch model/)
})