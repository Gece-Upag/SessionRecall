import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, before, describe, test } from 'node:test'
import { createInterface } from 'node:readline'
import { Workflow } from '../dist/dsh-adapter/workflow.js'
import { MemoryStore } from '../dist/storage/store.js'

const repository = fileURLToPath(new URL('..', import.meta.url))
const base = mkdtempSync(join(tmpdir(), 'sessionrecall-codex-'))
const marketplaceRoot = join(base, 'marketplace')
const dataDirectory = join(base, 'data')
const codexHome = join(base, 'codex-home')
const build = JSON.parse(execFileSync(
  process.execPath,
  [join(repository, 'scripts', 'build-codex-plugin.mjs'), '--out', marketplaceRoot],
  { cwd: repository, encoding: 'utf8' }))

const pluginRoot = join(marketplaceRoot, 'plugins', 'sessionrecall')
const serverEntry = join(pluginRoot, 'runtime', 'server.js')
const adminEntry = join(pluginRoot, 'runtime', 'admin.js')

const workspaces = {
  one: join(base, 'workspaces', 'project one'),
  two: join(base, 'workspaces', 'project-two'),
  unicode: join(base, 'workspaces', '中文 目录', '项目 一'),
  unregistered: join(base, 'workspaces', 'unregistered'),
}

const childEnvironment = {
  ...process.env,
  SESSIONRECALL_DATA_DIR: dataDirectory,
  CODEX_HOME: codexHome,
}

const children = new Set()
function track(child) {
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}

function admin(...args) {
  return execFileSync(process.execPath, [adminEntry, ...args], {
    env: { ...childEnvironment },
    encoding: 'utf8',
  })
}

function copyDirectory(source, target) {
  mkdirSync(target, { recursive: true })
  execFileSync(process.execPath, [
    '-e',
    `require('fs').cpSync(${JSON.stringify(source)}, ${JSON.stringify(target)}, { recursive: true })`,
  ])
}

function initializeLine(id = 1) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }) + '\n'
}

function firstLine(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no protocol answer')), 15000)
    createInterface({ input: child.stdout }).once('line', line => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(line))
      } catch {
        reject(new Error('stdout carried a non-protocol line: ' + line.slice(0, 200)))
      }
    })
  })
}

function stop(child) {
  try {
    if (process.platform === 'win32' && child.pid !== undefined && child.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    }
  } catch {
    // The process may already be gone.
  }
  child.stdin.destroy()
  child.stdout.destroy()
  child.stderr.destroy()
  child.kill()
  child.unref()
}

before(() => {
  rmSync(dataDirectory, { recursive: true, force: true })
  mkdirSync(codexHome, { recursive: true })
  for (const workspace of Object.values(workspaces)) mkdirSync(workspace, { recursive: true })
  admin('project-add', 'project-one', workspaces.one)
  admin('task-add', 'project-one', 'task-a')
  admin('task-add', 'project-one', 'task-b')
  admin('project-add', 'project-two', workspaces.two)
  admin('task-add', 'project-two', 'task-x')
  admin('project-add', 'project-unicode', workspaces.unicode)
  admin('task-add', 'project-unicode', 'task-c')
})

after(async () => {
  for (const child of [...children]) stop(child)
  await new Promise(resolve => setTimeout(resolve, 100))
  children.clear()
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch {
    // Windows may still hold a killed process handle briefly; the temp dir is disposable.
  }
})

/** Minimal MCP stdio client for the real built entry point. */
class Client {
  static async connect(cwd, environment = childEnvironment) {
    const child = track(spawn(process.execPath, [serverEntry], {
      cwd,
      env: { ...environment },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }))
    const client = new Client(child)
    await client.ready
    return client
  }

