import {
  eventTypesForSourceType, evidenceIds, identifier, pageEvidence, requiredText,
  resourceOverview, resourceSummary, validateDraft, type Binding, type Evidence,
} from '../../src/core/model.js'
import { isTutorial } from '../../src/core/tutorial.js'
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
    const binding = this.current()
    // Read the state once so the slice and the reported revision cannot disagree.
    const state = this.store.current(binding)
    const report = this.report(binding, state)
    return includeHotSlice ? { ...report, hotSlice: this.hotSlice(binding, state) } : report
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
    }
  }

  /**
   * Bounded references only. Tutorial bodies are never expanded here; a draft or
   * handoff reference locates a tutorial, and recall_read is required to read it.
   */
  private hotSlice(binding: Binding, state: ReturnType<MemoryStore['current']>) {
    const refs = [...new Set([...(state.taskDraft?.draft.evidenceIds ?? []), ...(state.lastHandoff?.evidenceIds ?? [])])]
    const items: { evidenceId: string; type: string; text: string }[] = []
    let remaining = 2000
    for (const id of refs) {
      if (items.length >= 3 || remaining <= 0) break
      const evidence = this.store.evidence(binding, id)
      if (!evidence || evidence.derived || evidence.searchable === '') continue
      if (evidence.completeness === 'preview-only') continue
      if (evidence.type === 'resource') {
        if (evidence.state !== 'active') continue
        if (isTutorial(evidence.event)) continue
      }
      const excerpt = Array.from(evidence.searchable.slice(0, remaining)).join('')
      if (excerpt === '') continue
      items.push({ evidenceId: id, type: evidence.type, text: excerpt })
      remaining -= excerpt.length
    }
    return {
      items,
      status: items.length === 0 ? 'empty' : items.length < refs.length ? 'partial' : 'ready',
      note: 'A tutorial reference is never expanded here. Read a referenced tutorial with recall_read and isTutorial:true when the user asks.',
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
    const state = this.store.current(binding)
    if (!state.taskDraft || state.taskDraft.revisionId !== expected) {
      throw new Error('Save the current revision before starting a handoff')
    }
    const refs = [...new Set([...(state.taskDraft.draft.evidenceIds ?? []), ...extra])]
    if (refs.length > 16) throw new Error('A handoff accepts at most 16 evidence IDs')
    for (const id of refs) this.reference(binding, id)
    return this.store.commitHandoff(binding, expected, 0, [], refs, key)
  }

  search(input: Record<string, unknown>) {
    const binding = this.current()
    const query = requiredText(input.query, 'query', 240).trim()
    if (query === '') throw new Error('query must be non-empty text')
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
    description: 'Read the bound task state: current draft, last handoff, staleness and project rules. Call recall_bind first.',
    inputSchema: {
      type: 'object',
      properties: { includeHotSlice: { type: 'boolean' } },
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
    description: 'Use the latest saved revision after completing the SessionRecall handoff checklist. This indexes the saved revision and its evidence references for the next session. An exact retry returns the original receipt.',
    inputSchema: {
      type: 'object',
      properties: { expectedRevisionId: text, evidenceIds: ids, requestId: text },
      required: ['expectedRevisionId', 'requestId'],
      additionalProperties: false,
    },
  },
  {
    name: 'recall_search',
    description: `Find keyword matches in evidence archived for the bound task. ${tutorialNote} Only bounded excerpts are returned.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: text,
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
] as const
