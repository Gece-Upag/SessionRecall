import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { draftFields } from '../core/model.js'
import { expandLimits, relationLimits, relationTypes } from '../storage/relations.js'
import { schemaVersion } from '../storage/schema.js'
import { MemoryStore } from '../storage/store.js'
import { startupMessage } from './startup-hint.js'
import { Workflow, type Execution, type Services } from './workflow.js'

export const name = 'session-recall'
export const inject = ['tools', 'sessions', 'sessionQuery', 'sessionPersistence']

const bundle = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
const loadedEntry = realpathSync(fileURLToPath(import.meta.url))
const entrySha256 = createHash('sha256').update(readFileSync(loadedEntry)).digest('hex')

interface StartupAgent {
  session: {
    id: string
    header: { cwd?: string; origin?: 'subagent'; isSeeded?: boolean }
  }
  inject(message: unknown): void
}
interface Host extends Services {
  tools: { register(definition: Record<string, unknown>): unknown }
  effect(factory: () => () => void): unknown
  on(event: 'agent/created', listener: (payload: { agent: StartupAgent; source: string }) => void): unknown
}

const text = { type: 'string' }
const revision = { anyOf: [text, { type: 'null' }] }
const ids = { type: 'array', items: text, maxItems: 16 }
const draft = {
  type: 'object',
  properties: { ...Object.fromEntries(draftFields.map(key => [key, text])), evidenceIds: ids },
  required: [...draftFields],
  additionalProperties: false,
}

function register(
  ctx: Host, name: string, description: string, properties: Record<string, unknown>, required: string[],
  execute: (args: Record<string, unknown>, exec: Execution) => unknown,
) {
  ctx.tools.register({
    name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: {
      schema: text,
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    execute: async (args: unknown, exec: Execution) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)
          || Object.keys(args).some(key => !Object.hasOwn(properties, key))) throw new Error('Invalid recall tool arguments')
      return JSON.stringify(await execute(args as Record<string, unknown>, exec))
    },
  })
}

