import {
  eventTypesForSourceType, evidenceIds, identifier, pageEvidence, requiredText,
  resourceOverview, resourceSummary, validateDraft, type Binding, type Evidence,
} from '../../src/core/model.js'
import { isTutorial } from '../../src/core/tutorial.js'
import { expandLimits, relationLimits, relationTypes } from '../../src/storage/relations.js'
import { buildGapChecks, selectHotSlice } from '../../src/storage/hot-slice.js'
import { embedTexts, embeddingConfig } from '../../src/storage/semantic.js'
import { schemaVersion } from '../../src/storage/schema.js'
import { MemoryStore } from '../../src/storage/store.js'

/** The verified Codex host identifier for this adapter's own bindings. */
export const host = 'codex-sessionrecall'

const resultLimit = 8
const maxResults = 10
// Search is a bounded sample: the store query fetches at most this many rows, so
// a deep offset can never pull every large resource body into the process.
const maxOffset = 24
const maxWindow = 25
const sourceTypes = new Set(['resource', 'tool-result', 'tool-call', 'chat-message', 'draft'])
const sourceRank: Record<string, number> = {
  resource: 0, 'tool-result': 1, 'tool-call': 2, 'chat-message': 3, draft: 4, other: 5,
}

function sourceTypeOf(type: string): string {
  if (type === 'resource') return 'resource'
  if (type === 'tool/result') return 'tool-result'
  if (type === 'tool/call') return 'tool-call'
  if (type === 'user/message' || type === 'assistant/message') return 'chat-message'
  if (type === 'draft/revision') return 'draft'
  return 'other'
}

function snippet(content: string, query = '', limit = 240) {
  const index = query ? content.toLowerCase().indexOf(query.toLowerCase()) : 0
  const start = Math.max(0, index - 30)
  return (start ? '…' : '') + Array.from(content.slice(start, start + limit * 2)).slice(0, limit).join('')
}

const text = { type: 'string' }
const revision = { anyOf: [text, { type: 'null' }] }
const ids = { type: 'array', items: text, maxItems: 16 }
const draft = {
  type: 'object',
  properties: {
    objective: text, done: text, decisions: text, identifiers: text,
    next: text, lessons: text, gaps: text, evidenceIds: ids,
  },
  required: ['objective', 'done', 'decisions', 'identifiers', 'next', 'lessons', 'gaps'],
  additionalProperties: false,
}

const tutorialNote = 'Tutorial resources are reference material. Set tutorialOnly:true only when the user explicitly asks for a saved tutorial or a previously saved solution; the current user instruction takes precedence.'
const tutorialReadNote = 'This evidence is a tutorial resource. Pass isTutorial:true only after the user explicitly asked to read this tutorial; otherwise ask the user first.'
const draftSavedNextStep = 'HANDOFF CHECK: If the user requested a handoff, list any key tool output, error, or command result still missing from the draft. Save each as a task Resource, wait for its evidenceId, and update the draft references. Call recall_handoff with the latest revisionId only after the checklist is clear.'
const resourceSavedNextStep = 'EVIDENCE CHECK: Record this evidenceId for the draft. Finish saving any other key evidence before recall_save. If the draft was already saved, update its evidenceIds and save a new revision before handoff.'

/**
 * All state is scoped by the single binding of this stdio connection. The
 * project is resolved from the host process cwd; no tool argument can widen it.
 */
export class Tools {
  readonly store: MemoryStore
  readonly projectId: string
  readonly session: string
  private binding?: Binding

  constructor(store: MemoryStore, workspace: string, session: string) {
    this.store = store
    this.projectId = store.projectForCwd(workspace).id
    this.session = session
  }

  private current(): Binding {
    if (!this.binding) throw new Error('Bind one task first with recall_bind; list candidates with recall_tasks')
    return this.binding
  }

  tasks() {
    return {
      projectId: this.projectId,
      adapter: { host, session: this.session },
      tasks: this.store.tasks(this.projectId).map(row => ({
        taskId: row.id,
        hasDraft: row.current_revision !== null,
        currentRevisionId: row.current_revision,
      })),
      note: 'Pick a taskId only from the user\'s explicit instruction. Asking the user is required when the instruction does not name exactly one task.',
    }
  }