  constructor(child) {
    this.child = child
    this.pending = new Map()
    this.notifications = []
    this.nextId = 1
    this.stderr = ''
    child.stderr.on('data', chunk => { this.stderr += String(chunk) })
    createInterface({ input: child.stdout }).on('line', line => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        this.fail(new Error(`stdout carried a non-protocol line: ${line.slice(0, 200)}`))
        return
      }
      const entry = this.pending.get(message.id)
      if (entry === undefined) {
        this.notifications.push(message)
        return
      }
      this.pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`))
      else entry.resolve(message.result)
    })
    this.ready = new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('spawn', resolve)
    })
  }

  fail(error) {
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  request(method, params = {}) {
    const id = this.nextId++
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out; stderr: ${this.stderr.slice(-500)}`))
      }, 15000)
      this.pending.set(id, {
        method,
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
    })
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return promise
  }

  async initialize(protocolVersion = '2025-06-18') {
    const result = await this.request('initialize', {
      protocolVersion, capabilities: { experimental: {} }, clientInfo: { name: 'test', title: null, version: '1' },
    })
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    return result
  }

  async call(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args })
    const text = result.content?.[0]?.text
    if (typeof text !== 'string') throw new Error(`Tool ${name} returned no text content`)
    if (result.isError === true) throw new Error(text)
    return JSON.parse(text)
  }

  async close() {
    this.fail(new Error('client closed'))
    const exited = new Promise(resolve => {
      if (this.child.exitCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, 3000)
      timer.unref?.()
      this.child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    stop(this.child)
    await exited
  }
}

async function connect(cwd, bound, task) {
  const client = await Client.connect(cwd)
  await client.initialize()
  if (bound === true) await client.call('recall_bind', { taskId: task })
  return client
}

const draft = (overrides = {}) => ({
  objective: 'Ship the Codex plugin entry',
  done: 'Adapter, build, tests',
  decisions: 'Use the shared store without touching the DSH workflow',
  identifiers: 'codex-plugin/adapter/server.ts',
  next: 'Run the documented acceptance commands',
  lessons: 'Resolve the workspace from the host cwd only',
  gaps: 'No live chat capture by design',
  ...overrides,
})

const tutorialBody = [
  '<!-- sessionrecall:tutorial:v1 -->',
  '# Local port conflicts',
  '',
  '## 类型',
  '工具问题',
  '',
  '## 适用范围',
  'This project only.',
  '',
  '## 关键词',
  'port, EADDRINUSE',
  '',
  '## 何时使用',
  'When the user asks for the saved port-conflict tutorial.',
  '',
  '## 操作步骤',
  '1. Find the pid.',
  '',
  '## 验证方式',
  'Service restarts. Verified 2026-11-27.',
  '',
  '## 例外或停止条件',
  'Stop when the pid belongs to another user.',
  '',
  '## 来源',
  'Synthetic acceptance fixture.',
].join('\n')

const ordinaryBody = '# Ordinary resource\n\nNo tutorial marker here.\n'

describe('built Codex marketplace', () => {
  test('contains portable manifests, skill and self-contained runtime', () => {
    const catalog = JSON.parse(readFileSync(join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), 'utf8'))
    assert.equal(catalog.name, 'sessionrecall')
    assert.equal(catalog.plugins[0].name, 'sessionrecall')
    assert.equal(catalog.plugins[0].source.path, './plugins/sessionrecall')
    assert.equal(catalog.plugins[0].policy.installation, 'AVAILABLE')

    const manifest = JSON.parse(readFileSync(join(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf8'))
    assert.equal(manifest.name, 'sessionrecall')
    assert.equal(manifest.version, build.version)
    assert.equal(manifest.skills, './skills/')
    assert.equal(manifest.mcpServers, './.mcp.json')

    const mcp = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8'))
    const server = mcp.mcpServers.sessionrecall
    assert.equal(server.command, 'node')
    assert.deepEqual(server.env_vars, ['SESSIONRECALL_DATA_DIR', 'CODEX_HOME'])
    assert.match(server.args[1], /plugins',\s*'cache'/)
    assert.match(server.args[1], /'sessionrecall','sessionrecall'/)
    assert.doesNotMatch(JSON.stringify(mcp), /[A-Za-z]:[\\/]/)

    const skill = readFileSync(join(pluginRoot, 'skills', 'sessionrecall', 'SKILL.md'), 'utf8')
    assert.match(skill, /^---\nname: sessionrecall\n/)
    assert.match(skill, /tutorialOnly/)
    assert.match(skill, /isTutorial/)
    assert.match(skill, /接续/)
  })

  test('relative imports resolve inside a copied plugin directory', async () => {
    const moved = join(base, 'portable copy', '中文 插件', 'sessionrecall')
    copyDirectory(pluginRoot, moved)
    const child = track(spawn(process.execPath, [join(moved, 'runtime', 'server.js')], {
      cwd: workspaces.unicode,
      env: { ...childEnvironment },
      stdio: ['pipe', 'pipe', 'pipe'],
    }))
    try {
      child.stdin.write(initializeLine())
      const first = await firstLine(child)
      assert.equal(first.error, undefined)
      assert.equal(first.result.serverInfo.name, 'sessionrecall')
    } finally {
      stop(child)
    }
  })
})

describe('stdio protocol', () => {
  let client
  before(async () => { client = await Client.connect(workspaces.one) })
  after(async () => { await client?.close() })

  test('negotiates initialize and lists every tool with a closed schema', async () => {
    const initialize = await client.initialize('2025-06-18')
    assert.equal(initialize.protocolVersion, '2025-06-18')
    assert.equal(initialize.serverInfo.name, 'sessionrecall')
    assert.equal(initialize.serverInfo.version, build.version)

    const { tools } = await client.request('tools/list', {})
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'recall_bind', 'recall_expand', 'recall_handoff', 'recall_handoff_status', 'recall_read', 'recall_relation_propose',
      'recall_resource_save', 'recall_resume', 'recall_save', 'recall_search', 'recall_semantic_index', 'recall_tasks',
    ])
    for (const tool of tools) {
      assert.equal(tool.inputSchema.additionalProperties, false)
      assert.ok(tool.inputSchema.required === undefined || Array.isArray(tool.inputSchema.required))
    }
    const save = tools.find(tool => tool.name === 'recall_save')
    assert.deepEqual(save.inputSchema.required, ['expectedRevisionId', 'requestId', 'draft'])
    assert.equal(save.inputSchema.properties.draft.additionalProperties, false)
    const properties = JSON.stringify(tools.map(tool => tool.inputSchema.properties))
    for (const forbidden of ['projectId', 'cwd', 'sessionId', 'databasePath']) {
      assert.equal(properties.includes(`"${forbidden}"`), false)
    }
  })

  test('answers ping, ignores notifications and rejects unknown methods and tools', async () => {
    assert.deepEqual(await client.request('ping', {}), {})
    client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/anything' }) + '\n')
    await assert.rejects(client.request('totally/unknown', {}), /Method not found/)
    await assert.rejects(client.call('recall_nope'), /Unknown tool/)
  })

  test('protocol version negotiation falls back to a supported version', async () => {
    const other = await Client.connect(workspaces.one)
    try {
      const initialize = await other.initialize('1999-01-01')
      assert.equal(initialize.protocolVersion, '2025-06-18')
    } finally {
      await other.close()
    }
  })

  test('rejects every authority-shaped argument', async () => {
    for (const name of ['projectId', 'cwd', 'sessionId', 'databasePath']) {
      await assert.rejects(client.call('recall_tasks', { [name]: 'x' }), /Unknown argument/)
    }
  })
})

describe('workspace scoping and the full handoff flow', () => {
  let first
  let sessionId
  let revision1
  let resourceId
  let revision2
  let handoff

  after(async () => { await first?.close() })

  test('lists tasks before binding without reading any draft', async () => {
    first = await Client.connect(workspaces.one)
    await first.initialize()
    const tasks = await first.call('recall_tasks')
    assert.equal(tasks.projectId, 'project-one')
    assert.deepEqual(tasks.tasks.map(task => task.taskId), ['task-a', 'task-b'])
    assert.equal(tasks.adapter.host, 'codex-sessionrecall')
    assert.match(tasks.adapter.session, /^[0-9a-f-]{36}$/)
    sessionId = tasks.adapter.session
    await assert.rejects(first.call('recall_resume'), /Bind one task first/)
    await assert.rejects(first.call('recall_bind', { taskId: 'missing-task' }), /Unknown task/)
  })

  test('binds once, saves the first revision and returns the same receipt on retry', async () => {
    const bound = await first.call('recall_bind', { taskId: 'task-a' })
    assert.equal(bound.bound, true)
    assert.equal(bound.taskDraft, null)
    assert.equal(bound.schemaVersion, 6)

    const saved = await first.call('recall_save', { expectedRevisionId: null, requestId: 'save-1', draft: draft() })
    revision1 = saved.revisionId
    assert.equal(saved.parentRevisionId, null)
    const retried = await first.call('recall_save', { expectedRevisionId: null, requestId: 'save-1', draft: draft() })
    assert.deepEqual(retried, saved)
    await assert.rejects(first.call('recall_bind', { taskId: 'task-b' }), /already bound to another task/)
  })

  test('saves a resource, versions a draft and hands off the saved revision', async () => {
    const resource = await first.call('recall_resource_save', {
      label: 'tool output', body: 'archived tool output alpha 42', requestId: 'resource-1',
    })
    resourceId = resource.evidenceId
    assert.match(resourceId, /^resource:/)
    assert.equal(resource.writer, 'agent')
    const retried = await first.call('recall_resource_save', {
      label: 'tool output', body: 'archived tool output alpha 42', requestId: 'resource-1',
    })
    assert.deepEqual(retried, resource)

    const saved = await first.call('recall_save', {
      expectedRevisionId: revision1, requestId: 'save-2', draft: draft({ evidenceIds: [resourceId] }),
    })
    revision2 = saved.revisionId
    handoff = await first.call('recall_handoff', { expectedRevisionId: revision2, requestId: 'handoff-1' })
    assert.equal(handoff.revisionId, revision2)
    assert.equal(handoff.hostStoreId, 'codex-sessionrecall')
    assert.equal(handoff.sourceSessionId, sessionId)
    assert.equal(handoff.archivedThroughSeqExclusive, 0)
    assert.deepEqual(handoff.evidenceIds, [resourceId])
  })

  test('a second process resumes the handed-off state and continues the revision chain', async () => {
    const second = await Client.connect(workspaces.one)
    try {
      await second.initialize()
      const tasks = await second.call('recall_tasks')
      assert.notEqual(tasks.adapter.session, sessionId)
      await second.call('recall_bind', { taskId: 'task-a' })
      const resumed = await second.call('recall_resume', {})
      assert.equal(resumed.taskDraft.revisionId, revision2)
      assert.deepEqual(resumed.taskDraft.draft.evidenceIds, [resourceId])
      assert.equal(resumed.lastHandoff.handoffId, handoff.handoffId)
      assert.equal(resumed.handoffIsStale, false)
      const continued = await second.call('recall_save', {
        expectedRevisionId: revision2, requestId: 'save-3', draft: draft({ next: 'continued in a fresh process' }),
      })
      assert.equal(continued.parentRevisionId, revision2)
      assert.notEqual(continued.revisionId, revision2)
    } finally {
      await second.close()
    }
  })

  test('search returns bounded excerpts and pages through results', async () => {
    const hits = await first.call('recall_search', { query: 'alpha' })
    assert.equal(hits.results.length, 1)
    assert.equal(hits.results[0].evidenceId, resourceId)
    assert.equal(hits.results[0].sourceType, 'resource')
    assert.match(hits.results[0].excerpt, /alpha/)
    assert.equal(hits.results[0].text, undefined)

    for (let index = 0; index < 10; index++) {
      await first.call('recall_resource_save', {
        label: `pagination ${index}`,
        body: `pagination marker number ${index} ` + 'x'.repeat(40),
        requestId: `pagination-${index}`,
      })
    }
    const page1 = await first.call('recall_search', { query: 'pagination', limit: 3, offset: 0 })
    const page2 = await first.call('recall_search', { query: 'pagination', limit: 3, offset: 3 })
    assert.equal(page1.results.length, 3)
    assert.equal(page1.next, 3)
    assert.equal(page2.next, 6)
    assert.notEqual(page1.results[0].evidenceId, page2.results[0].evidenceId)
    await assert.rejects(first.call('recall_search', { query: 'pagination', bug: 1 }), /Unknown argument/)
    await assert.rejects(first.call('recall_search', { query: 'pagination', offset: 25 }), /offset/)
    await assert.rejects(first.call('recall_search', { query: 'pagination', offset: 20, limit: 10 }), /bounded|at most/)
    await assert.rejects(first.call('recall_search', { query: 'pagination', sourceType: 'nope' }), /sourceType/)
  })

  test('resume hot slice skips withdrawn resources', async () => {
    const current = (await first.call('recall_resume', {})).taskDraft.revisionId
    const resource = await first.call('recall_resource_save', {
      label: 'hot slice probe', body: 'hot slice visible text only in body', requestId: 'hot-slice-probe',
    })
    await first.call('recall_save', {
      expectedRevisionId: current,
      requestId: 'hot-slice-save',
      draft: draft({ evidenceIds: [resource.evidenceId] }),
    })
    admin('resource-withdraw', 'project-one', 'task-a', resource.evidenceId)
    const resumed = await first.call('recall_resume', { includeHotSlice: true })
    assert.equal(resumed.hotSlice.items.some(item => item.evidenceId === resource.evidenceId), false)
    assert.equal(JSON.stringify(resumed.hotSlice).includes('hot slice visible text only in body'), false)
  })

  test('resume exposes gap checks and hot-slice provenance only when requested', async () => {
    const plain = await first.call('recall_resume', {})
    assert.equal('gapChecks' in plain, false)
    assert.equal('hotSlice' in plain, false)
    const gaps = await first.call('recall_resume', { includeGapChecks: true })
    assert.equal(gaps.gapChecks.requested, true)
    assert.ok(['ready', 'no-draft', 'no-gaps'].includes(gaps.gapChecks.status))
    const slice = await first.call('recall_resume', { includeHotSlice: true })
    for (const item of slice.hotSlice.items) {
      assert.equal(item.historical, true)
      assert.match(item.origin.digest, /^[0-9a-f]{64}$/)
    }
  })

  test('read pages through UTF-8 text and starts resources at L0', async () => {
    const body = ('段落 🚀 ' + 'y'.repeat(50) + '\n').repeat(260)
    const resource = await first.call('recall_resource_save', {
      label: 'long resource', body, requestId: 'long-resource',
    })
    const summary = await first.call('recall_read', { evidenceId: resource.evidenceId })
    assert.equal(summary.layer, 'L0')
    assert.equal(summary.containsFullText, false)
    assert.ok(summary.previewChars <= 300)
    assert.equal(summary.totalBytes, Buffer.byteLength(body))

    const page1 = await first.call('recall_read', { evidenceId: resource.evidenceId, layer: 'L2' })
    assert.equal(page1.layer, 'L2')
    assert.equal(page1.offset, 0)
    assert.ok(Buffer.byteLength(page1.text) <= 7600)
    assert.equal(page1.hasMore, true)
    const page2 = await first.call('recall_read', { evidenceId: resource.evidenceId, layer: 'L2', offset: page1.next })
    assert.ok(page2.offset > 0)
    assert.ok(page2.text.length > 0)
    assert.equal(page1.text + page2.text, body.slice(0, page1.text.length + page2.text.length))
    await assert.rejects(first.call('recall_read', { evidenceId: resource.evidenceId, layer: 'L1', offset: 1 }), /cannot be combined/)
    await assert.rejects(first.call('recall_read', { evidenceId: 'resource:missing' }), /unavailable/)
  })
})

describe('isolation, revisions and duplicate requests', () => {
  test('another project cannot read, search or cite this project evidence', async () => {
    const firstProject = await connect(workspaces.one, true, 'task-a')
    const foreign = await connect(workspaces.two, true, 'task-x')
    try {
      const local = await firstProject.call('recall_resource_save', {
        label: 'private one', body: 'project one unique phrase zeta', requestId: 'private-one',
      })
      await assert.rejects(foreign.call('recall_read', { evidenceId: local.evidenceId }), /unavailable/)
      assert.equal((await foreign.call('recall_search', { query: 'zeta' })).results.length, 0)
      await assert.rejects(foreign.call('recall_save', {
        expectedRevisionId: null, requestId: 'foreign-save', draft: draft({ evidenceIds: [local.evidenceId] }),
      }), /unavailable|Evidence/)
    } finally {
      await firstProject.close()
      await foreign.close()
    }
  })

  test('a different task of the same project is still isolated', async () => {
    const taskA = await connect(workspaces.one, true, 'task-a')
    const taskB = await connect(workspaces.one, true, 'task-b')
    try {
      const local = await taskB.call('recall_resource_save', {
        label: 'task b only', body: 'task b unique phrase omega', requestId: 'task-b-resource',
      })
      await assert.rejects(taskA.call('recall_read', { evidenceId: local.evidenceId }), /unavailable/)
      assert.equal((await taskA.call('recall_search', { query: 'omega' })).results.length, 0)
      const own = await taskB.call('recall_search', { query: 'omega' })
      assert.equal(own.results[0].evidenceId, local.evidenceId)
    } finally {
      await taskA.close()
      await taskB.close()
    }
  })

  test('stale revisions conflict and reused request IDs are validated', async () => {
    const client = await connect(workspaces.one, true, 'task-a')
    try {
      const current = (await client.call('recall_resume', {})).taskDraft.revisionId
      const resource = await client.call('recall_resource_save', {
        label: 'revision probe', body: 'revision probe body', requestId: 'revision-probe',
      })
      const saved = await client.call('recall_save', {
        expectedRevisionId: current, requestId: 'reuse-save', draft: draft({ evidenceIds: [resource.evidenceId] }),
      })
      await assert.rejects(client.call('recall_save', {
        expectedRevisionId: current, requestId: 'stale-save', draft: draft(),
      }), /Revision conflict/)
      await assert.rejects(client.call('recall_save', {
        expectedRevisionId: saved.revisionId, requestId: 'reuse-save', draft: draft({ next: 'changed' }),
      }), /already used with different input/)
      await assert.rejects(client.call('recall_handoff', {
        expectedRevisionId: saved.revisionId, requestId: 'stale-handoff', evidenceIds: ['resource:missing'],
      }), /unavailable/)
      await assert.rejects(client.call('recall_save', {
        expectedRevisionId: saved.revisionId, requestId: 'save-unknown-field', draft: { ...draft(), extra: 'no' },
      }), /Unknown draft field/)
      await assert.rejects(client.call('recall_save', {
        expectedRevisionId: saved.revisionId,
        requestId: 'save-too-many-ids',
        draft: draft({ evidenceIds: Array.from({ length: 17 }, (_, i) => `resource:${i}`) }),
      }), /at most 16/)
      await assert.rejects(client.call('recall_save', { requestId: 'no-revision', draft: draft() }), /expectedRevisionId is required/)
      await assert.rejects(client.call('recall_handoff', {
        expectedRevisionId: 'not-the-current-revision', requestId: 'wrong-revision',
      }), /Save the current revision/)
    } finally {
      await client.close()
    }
  })

  test('a handoff retry reuses its receipt even after the revision moved', async () => {
    const client = await connect(workspaces.one, true, 'task-a')
    try {
      const revision = (await client.call('recall_resume', {})).taskDraft.revisionId
      const original = await client.call('recall_handoff', { expectedRevisionId: revision, requestId: 'handoff-retry' })
      await client.call('recall_save', {
        expectedRevisionId: revision, requestId: 'handoff-retry-save', draft: draft({ next: 'moved on' }),
      })
      const retried = await client.call('recall_handoff', { expectedRevisionId: revision, requestId: 'handoff-retry' })
      assert.deepEqual(retried, original)
      await assert.rejects(client.call('recall_handoff', {
        expectedRevisionId: revision, requestId: 'handoff-retry', evidenceIds: ['resource:other'],
      }), /already used with different input/)
    } finally {
      await client.close()
    }
  })

  test('an unregistered workspace fails closed but still speaks MCP', async () => {
    const client = await Client.connect(workspaces.unregistered)
    try {
      const initialize = await client.initialize()
      assert.equal(initialize.serverInfo.name, 'sessionrecall')
      await assert.rejects(client.call('recall_tasks'), /No registered SessionRecall project|register/i)
      await assert.rejects(client.call('recall_read', { evidenceId: 'resource:x' }), /No registered SessionRecall project|register/i)
    } finally {
      await client.close()
    }
  })
})

describe('tutorial resources are explicit only', () => {
  let client
  let tutorialId
  let ordinaryId
  before(async () => { client = await connect(workspaces.unicode, true, 'task-c') })
  after(async () => { await client?.close() })

  test('normal search and resume never expose tutorial bodies', async () => {
    const tutorial = await client.call('recall_resource_save', {
      label: 'port tutorial', body: tutorialBody, requestId: 'tutorial-1',
    })
    tutorialId = tutorial.evidenceId
    ordinaryId = (await client.call('recall_resource_save', {
      label: 'ordinary', body: ordinaryBody, requestId: 'ordinary-1',
    })).evidenceId
    await client.call('recall_save', {
      expectedRevisionId: null, requestId: 'unicode-save',
      draft: draft({ evidenceIds: [tutorialId], next: 'continue' }),
    })
    const normal = await client.call('recall_search', { query: 'port' })
    assert.equal(normal.results.some(hit => hit.evidenceId === tutorialId), false)
    const explicit = await client.call('recall_search', { query: 'port', tutorialOnly: true })
    assert.equal(explicit.results.length, 1)
    assert.equal(explicit.results[0].evidenceId, tutorialId)
    assert.equal(explicit.results[0].text, undefined)
    assert.match(explicit.results[0].excerpt, /port/i)
    const resumed = await client.call('recall_resume', { includeHotSlice: true })
    assert.equal(JSON.stringify(resumed).includes('Local port conflicts'), false)
    assert.equal(JSON.stringify(resumed.hotSlice ?? {}).includes('EADDRINUSE'), false)
  })

  test('reading a tutorial requires isTutorial and rejects invalid combinations', async () => {
    await assert.rejects(client.call('recall_read', { evidenceId: tutorialId }), /tutorial resource/)
    const read = await client.call('recall_read', { evidenceId: tutorialId, isTutorial: true })
    assert.equal(read.layer, 'L0')
    assert.match(read.preview, /sessionrecall:tutorial:v1/)
    await assert.rejects(client.call('recall_search', {
      query: 'port', tutorialOnly: true, sourceType: 'tool-result',
    }), /tutorialOnly requires/)
    await assert.rejects(client.call('recall_search', { query: 'port', tutorialOnly: 'yes' }), /must be a boolean/)
  })

  test('tutorial marker state is enforced across resource versions', async () => {
    await assert.rejects(client.call('recall_resource_save', {
      label: 'ordinary version', body: ordinaryBody, parent: tutorialId, requestId: 'tutorial-parent-mismatch',
    }), /marker must match/)
    const bad = tutorialBody.replace('## 来源\nSynthetic acceptance fixture.', '## 来源\n')
    await assert.rejects(client.call('recall_resource_save', {
      label: 'broken tutorial', body: bad, requestId: 'tutorial-invalid',
    }), /non-empty/)
    const version = await client.call('recall_resource_save', {
      label: 'port tutorial v2',
      body: tutorialBody.replace('Verified 2026-11-27.', 'Verified 2026-11-28.'),
      parent: tutorialId,
      requestId: 'tutorial-2',
    })
    assert.equal(version.parent, tutorialId)
    await assert.rejects(client.call('recall_save', {
      expectedRevisionId: (await client.call('recall_resume')).taskDraft.revisionId,
      requestId: 'cite-superseded',
      draft: draft({ evidenceIds: [tutorialId] }),
    }), /superseded/)
    assert.match(ordinaryId, /^resource:/)
  })
})

describe('shared database evidence archived by a DSH session', () => {
  const dshHost = 'dsh-acceptance-host'
  const dshSession = 'dsh-acceptance-session'
  const eventIds = []
  let store

  before(async () => {
    const model = await import(pathToFileURL(join(pluginRoot, 'runtime', 'core', 'model.js')).href)
    const storage = await import(pathToFileURL(join(pluginRoot, 'runtime', 'storage', 'store.js')).href)
    store = new storage.MemoryStore(dataDirectory)
    const binding = store.bind({ host: dshHost, session: dshSession, project: 'project-one', task: 'task-a' })
    const revision = store.task('project-one', 'task-a').current_revision
    const observations = [
      { text: 'dsh archived terminal output kappa-7', type: 'tool/result', completeness: 'inline' },
      { text: 'dsh archived assistant reply kappa-8', type: 'assistant/message', completeness: 'inline' },
      { text: 'dsh archived preview kappa-9', type: 'tool/result', completeness: 'preview-only' },
      { text: '', type: 'tool/result', completeness: 'inline' },
    ]
    const records = observations.map((observation, seq) => ({
      id: model.eventId(dshHost, dshSession, seq),
      type: observation.type,
      event: JSON.stringify({ seq, text: observation.text || 'dsh derived recall result kappa-0' }),
      completeness: observation.completeness,
      searchable: observation.text,
      origin: { host: dshHost, session: dshSession, seq, inherited: false },
    }))
    eventIds.push(...records.map(record => record.id))
    store.commitHandoff(binding, revision, observations.length, records, [], {
      binding, operation: 'handoff', requestId: 'dsh-handoff-seed', input: { seed: 1 },
    })
  })

  after(() => store?.close())

  test('search finds DSH-archived evidence inside the bound task only', async () => {
    const client = await connect(workspaces.one, true, 'task-a')
    try {
      const hits = await client.call('recall_search', { query: 'kappa-7' })
      assert.equal(hits.results.length, 1)
      assert.equal(hits.results[0].evidenceId, eventIds[0])
      assert.equal(hits.results[0].sourceType, 'tool-result')
      const chat = await client.call('recall_search', { query: 'kappa-8', sourceType: 'chat-message' })
      assert.equal(chat.results[0].evidenceId, eventIds[1])
      assert.equal((await client.call('recall_search', { query: 'kappa-8', sourceType: 'tool-result' })).results.length, 0)
    } finally {
      await client.close()
    }
  })

  test('reads layered DSH evidence by ID and applies citation boundaries', async () => {
    const client = await connect(workspaces.one, true, 'task-a')
    try {
      const read = await client.call('recall_read', { evidenceId: eventIds[0] })
      assert.equal(read.evidenceId, eventIds[0])
      assert.match(read.text, /kappa-7/)
      assert.equal(read.origin.host, dshHost)
      const preview = await client.call('recall_read', { evidenceId: eventIds[2] })
      assert.equal(preview.completeness, 'preview-only')
      const derived = await client.call('recall_read', { evidenceId: eventIds[3] })
      assert.equal(derived.derived, true)

      const resumed = await client.call('recall_resume', {})
      const cited = await client.call('recall_save', {
        expectedRevisionId: resumed.taskDraft.revisionId,
        requestId: 'cite-dsh-event',
        draft: draft({ evidenceIds: [eventIds[0]] }),
      })
      assert.ok(cited.revisionId)
      await assert.rejects(client.call('recall_save', {
        expectedRevisionId: cited.revisionId,
        requestId: 'cite-dsh-preview',
        draft: draft({ evidenceIds: [eventIds[2]] }),
      }), /Preview-only/)
      await assert.rejects(client.call('recall_save', {
        expectedRevisionId: cited.revisionId,
        requestId: 'cite-dsh-derived',
        draft: draft({ evidenceIds: [eventIds[3]] }),
      }), /source evidence ID rather than a recall result/)
      const asResource = await client.call('recall_resource_save', {
        label: 'DSH output',
        body: 'dsh archived terminal output kappa-7',
        sourceEvidenceId: eventIds[0],
        requestId: 'dsh-as-resource',
      })
      assert.match(asResource.evidenceId, /^resource:/)
      const citedResource = await client.call('recall_save', {
        expectedRevisionId: cited.revisionId,
        requestId: 'cite-dsh-resource',
        draft: draft({ evidenceIds: [asResource.evidenceId] }),
      })
      assert.ok(citedResource.revisionId)
      const handedOff = await client.call('recall_handoff', {
        expectedRevisionId: citedResource.revisionId,
        evidenceIds: [eventIds[0]],
        requestId: 'dsh-handoff',
      })
      assert.ok(handedOff.evidenceIds.includes(eventIds[0]))
      assert.ok(handedOff.evidenceIds.includes(asResource.evidenceId))
    } finally {
      await client.close()
    }
  })

  test('another project cannot read the DSH evidence', async () => {
    const client = await connect(workspaces.two, true, 'task-x')
    try {
      await assert.rejects(client.call('recall_read', { evidenceId: eventIds[0] }), /unavailable/)
      assert.equal((await client.call('recall_search', { query: 'kappa-7' })).results.length, 0)
    } finally {
      await client.close()
    }
  })

  test('adapter handoff never scanned or copied DSH events', async () => {
    const row = store.one('SELECT count(*) AS count FROM events WHERE host=?', 'codex-sessionrecall')
    assert.equal(row.count, 0)
  })
})

describe('portable bootstrap from a Codex home', () => {
  const bootstrapHome = join(base, 'bootstrap-home')
  const cacheRoot = join(bootstrapHome, 'plugins', 'cache', 'sessionrecall', 'sessionrecall')
  const versioned = join(cacheRoot, build.version)
  const local = join(cacheRoot, 'local')

  async function startFromManifest(home) {
    const mcp = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8'))
    const child = track(spawn('node', mcp.mcpServers.sessionrecall.args, {
      cwd: workspaces.one,
      env: { ...childEnvironment, CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    }))
    try {
      child.stdin.write(initializeLine())
      return await firstLine(child)
    } finally {
      stop(child)
    }
  }

  test('the versioned cache copy starts the MCP server', async () => {
    copyDirectory(pluginRoot, versioned)
    const first = await startFromManifest(bootstrapHome)
    assert.equal(first.result.serverInfo.name, 'sessionrecall')
  })

  test('the local cache copy is accepted as a fallback', async () => {
    rmSync(versioned, { recursive: true, force: true })
    copyDirectory(pluginRoot, local)
    const first = await startFromManifest(bootstrapHome)
    assert.equal(first.result.serverInfo.name, 'sessionrecall')
  })
})

/**
 * Opt-in proof against a real installed Codex CLI. Set SESSIONRECALL_CODEX_BIN
 * to the absolute codex executable path (for example the codex.exe behind a
 * codex.cmd shim). It uses an isolated CODEX_HOME, a local marketplace and the
 * app-server protocol only: no model call, no network and no access to a
 * personal Codex configuration.
 */
describe('real Codex CLI install and MCP discovery', {
  skip: process.env.SESSIONRECALL_CODEX_BIN
    ? false
    : 'set SESSIONRECALL_CODEX_BIN to the absolute codex executable path',
}, () => {
  const codexBin = process.env.SESSIONRECALL_CODEX_BIN
  const home = join(base, 'e2e-codex-home')
  const stateRoot = join(base, 'e2e-state-root')
  const environment = () => ({ ...childEnvironment, CODEX_HOME: home })

  before(() => {
    mkdirSync(home, { recursive: true })
    mkdirSync(stateRoot, { recursive: true })
    const add = JSON.parse(execFileSync(codexBin, [
      'plugin', 'marketplace', 'add', marketplaceRoot, '--json',
    ], { env: environment(), encoding: 'utf8' }))
    assert.equal(add.marketplaceName, 'sessionrecall')
    const install = JSON.parse(execFileSync(codexBin, [
      'plugin', 'add', 'sessionrecall@sessionrecall', '--json',
    ], { env: environment(), encoding: 'utf8' }))
    assert.equal(install.pluginId, 'sessionrecall@sessionrecall')
    assert.ok(readFileSync(join(install.installedPath, 'runtime', 'server.js'), 'utf8').length > 0)
    assert.match(readFileSync(join(home, 'config.toml'), 'utf8'), /\[plugins\."sessionrecall@sessionrecall"\]\s*\nenabled = true/)
  })

  after(() => {
    for (const child of [...children]) stop(child)
    children.clear()
  })

  /** One app-server for both threads; the process cwd itself is a neutral root. */
  async function withAppServer(run) {
    const child = track(spawn(codexBin, ['app-server', '--stdio'], {
      cwd: stateRoot,
      env: environment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    }))
    const pending = new Map()
    let nextId = 1
    let log = ''
    child.stderr.on('data', chunk => { log = (log + String(chunk)).slice(-1500) })
    child.on('error', error => { log += '\nSPAWN ERROR ' + String(error) })
    child.on('exit', (code, signal) => { log += `\nEXIT ${code} ${signal}` })
    createInterface({ input: child.stdout }).on('line', line => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
      else entry.resolve(message.result)
    })
    const request = (method, params = {}) => {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(
          `${method} timed out; pid=${child.pid} code=${child.exitCode}; stderr=${log}`)), 30000)
        pending.set(id, {
          resolve: value => { clearTimeout(timer); resolve(value) },
          reject: error => { clearTimeout(timer); reject(error) },
        })
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      })
    }
    try {
      await request('initialize', {
        clientInfo: { name: 'sessionrecall-e2e', title: null, version: '1' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      })
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
      return await run(request)
    } finally {
      pending.clear()
      child.stdin.end()
      await new Promise(resolve => {
        if (child.exitCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(resolve, 5000)
        timer.unref?.()
        child.once('close', () => { clearTimeout(timer); resolve() })
      })
      stop(child)
    }
  }

  async function inspectWorkspace(request, cwd) {
    const thread = await request('thread/start', {
      cwd, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
    })
    const status = await request('mcpServerStatus/list', {
      threadId: thread.thread.id, serverName: 'sessionrecall', detail: 'full',
    })
    const server = (status.data ?? []).find(entry => entry.name === 'sessionrecall')
    assert.equal(server?.runtimeStatus, 'connected')
    assert.equal(Object.keys(server.tools ?? {}).length, 8)
    const tasks = await request('mcpServer/tool/call', {
      threadId: thread.thread.id, server: 'sessionrecall', tool: 'recall_tasks', arguments: {},
    })
    const skills = await request('skills/list', { cwds: [cwd], forceReload: true })
    return {
      projectId: JSON.parse(tasks.content[0].text).projectId,
      tools: Object.keys(server.tools).sort(),
      skills: skills.data?.[0]?.skills?.map(skill => skill.name) ?? [],
    }
  }

  test('installs from a local marketplace and resolves each thread workspace', async () => {
    await withAppServer(async request => {
      const first = await inspectWorkspace(request, workspaces.one)
      assert.equal(first.projectId, 'project-one')
      assert.deepEqual(first.tools, [
        'recall_bind', 'recall_expand', 'recall_handoff', 'recall_handoff_status', 'recall_read', 'recall_relation_propose',
        'recall_resource_save', 'recall_resume', 'recall_save', 'recall_search', 'recall_semantic_index', 'recall_tasks',
      ])
      assert.ok(first.skills.some(name => name.includes('sessionrecall')))
      const second = await inspectWorkspace(request, workspaces.two)
      assert.equal(second.projectId, 'project-two')
    })
  })
})

