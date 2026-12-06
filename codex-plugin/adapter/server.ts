import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { MemoryStore } from '../../src/storage/store.js'
import { definitions, Tools } from './tools.js'
import { version } from './version.js'

/**
 * Codex MCP stdio adapter for SessionRecall.
 *
 * The process cwd is the only workspace authority. It is supplied by the Codex
 * MCP client for the thread, resolved once through MemoryStore.projectForCwd,
 * and never accepted from tool arguments.
 */
const protocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
const latestProtocol = protocolVersions[0]
const serverInfo = { name: 'sessionrecall', title: 'SessionRecall', version }
const adapterSession = randomUUID()
const workspace = process.cwd()

interface Request { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown }

let store: MemoryStore | undefined
let storeError: string | undefined
let tools: Tools | undefined
let toolsError: string | undefined

function openStore(): MemoryStore | undefined {
  if (store !== undefined || storeError !== undefined) return store
  try {
    store = new MemoryStore()
    return store
  } catch (error) {
    storeError = messageOf(error)
    return undefined
  }
}

function openTools(): Tools | undefined {
  if (tools !== undefined || toolsError !== undefined) return tools
  const opened = openStore()
  if (opened === undefined) {
    toolsError = `SessionRecall storage is unavailable: ${storeError ?? 'unknown error'}`
    return undefined
  }
  try {
    tools = new Tools(opened, workspace, adapterSession)
    return tools
  } catch (error) {
    toolsError = messageOf(error)
    return undefined
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function write(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function failure(id: string | number | null, code: number, message: string): void {
  write({ jsonrpc: '2.0', id, error: { code, message } })
}

function toolFailure(id: string | number | null, error: unknown): void {
  write({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: 'SessionRecall error: ' + messageOf(error) }], isError: true },
  })
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

async function dispatch(tool: Tools | undefined, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (tool === undefined) {
    throw new Error(
      `SessionRecall cannot serve this Codex workspace (${workspace}): ${toolsError ?? storeError ?? 'unknown error'}. ` +
      `If the workspace is not registered, add it with "project-add <project-id> <absolute-workspace>" from the plugin runtime admin entry, then start a new Codex session.`)
  }
  switch (name) {
    case 'recall_tasks': return tool.tasks()
    case 'recall_bind': return tool.bind(args)
    case 'recall_resume': return tool.resume(args)
    case 'recall_save': return tool.save(args)
    case 'recall_handoff': return tool.handoff(args)
    case 'recall_handoff_status': return tool.handoffStatus()
    case 'recall_search': return tool.search(args)
    case 'recall_semantic_index': return tool.semanticIndex(args)
    case 'recall_read': return tool.read(args)
    case 'recall_expand': return tool.expand(args)
    case 'recall_relation_propose': return tool.relationPropose(args)
    case 'recall_resource_save': return tool.resourceSave(args)
    default: throw new Error(`Unknown SessionRecall tool: ${name}`)
  }
}

async function callTool(id: string | number | null, params: unknown): Promise<void> {
  const input = object(params)
  if (input === undefined || typeof input.name !== 'string') {
    failure(id, -32602, 'tools/call requires a tool name')
    return
  }
  const definition = definitions.find(entry => entry.name === input.name)
  if (definition === undefined) {
    failure(id, -32602, `Unknown tool: ${input.name}`)
    return
  }
  const args = input.arguments === undefined ? {} : object(input.arguments)
  if (args === undefined) {
    failure(id, -32602, 'Tool arguments must be an object')
    return
  }
  const properties = Object.keys(definition.inputSchema.properties ?? {})
  const unknown = Object.keys(args).filter(key => !properties.includes(key))
  if (unknown.length > 0) {
    toolFailure(id, new Error(
      `Unknown argument ${unknown.join(', ')}. Project, workspace, session and database paths are fixed by the host and cannot be passed as arguments`))
    return
  }
  for (const required of definition.inputSchema.required ?? []) {
    if (!(required in args)) {
      toolFailure(id, new Error(`${required} is required`))
      return
    }
  }
  try {
    const value = await dispatch(openTools(), input.name, args)
    write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
  } catch (error) {
    toolFailure(id, error)
  }
}

function handle(message: Request): void {
  if (typeof message.method !== 'string') {
    if (message.id !== undefined) failure(message.id ?? null, -32600, 'Invalid request')
    return
  }
  const { method, id } = message
  if (method === 'initialize') {
    const requested = object(message.params)?.protocolVersion
    const negotiated = typeof requested === 'string' && (protocolVersions as readonly string[]).includes(requested)
      ? requested
      : latestProtocol
    write({
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions: 'SessionRecall recalls saved task state and archived evidence. Read the sessionrecall skill before using these tools.',
      },
    })
    return
  }
  if (method.startsWith('notifications/')) return
  if (method === 'ping') {
    write({ jsonrpc: '2.0', id: id ?? null, result: {} })
    return
  }
  if (method === 'tools/list') {
    write({
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        tools: definitions.map(entry => ({
          name: entry.name,
          description: entry.description,
          inputSchema: entry.inputSchema,
        })),
      },
    })
    return
  }
  if (method === 'tools/call') {
    void callTool(id ?? null, message.params)
    return
  }
  if (id !== undefined) failure(id ?? null, -32601, `Method not found: ${method}`)
}

process.on('uncaughtException', error => {
  process.stderr.write(`sessionrecall: uncaught ${messageOf(error)}\n`)
  process.exitCode = 1
})

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
reader.on('line', line => {
  if (line.trim() === '') return
  let message: Request
  try {
    message = JSON.parse(line) as Request
  } catch {
    failure(null, -32700, 'Parse error')
    return
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    failure(null, -32600, 'Invalid request')
    return
  }
  try {
    handle(message)
  } catch (error) {
    process.stderr.write(`sessionrecall: ${messageOf(error)}\n`)
    if (message.id !== undefined) failure(message.id ?? null, -32603, 'Internal error')
  }
})

reader.on('close', () => {
  store?.close()
  store = undefined
})