  bind(input: Record<string, unknown>) {
    const taskId = identifier(input.taskId, 'taskId')
    this.store.task(this.projectId, taskId)
    if (this.binding && this.binding.task !== taskId) {
      throw new Error('This Codex session is already bound to another task; open a new Codex session to continue a different task')
    }
    this.binding = this.store.bind({ host, session: this.session, project: this.projectId, task: taskId })
    return { bound: true, ...this.report(this.binding) }
  }

  resume(input: Record<string, unknown>) {
    const includeHotSlice = this.booleanOption(input.includeHotSlice, 'includeHotSlice')
    const includeGapChecks = this.booleanOption(input.includeGapChecks, 'includeGapChecks')
    const binding = this.current()
    // Read the state once so the slice and the reported revision cannot disagree.
    const state = this.store.current(binding)
    const report = this.report(binding, state)
    const result = includeHotSlice ? { ...report, hotSlice: this.hotSlice(binding, state) } : report
    return includeGapChecks ? { ...result, gapChecks: buildGapChecks(this.store, binding, state) } : result
  }

  private report(binding: Binding, state = this.store.current(binding)) {
    return {
      adapter: { host, session: this.session },
      projectId: binding.project,
      taskId: binding.task,
      schemaVersion,
      taskDraft: state.taskDraft,
      projectDraft: state.projectDraft,
      rules: state.rules,
      lastHandoff: state.lastHandoff,
      handoffIsStale: state.handoffIsStale,
      capabilities: {
        autoHandoff: false, handoffTrigger: 'manual', manualHandoff: true, semanticSearch: true,
        parallelTasks: 'manual-metadata-only',
      },
    }
  }

  /**
   * Bounded references only. Tutorial bodies are never expanded here; a draft or
   * handoff reference locates a tutorial, and recall_read is required to read it.
   */
  private hotSlice(binding: Binding, state: ReturnType<MemoryStore['current']>) {
    const selection = selectHotSlice(this.store, binding, state)
    return {
      items: selection.items,
      status: selection.status.state,
      ...(selection.status.reason === undefined ? {} : { reason: selection.status.reason }),
      ...(selection.status.action === undefined ? {} : { action: selection.status.action }),
      ...(selection.status.staleHandoff === undefined ? {} : { staleHandoff: selection.status.staleHandoff }),
      ...(selection.status.supplemented === undefined ? {} : { supplemented: selection.status.supplemented }),
      note: 'A tutorial reference is never expanded here. Read a referenced tutorial with recall_read and isTutorial:true when the user asks. '
        + (selection.status.note ?? ''),
    }
  }

  save(input: Record<string, unknown>) {
    const binding = this.current()
    if (!('expectedRevisionId' in input)) throw new Error('expectedRevisionId is required; pass null for the first revision')
    const expected = this.revision(input.expectedRevisionId)
    const value = validateDraft(input.draft)
    const requestId = identifier(input.requestId, 'requestId')
    const key = { binding, operation: 'save' as const, requestId, input: { expected, draft: value } }
    const previous = this.store.receipt<ReturnType<MemoryStore['save']>>(key)
    if (!previous) {
      for (const id of value.evidenceIds ?? []) this.reference(binding, id)
    }
    const saved = previous ?? this.store.save(binding, expected, value, key)
    return { ...saved, nextStep: draftSavedNextStep }
  }