describe('cross-host relation acceptance', () => {
  const dshSession = 'dsh-cross-host-session'
  let codex
  let dshStore
  let dshWorkflow
  let dshExec

  before(async () => {
    codex = await connect(workspaces.one, true, 'task-a')
    dshStore = new MemoryStore(dataDirectory)
    dshStore.bind({
      host: 'dsh-acceptance-host', session: dshSession, project: 'project-one', task: 'task-a',
    })
    const session = { id: dshSession, header: { id: dshSession, cwd: workspaces.one } }
    const sessions = new Map([[dshSession, session]])
    dshWorkflow = new Workflow({
      sessions: { get: id => sessions.get(id), async flush() { return true } },
      sessionQuery: { async observeSession() { throw new Error('not observed in this test') } },
      sessionPersistence: { open() {} },
    }, dshStore, undefined, 'dsh-acceptance-host')
    dshExec = { agent: { session } }
  })

  after(async () => {
    try { dshStore?.close() } catch { /* already closed */ }
    await codex?.close()
  })

  const review = batchId => JSON.parse(admin('relation-review', 'project-one', 'task-a', batchId))

  test('one host proposes, approval makes the edge visible to the other host', async () => {
    const source = await codex.call('recall_resource_save', {
      label: '跨宿主方案', body: 'cross host alpha 8642', requestId: 'cross-source',
    })
    const target = await codex.call('recall_resource_save', {
      label: '跨宿主实现', body: 'cross host beta 9753', requestId: 'cross-target',
    })
    const proposal = {
      source: source.evidenceId, target: target.evidenceId, type: 'implements', reason: '跨宿主实现对应方案',
      citations: [{ evidenceId: source.evidenceId, quote: '8642' }],
    }
    const proposed = await codex.call('recall_relation_propose', { requestId: 'cross-1', proposals: [proposal] })
    assert.match(proposed.batchId, /^batch:/)
    assert.equal(proposed.relations[0].status, 'pending')
    assert.equal((await codex.call('recall_expand', { evidenceId: source.evidenceId })).results.length, 0)
    assert.equal((await dshWorkflow.expand({ evidenceId: source.evidenceId }, dshExec)).results.length, 0)

    const reviewed = review(proposed.batchId)
    assert.equal(reviewed.target, proposed.batchId)
    const approved = JSON.parse(admin('relation-approve', 'project-one', 'task-a',
      reviewed.target, reviewed.reviewDigest))
    assert.equal(approved.relations[0].status, 'active')

    const fromCodex = await codex.call('recall_expand', { evidenceId: source.evidenceId })
    assert.equal(fromCodex.results[0].evidenceId, target.evidenceId)
    assert.deepEqual(fromCodex.results[0].path[0].refs, [{ evidenceId: source.evidenceId, quote: '8642' }])
    const fromDsh = await dshWorkflow.expand({ evidenceId: source.evidenceId }, dshExec)
    assert.equal(fromDsh.results[0].evidenceId, target.evidenceId)
    assert.equal(fromDsh.results[0].path[0].direction, 'forward')

    const read = await dshWorkflow.read({ evidenceId: target.evidenceId, layer: 'L2' }, dshExec)
    assert.equal(read.text, 'cross host beta 9753')

    // The reverse direction: DSH proposes, the operator approves in the CLI, and
    // the Codex connection discovers and reads the target.
    const dshSource = await dshWorkflow.resourceSave({
      label: 'DSH 方案', body: 'dsh cross alpha 6666', requestId: 'dsh-cross-source',
    }, dshExec)
    const dshTarget = await dshWorkflow.resourceSave({
      label: 'DSH 实现', body: 'dsh cross beta 7777', requestId: 'dsh-cross-target',
    }, dshExec)
    const dshProposed = await dshWorkflow.relationPropose({
      requestId: 'dsh-cross-1',
      proposals: [{
        source: dshSource.evidenceId, target: dshTarget.evidenceId, type: 'derived_from',
        reason: 'DSH 端提案', citations: [{ evidenceId: dshSource.evidenceId, quote: '6666' }],
      }],
    }, dshExec)
    assert.equal(dshProposed.relations[0].status, 'pending')
    assert.equal((await codex.call('recall_expand', { evidenceId: dshSource.evidenceId })).results.length, 0)
    const dshReview = review(dshProposed.batchId)
    JSON.parse(admin('relation-approve', 'project-one', 'task-a', dshReview.target, dshReview.reviewDigest))
    const codexSees = await codex.call('recall_expand', { evidenceId: dshSource.evidenceId })
    assert.equal(codexSees.results[0].evidenceId, dshTarget.evidenceId)
    const codexRead = await codex.call('recall_read', { evidenceId: dshTarget.evidenceId, layer: 'L2' })
    assert.equal(codexRead.text, 'dsh cross beta 7777')
  })

  test('retries and repeated approvals are idempotent across hosts', async () => {
    const source = await codex.call('recall_resource_save', {
      label: '竞态方案', body: 'race alpha 1111', requestId: 'race-source',
    })
    const target = await codex.call('recall_resource_save', {
      label: '竞态实现', body: 'race beta 2222', requestId: 'race-target',
    })
    const proposal = {
      source: source.evidenceId, target: target.evidenceId, type: 'derived_from', reason: '竞态重试',
      citations: [{ evidenceId: target.evidenceId, quote: '2222' }],
    }
    const first = await codex.call('recall_relation_propose', { requestId: 'race-1', proposals: [proposal] })
    assert.deepEqual(await codex.call('recall_relation_propose', { requestId: 'race-1', proposals: [proposal] }), first)

    const reviewed = review(first.batchId)
    const one = JSON.parse(admin('relation-approve', 'project-one', 'task-a',
      reviewed.target, reviewed.reviewDigest))
    const two = JSON.parse(admin('relation-approve', 'project-one', 'task-a',
      reviewed.target, reviewed.reviewDigest))
    assert.equal(one.relations[0].status, 'active')
    assert.equal(two.alreadyActive, true)

    const duplicate = await codex.call('recall_relation_propose', {
      requestId: 'race-2', proposals: [proposal],
    })
    assert.equal(duplicate.batchId, null)
    assert.equal(duplicate.relations[0].duplicate, true)
    assert.equal(duplicate.relations[0].status, 'active')
  })

  test('version changes, stale rejections, conflicts and withdrawals stay consistent', async () => {
    // Versioning an endpoint after review makes the batch unapprovable.
    const old = await codex.call('recall_resource_save', {
      label: '旧接口', body: 'version one 2468', requestId: 'ver-1',
    })
    const side = await codex.call('recall_resource_save', {
      label: '旁证', body: 'version side 1357', requestId: 'ver-side',
    })
    const versioned = await codex.call('recall_relation_propose', {
      requestId: 'ver-rel',
      proposals: [{
        source: old.evidenceId, target: side.evidenceId, type: 'related_to', reason: '版本前',
        citations: [{ evidenceId: old.evidenceId, quote: '2468' }],
      }],
    })
    const versionedReview = review(versioned.batchId)
    await codex.call('recall_resource_save', {
      label: '新接口', body: 'version two 2468', requestId: 'ver-2', parent: old.evidenceId,
    })
    const failed = spawnSync(process.execPath, [
      adminEntry, 'relation-approve', 'project-one', 'task-a',
      versionedReview.target, versionedReview.reviewDigest,
    ], { env: { ...childEnvironment }, encoding: 'utf8' })
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr, /superseded/)
    const rejected = JSON.parse(admin('relation-reject', 'project-one', 'task-a',
      versionedReview.target, versionedReview.reviewDigest, '版本已更替'))
    assert.equal(rejected.relations[0].status, 'rejected')

    // Conflict edges are visible but terminal: the node behind one is not entered.
    const a = await codex.call('recall_resource_save', {
      label: '冲突A', body: 'conflict alpha 11', requestId: 'cf-a',
    })
    const b = await codex.call('recall_resource_save', {
      label: '冲突B', body: 'conflict beta 22', requestId: 'cf-b',
    })
    const c = await codex.call('recall_resource_save', {
      label: '冲突C', body: 'conflict gamma 33', requestId: 'cf-c',
    })
    const conflicts = await codex.call('recall_relation_propose', {
      requestId: 'cf-1',
      proposals: [
        {
          source: a.evidenceId, target: b.evidenceId, type: 'contradicts', reason: '互相矛盾',
          citations: [
            { evidenceId: a.evidenceId, quote: 'alpha 11' },
            { evidenceId: b.evidenceId, quote: 'beta 22' },
          ],
        },
        {
          source: b.evidenceId, target: c.evidenceId, type: 'related_to', reason: '冲突终点不继续',
          citations: [{ evidenceId: b.evidenceId, quote: 'beta 22' }],
        },
      ],
    })
    const conflictReview = review(conflicts.batchId)
    JSON.parse(admin('relation-approve', 'project-one', 'task-a',
      conflictReview.target, conflictReview.reviewDigest))
    const expanded = await codex.call('recall_expand', { evidenceId: a.evidenceId, maxDepth: 2 })
    const byId = new Map(expanded.results.map(item => [item.evidenceId, item]))
    assert.equal(byId.get(b.evidenceId).conflict, true)
    assert.equal(byId.has(c.evidenceId), false)

    // Withdrawing an endpoint removes the edge from expansion on both hosts.
    const withdrawSource = await codex.call('recall_resource_save', {
      label: '撤回源', body: 'withdraw alpha 4444', requestId: 'wd-source',
    })
    const withdrawTarget = await codex.call('recall_resource_save', {
      label: '撤回目标', body: 'withdraw beta 5555', requestId: 'wd-target',
    })
    const live = await codex.call('recall_relation_propose', {
      requestId: 'wd-1',
      proposals: [{
        source: withdrawSource.evidenceId, target: withdrawTarget.evidenceId, type: 'implements',
        reason: '撤回前', citations: [{ evidenceId: withdrawSource.evidenceId, quote: '4444' }],
      }],
    })
    const liveReview = review(live.batchId)
    JSON.parse(admin('relation-approve', 'project-one', 'task-a', liveReview.target, liveReview.reviewDigest))
    assert.equal((await codex.call('recall_expand', { evidenceId: withdrawSource.evidenceId })).results.length, 1)
    admin('resource-withdraw', 'project-one', 'task-a', withdrawTarget.evidenceId)
    assert.equal((await codex.call('recall_expand', { evidenceId: withdrawSource.evidenceId })).results.length, 0)
    assert.equal((await dshWorkflow.expand({ evidenceId: withdrawSource.evidenceId }, dshExec)).results.length, 0)
  })

  test('cross-task and tutorial evidence cannot enter relations or expansion', async () => {
    const foreign = await connect(workspaces.one, true, 'task-b')
    try {
      const other = await foreign.call('recall_resource_save', {
        label: '别任务资料', body: 'foreign task 4242', requestId: 'xg-foreign',
      })
      const own = await codex.call('recall_resource_save', {
        label: '本任务资料', body: 'own task 4343', requestId: 'xg-own',
      })
      await assert.rejects(codex.call('recall_relation_propose', {
        requestId: 'xg-1',
        proposals: [{
          source: other.evidenceId, target: own.evidenceId, type: 'related_to', reason: '跨任务',
          citations: [{ evidenceId: other.evidenceId, quote: '4242' }],
        }],
      }), /unavailable/)
      await assert.rejects(codex.call('recall_expand', { evidenceId: other.evidenceId }), /unavailable/)
      await assert.rejects(dshWorkflow.expand({ evidenceId: other.evidenceId }, dshExec), /unavailable/)
    } finally {
      await foreign.close()
    }
    const tutorial = await codex.call('recall_resource_save', {
      label: '关系教程', body: tutorialBody, requestId: 'xg-tutorial',
    })
    const own = await codex.call('recall_resource_save', {
      label: '教程旁证', body: 'tutorial side 4545', requestId: 'xg-side',
    })
    await assert.rejects(codex.call('recall_relation_propose', {
      requestId: 'xg-2',
      proposals: [{
        source: tutorial.evidenceId, target: own.evidenceId, type: 'related_to', reason: '教程不可作端点',
        citations: [{ evidenceId: own.evidenceId, quote: '4545' }],
      }],
    }), /tutorial/)
  })
})