export function apply(ctx: Host): void {
  const store = new MemoryStore()
  try {
    const workflow = new Workflow(ctx, store)
    const startupSeen = new WeakSet<object>()
    ctx.on('agent/created', ({ agent, source }) => {
      try {
        const header = agent.session.header
        if (source !== 'startup' || header.origin === 'subagent' || header.isSeeded || header.cwd === undefined) return
        workflow.store.projectForCwd(header.cwd)
        if (workflow.store.getBinding(workflow.hostId, agent.session.id) !== undefined) return
        if (startupSeen.has(agent.session)) return
        startupSeen.add(agent.session)
        agent.inject(startupMessage())
      } catch {
        // A hint must never fail agent creation.
      }
    })
    register(ctx, 'recall_status', 'Check SessionRecall host, storage and loaded bundle readiness.', {}, [], () => ({
      sqlite: true, observeSession: true, flush: true, persistence: true,
      bundleVersion: bundle.version, entry: loadedEntry, entrySha256, schemaVersion,
    }))
    register(ctx, 'recall_resume', 'With no task selector, list candidates or resume the bound task. To open the host selection menu, pass confirmSelection: true and omit taskId. To resume by ID, pass taskId and omit confirmSelection. The two parameters are mutually exclusive. First binding requires the user’s confirmation. Pass includeHotSlice for a bounded excerpt of explicit and recent handoff evidence; pass includeGapChecks for a bounded, read-only Gaps verification checklist that never reads workspace files.',
      {
        taskId: { ...text, description: 'Task ID. Omit confirmSelection when passing this parameter.' },
        includeHotSlice: { type: 'boolean' },
        includeGapChecks: { type: 'boolean' },
        confirmSelection: { type: 'boolean', description: 'Pass true to ask the user to select a task in the host menu. Omit taskId whenever this parameter is present.' },
      }, [],
      workflow.resume.bind(workflow))
    register(ctx, 'recall_save', 'Save all seven task draft sections using the current revision ID, or null for the first revision.',
      { taskId: text, expectedRevisionId: revision, draft, requestId: text }, ['expectedRevisionId', 'draft', 'requestId'],
      workflow.save.bind(workflow))
    register(ctx, 'recall_handoff', 'Flush and archive the source Session for another Session to continue the saved task. DSH may optionally auto-handoff after save when explicitly enabled by SESSIONRECALL_HANDOFF_TRIGGER=on-save; Codex is manual only.',
      { taskId: text, expectedRevisionId: text, evidenceIds: ids, requestId: text }, ['expectedRevisionId', 'requestId'],
      workflow.handoff.bind(workflow))
    register(ctx, 'recall_handoff_status', 'Read the latest durable handoff attempt (phase, status, cutoff, recoverable error) and this host\'s handoff/trigger capabilities.',
      {}, [], workflow.handoffStatus.bind(workflow))
    register(ctx, 'recall_search', 'Find keyword matches in evidence assigned to this task. Resources and tool results rank before chat and drafts. Set tutorialOnly:true only when the user explicitly asks for a saved tutorial or a previously saved solution to this problem; tutorial content is reference material and the current user instruction takes precedence. mode:"semantic" or "hybrid" requires an explicitly configured local embedding service; the default is keyword.',
      {
        query: text, sessionId: text, tutorialOnly: { type: 'boolean' },
        mode: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'] },
        sourceType: { type: 'string', enum: ['resource', 'tool-result', 'tool-call', 'chat-message', 'draft'] },
      }, ['query'], workflow.search.bind(workflow))
    register(ctx, 'recall_semantic_index', 'Explicitly embed and index archived evidence of the bound task with the configured local embedding service. Nothing is sent automatically; evidence IDs are required.',
      { evidenceIds: ids }, ['evidenceIds'], workflow.semanticIndex.bind(workflow))
    register(ctx, 'recall_read', 'Read historical evidence by ID. For events and revisions, start with evidenceId alone. Resources default to L0 and support L1 outlines. Use L2 for full text. The original view requires a verified external original.',
      {
        evidenceId: text, layer: { type: 'string', enum: ['L0', 'L1', 'L2'] },
        offset: { type: 'integer', minimum: 0 }, view: { type: 'string', enum: ['event', 'original'] },
      },
      ['evidenceId'], workflow.read.bind(workflow))
    register(ctx, 'recall_expand', 'Expand from one validated evidence ID along approved relations of the bound task. The default is one hop; two hops is the maximum. Conflict edges are returned as terminal hints and are never traversed. Every hop reports relation, direction, reason and supporting quotes, and the response is trimmed to 8 KiB by whole candidates.',
      {
        evidenceId: text,
        maxDepth: { type: 'integer', minimum: 1, maximum: expandLimits.maxDepth },
        limit: { type: 'integer', minimum: 1, maximum: expandLimits.maxLimit },
        relationTypes: {
          type: 'array', items: { type: 'string', enum: [...relationTypes] }, maxItems: relationTypes.length,
        },
      },
      ['evidenceId'], workflow.expand.bind(workflow))
    register(ctx, 'recall_relation_propose', 'Submit relation proposals for operator approval. Proposals stay pending and invisible to expansion until the operator approves them in the local CLI; this tool never approves. Endpoints and citations must be valid evidence of the bound task, and every citation needs an exact quote.',
      {
        requestId: text,
        proposals: {
          type: 'array', maxItems: relationLimits.proposalsPerRequest,
          items: {
            type: 'object',
            properties: {
              source: text, target: text,
              type: { type: 'string', enum: [...relationTypes] },
              reason: text,
              citations: {
                type: 'array', maxItems: relationLimits.citationsPerRelation,
                items: {
                  type: 'object',
                  properties: { evidenceId: text, quote: text },
                  required: ['evidenceId', 'quote'], additionalProperties: false,
                },
              },
            },
            required: ['source', 'target', 'type', 'reason', 'citations'],
            additionalProperties: false,
          },
        },
      },
      ['requestId', 'proposals'], workflow.relationPropose.bind(workflow))
    register(ctx, 'recall_resource_list', 'List active project and task resources for the bound task without reading their bodies. Pass tutorialOnly:true to list only active tutorial resources when the user asks for tutorials.',
      { limit: { type: 'integer', minimum: 1, maximum: 50 }, offset: { type: 'integer', minimum: 0 }, tutorialOnly: { type: 'boolean' } },
      [], workflow.resourceList.bind(workflow))
    register(ctx, 'recall_resource_save', 'Save a task resource, optionally as the next immutable version with an idempotent request ID. A tutorial body is UTF-8 Markdown whose first line is exactly the tutorial marker and that contains the eight required ## sections; a version must keep the same marker state as its parent.',
      { label: text, body: text, parent: revision, sourceEvidenceId: text, requestId: text },
      ['label', 'body', 'requestId'], workflow.resourceSave.bind(workflow))
    register(ctx, 'recall_propose_rule', 'Submit a project rule proposal for human approval.',
      { expectedRevisionId: revision, body: text }, ['expectedRevisionId', 'body'], workflow.proposeRule.bind(workflow))
    ctx.effect(() => () => store.close())
  } catch (error) {
    store.close()
    throw error
  }
}