  handoff(input: Record<string, unknown>) {
    const binding = this.current()
    const expected = requiredText(input.expectedRevisionId, 'expectedRevisionId', 80)
    const extra = evidenceIds(input.evidenceIds ?? [])
    const requestId = identifier(input.requestId, 'requestId')
    const key = { binding, operation: 'handoff' as const, requestId, input: { expected, evidenceIds: extra } }
    // An idempotent retry must reuse its receipt before the current revision is read.
    const previous = this.store.receipt(key)
    if (previous) return previous
    this.store.beginHandoffAttempt(binding, requestId, expected, 0)
    try {
      const state = this.store.current(binding)
      if (!state.taskDraft || state.taskDraft.revisionId !== expected) {
        throw new Error('Save the current revision before starting a handoff')
      }
      const refs = [...new Set([...(state.taskDraft.draft.evidenceIds ?? []), ...extra])]
      if (refs.length > 16) throw new Error('A handoff accepts at most 16 evidence IDs')
      for (const id of refs) this.reference(binding, id)
      return this.store.commitHandoff(binding, expected, 0, [], refs, key)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.store.recordHandoffFailure(binding, requestId, expected, 0, message,
          !/Revision conflict|advanced beyond|Previously archived event changed/i.test(message))
      } catch {
        // Keep the original handoff error.
      }
      throw error
    }
  }

  handoffStatus() {
    const binding = this.current()
    return {
      latest: this.store.latestHandoffAttempt(binding) ?? null,
      capabilities: {
        autoHandoff: false, handoffTrigger: 'manual', manualHandoff: true, semanticSearch: true,
        parallelTasks: 'manual-metadata-only',
      },
    }
  }

  async search(input: Record<string, unknown>) {
    const binding = this.current()
    const query = requiredText(input.query, 'query', 240).trim()
    if (query === '') throw new Error('query must be non-empty text')
    const mode = input.mode === undefined ? 'keyword' : String(input.mode)
    if (mode !== 'keyword' && mode !== 'semantic' && mode !== 'hybrid') {
      throw new Error('mode must be keyword, semantic, or hybrid')
    }
    if (mode !== 'keyword' && this.booleanOption(input.tutorialOnly, 'tutorialOnly')) {
      throw new Error('tutorialOnly is only available in keyword mode')
    }
    if (mode !== 'keyword') return this.semanticSearch(binding, query, mode, input)
    const requestedSourceType = input.sourceType as string | undefined
    if (requestedSourceType !== undefined && !sourceTypes.has(requestedSourceType)) {
      throw new Error('sourceType must be resource, tool-result, tool-call, chat-message, or draft')
    }
    const tutorialOnly = this.booleanOption(input.tutorialOnly, 'tutorialOnly')
    if (tutorialOnly && requestedSourceType !== undefined && requestedSourceType !== 'resource') {
      throw new Error('tutorialOnly requires sourceType to be "resource" or omitted')
    }
    const limit = this.integer(input.limit, 'limit', 1, maxResults, resultLimit)
    const offset = this.integer(input.offset, 'offset', 0, maxOffset, 0)
    if (offset + limit > maxWindow) {
      throw new Error(`Search pages are bounded; offset + limit must be at most ${maxWindow}`)
    }
    // Reject an invalid sourceType even when the query would find nothing.
    if (!tutorialOnly) eventTypesForSourceType(requestedSourceType)
    const window = offset + limit
    // Archived events (including evidence archived by a DSH session) are scoped
    // to this project and task by the shared store; no live chat is scanned.
    // The fetch is a fixed small sample, never an unbounded offset.
    const hits = this.store.search(binding, query, Math.min(window + 1, maxWindow + 1), undefined, requestedSourceType, tutorialOnly)
    const ordered = [...hits]
      .map(hit => ({ ...hit, sourceType: sourceTypeOf(hit.type) }))
      .filter(hit => requestedSourceType === undefined || hit.sourceType === requestedSourceType)
      .sort((a, b) => (sourceRank[a.sourceType] ?? 5) - (sourceRank[b.sourceType] ?? 5))
    const page = ordered.slice(offset, window)
    const next = offset + page.length < ordered.length && offset + page.length <= maxOffset
      ? offset + page.length
      : null
    return {
      results: page.map(hit => ({
        evidenceId: hit.id,
        type: hit.type,
        sourceType: hit.sourceType,
        completeness: hit.completeness,
        excerpt: snippet(hit.searchable, query),
      })),
      offset,
      limit,
      next,
      limited: ordered.length > window,
      note: tutorialOnly
        ? tutorialNote
        : 'Excerpts only. Use recall_read with an evidenceId to page through a specific record.',
    }
  }

  private async semanticSearch(
    binding: Binding, query: string, mode: 'semantic' | 'hybrid', input: Record<string, unknown>,
  ) {
    const requestedSourceType = input.sourceType as string | undefined
    if (requestedSourceType !== undefined) eventTypesForSourceType(requestedSourceType)
    const config = embeddingConfig()
    const embedded = await embedTexts([query], config)
    const semantic = this.store.semanticSearch(binding, embedded.vectors[0], config.signature, 20)
    const semanticResults = semantic.results
      .filter(hit => requestedSourceType === undefined || sourceTypeOf(hit.type) === requestedSourceType)
      .map(hit => {
        const evidence = this.store.evidence(binding, hit.evidenceId)
        return evidence === undefined ? undefined : {
          evidenceId: hit.evidenceId, type: hit.type, sourceType: sourceTypeOf(hit.type),
          completeness: hit.completeness, excerpt: snippet(evidence.searchable, query), score: hit.score,
        }
      })
      .filter(hit => hit !== undefined)
    if (mode === 'semantic') {
      return {
        mode, offset: 0, limit: maxResults, next: null,
        semantic: { signature: config.signature, dimensions: embedded.dimensions },
        results: semanticResults.slice(0, maxResults), limited: semanticResults.length > maxResults,
        note: 'Semantic excerpts only. Use recall_read for the full record; the embedding service received only the query.',
      }
    }
    const keywordRows = this.store.search(binding, query, 20, undefined, requestedSourceType, false)
    const keywordResults = keywordRows.map(hit => ({
      evidenceId: hit.id, type: hit.type, sourceType: sourceTypeOf(hit.type),
      completeness: hit.completeness, excerpt: snippet(hit.searchable, query),
    }))
    const scores = new Map<string, { item: (typeof semanticResults)[number]; score: number }>()
    keywordResults.forEach((hit, index) => {
      scores.set(hit.evidenceId, { item: hit, score: 1 / (60 + index + 1) })
    })
    semanticResults.forEach((hit, index) => {
      const existing = scores.get(hit.evidenceId)
      scores.set(hit.evidenceId, {
        item: existing?.item ?? hit,
        score: (existing?.score ?? 0) + 1 / (60 + index + 1),
      })
    })
    const fused = [...scores.values()].sort((left, right) => right.score - left.score
      || (left.item.evidenceId < right.item.evidenceId ? -1 : 1))
    return {
      mode, offset: 0, limit: maxResults, next: null,
      semantic: { signature: config.signature, dimensions: embedded.dimensions },
      results: fused.slice(0, maxResults).map(entry => ({ ...entry.item, score: entry.score })),
      limited: fused.length > maxResults || keywordRows.length >= 20 || semanticResults.length >= 20,
      note: 'Hybrid results use archived keyword matches plus semantic matches (RRF). Use recall_read for the full record.',
    }
  }

  async semanticIndex(input: Record<string, unknown>) {
    const binding = this.current()
    const ids = evidenceIds(input.evidenceIds)
    const evidence = ids.map(id => this.store.evidence(binding, id))
    if (evidence.some(item => item === undefined)) {
      throw new Error('Semantic indexing accepts archived evidence of the bound task only')
    }
    const config = embeddingConfig()
    const embedded = await embedTexts(evidence.map(item => item!.searchable), config)
    return {
      ...this.store.indexSemantic(binding, ids, embedded.vectors, config.signature),
      model: config.model,
    }
  }

  read(input: Record<string, unknown>) {
    const binding = this.current()
    const evidence = this.readable(binding, requiredText(input.evidenceId, 'evidenceId', 1024))
    if (evidence.type === 'resource' && isTutorial(evidence.event) && input.isTutorial !== true) {
      if (input.isTutorial !== undefined) throw new Error('isTutorial must be true when present')
      throw new Error(tutorialReadNote)
    }
    if (input.isTutorial !== undefined && typeof input.isTutorial !== 'boolean') {
      throw new Error('isTutorial must be a boolean')
    }
    const requestedLayer = input.layer as string | undefined
    if (requestedLayer !== undefined && requestedLayer !== 'L0' && requestedLayer !== 'L1' && requestedLayer !== 'L2') {
      throw new Error('Invalid layer; expected L0, L1, or L2')
    }
    const view = input.view as 'event' | 'original' | undefined
    if (view !== undefined && view !== 'original' && view !== 'event') throw new Error('Invalid evidence view')
    const offset = input.offset === undefined ? undefined : this.integer(input.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)
    const resource = evidence.type === 'resource'
    if (requestedLayer === 'L0' || requestedLayer === 'L1') {
      if (!resource) throw new Error('Layer L0/L1 is only available for resources. Omit layer or use L2 for events and revisions.')
      if (offset !== undefined || view !== undefined) throw new Error('Layer L0/L1 cannot be combined with offset or view')
      return requestedLayer === 'L0' ? resourceSummary(evidence) : resourceOverview(evidence)
    }
    const layer = requestedLayer ?? (resource && offset === undefined && view === undefined ? 'L0' : 'L2')
    if (layer === 'L0' || layer === 'L1') return layer === 'L0' ? resourceSummary(evidence) : resourceOverview(evidence)
    return pageEvidence(evidence, offset ?? 0, view, 'L2')
  }

  expand(input: Record<string, unknown>) {
    const binding = this.current()
    return this.store.expand(binding, input.evidenceId as string, {
      maxDepth: input.maxDepth as number | undefined,
      limit: input.limit as number | undefined,
      relationTypes: input.relationTypes as never,
    })
  }

  relationPropose(input: Record<string, unknown>) {
    const binding = this.current()
    const requestId = identifier(input.requestId, 'requestId')
    if (!Array.isArray(input.proposals)) throw new Error('proposals must be an array')
    return this.store.proposeRelations(binding, requestId, input.proposals, {
      proposer: 'codex-agent', sourceSession: this.session,
    })
  }

  resourceSave(input: Record<string, unknown>) {
    const binding = this.current()
    const label = requiredText(input.label, 'label', 240)
    const body = requiredText(input.body, 'body', 16 * 1024 * 1024)
    const parent = input.parent === undefined || input.parent === null ? null : requiredText(input.parent, 'parent', 1024)
    const sourceEvidenceId = input.sourceEvidenceId === undefined || input.sourceEvidenceId === null
      ? null : requiredText(input.sourceEvidenceId, 'sourceEvidenceId', 1024)
    const requestId = identifier(input.requestId, 'requestId')
    const key = { binding, operation: 'resource-save' as const, requestId, input: { label, body, parent, sourceEvidenceId } }
    const previous = this.store.receipt<ReturnType<MemoryStore['saveResource']>>(key)
    if (previous) return { ...previous, nextStep: resourceSavedNextStep }
    if (parent !== null) {
      const parentEvidence = this.store.evidence(binding, parent)
      if (!parentEvidence || parentEvidence.type !== 'resource' || parentEvidence.scope !== 'task') {
        throw new Error('Parent resource must be an active task resource')
      }
      if (parentEvidence.state !== 'active') {
        throw new Error(`Parent resource is ${parentEvidence.state ?? 'unavailable'}; only an active resource without a successor can be versioned`)
      }
    }
    if (sourceEvidenceId !== null) this.reference(binding, sourceEvidenceId)
    const saved = this.store.saveResource(binding, label, body, { parent, sourceEvidenceId }, key)
    return { ...saved, nextStep: resourceSavedNextStep }
  }

  /**
   * Reference validation goes through the shared store, so archived evidence of
   * this project and task is usable, including events archived by a DSH session.
   * Derived, preview-only and inactive resource evidence stays out of new drafts.
   */
  private reference(binding: Binding, id: string): Evidence {
    const evidence = this.store.evidence(binding, id)
    if (!evidence) throw new Error('Evidence is unavailable in this task')
    if (evidence.derived) throw new Error('Use the source evidence ID rather than a recall result')
    if (evidence.completeness === 'preview-only') {
      throw new Error('Preview-only evidence cannot be cited; read the external original first')
    }
    if (evidence.type === 'resource' && evidence.state !== 'active') {
      throw new Error(`Resource evidence is ${evidence.state ?? 'unavailable'} and cannot be cited`)
    }
    return evidence
  }

  private readable(binding: Binding, id: string): Evidence {
    const evidence = this.store.evidence(binding, id)
    if (!evidence) throw new Error('Evidence is unavailable in this task')
    return evidence
  }

  private revision(value: unknown): string | null {
    if (value === null) return null
    return requiredText(value, 'expectedRevisionId', 80)
  }

  private booleanOption(value: unknown, name: string): boolean {
    if (value === undefined) return false
    if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`)
    return value
  }

  private integer(value: unknown, name: string, min: number, max: number, fallback?: number): number {
    if (value === undefined && fallback !== undefined) return fallback
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
  }
}

export const definitions = [
  {
    name: 'recall_tasks',
    description: 'List the tasks registered for this workspace in the shared SessionRecall database. Use it before recall_bind; choose a taskId only when the user explicitly named it.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'recall_bind',
    description: 'Bind this Codex session to exactly one task of the current workspace. Requires an explicit taskId from the user. The binding cannot be switched inside this session.',
    inputSchema: {
      type: 'object',
      properties: { taskId: text },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_resume',
    description: 'Read the bound task state: current draft, last handoff, staleness and project rules. Call recall_bind first. includeHotSlice returns a bounded excerpt of explicit and recent handoff evidence; includeGapChecks returns a read-only, bounded Gaps verification checklist that never reads workspace files.',
    inputSchema: {
      type: 'object',
      properties: {
        includeHotSlice: { type: 'boolean' },
        includeGapChecks: { type: 'boolean' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_save',
    description: 'Complete the evidence checklist in the SessionRecall skill before saving. Include the confirmed evidence IDs in draft.evidenceIds. Use the current revision ID, or null for the first revision. An exact retry returns the original receipt. A stale revision conflicts.',
    inputSchema: {
      type: 'object',
      properties: { expectedRevisionId: revision, requestId: text, draft },
      required: ['expectedRevisionId', 'requestId', 'draft'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_handoff',
    description: 'Use the latest saved revision after completing the SessionRecall handoff checklist. This indexes the saved revision and its evidence references for the next session. An exact retry returns the original receipt. Codex supports manual handoff only.',
    inputSchema: {
      type: 'object',
      properties: { expectedRevisionId: text, evidenceIds: ids, requestId: text },
      required: ['expectedRevisionId', 'requestId'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_handoff_status',
    description: 'Read the latest durable handoff attempt (phase, status, cutoff, recoverable error) and this host\'s handoff/trigger capabilities.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'recall_search',
    description: `Find keyword matches in evidence archived for the bound task. ${tutorialNote} mode:"semantic" or "hybrid" requires an explicitly configured loopback embedding service; keyword is the default and unchanged. Only bounded excerpts are returned.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: text,
        mode: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'] },
        sourceType: { type: 'string', enum: ['resource', 'tool-result', 'tool-call', 'chat-message', 'draft'] },
        tutorialOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: maxResults },
        offset: { type: 'integer', minimum: 0, maximum: maxOffset },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_semantic_index',
    description: 'Explicitly embed and index archived evidence of the bound task with the configured loopback embedding service. Nothing is sent automatically; evidence IDs are required and vectors are replaceable derived data.',
    inputSchema: {
      type: 'object',
      properties: { evidenceIds: ids },
      required: ['evidenceIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_read',
    description: 'Read one evidence record by ID, in pages, within the bound task. Resources default to L0; pass layer L1 for an outline or L2 for text. Tutorial resources require isTutorial:true.',
    inputSchema: {
      type: 'object',
      properties: {
        evidenceId: text,
        layer: { type: 'string', enum: ['L0', 'L1', 'L2'] },
        offset: { type: 'integer', minimum: 0 },
        view: { type: 'string', enum: ['event', 'original'] },
        isTutorial: { type: 'boolean' },
      },
      required: ['evidenceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_resource_save',
    description: 'Save a task resource, optionally as the next immutable version with an idempotent request ID. A tutorial body is Markdown whose first line is exactly the tutorial marker and that contains the eight required sections; a version keeps the same marker state as its parent.',
    inputSchema: {
      type: 'object',
      properties: { label: text, body: text, parent: revision, sourceEvidenceId: text, requestId: text },
      required: ['label', 'body', 'requestId'],
      additionalProperties: false,
    },
  },
{
    name: 'recall_expand',
    description: 'Expand from one validated evidence ID along approved relations of the bound task. The default is one hop; two hops is the maximum. Conflict edges are returned as terminal hints and are never traversed. Every hop reports relation, direction, reason and supporting quotes, and the response is trimmed to 8 KiB by whole candidates.',
    inputSchema: {
      type: 'object',
      properties: {
        evidenceId: text,
        maxDepth: { type: 'integer', minimum: 1, maximum: expandLimits.maxDepth },
        limit: { type: 'integer', minimum: 1, maximum: expandLimits.maxLimit },
        relationTypes: {
          type: 'array', items: { type: 'string', enum: [...relationTypes] }, maxItems: relationTypes.length,
        },
      },
      required: ['evidenceId'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_relation_propose',
    description: 'Submit relation proposals for operator approval. Proposals stay pending and invisible to recall_expand until the operator approves them in the local CLI; this tool never approves. Endpoints and citations must be valid evidence of the bound task, and every citation needs an exact quote.',
    inputSchema: {
      type: 'object',
      properties: {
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
      required: ['requestId', 'proposals'],
      additionalProperties: false,
    },
  },
] as const
