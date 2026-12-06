import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  canonical, eventId, eventTypesForSourceType, evidenceIds, identifier, pageEvidence, parseEventId, readableTypes, requiredText,
  resourceOverview, resourceSummary, sha256, validateDraft, type Binding, type Evidence, type EventRecord,
} from '../core/model.js'
import { MemoryStore } from '../storage/store.js'
import { buildGapChecks, selectHotSlice } from '../storage/hot-slice.js'
import { embedTexts, embeddingConfig } from '../storage/semantic.js'
import { eventEvidence, isRecallCall } from './evidence.js'
import {
  cancelLabel, confirmationQuestionId, confirmationRequired, maxConfirmationOptions, newWorkLabel,
  openTurnConfirmation,
} from './task-confirmation.js'

interface SessionHeader { id: string; cwd?: string; parentSession?: string; origin?: string; isSeeded?: boolean }
interface Session { id: string; header: SessionHeader }
interface EventObservation {
  source: 'live' | 'prepared'
  header: SessionHeader
  inheritedEventCount: number
  events: readonly EventRecord[]
  cursor: number
  [Symbol.dispose](): void
}
interface SessionQuery {
  observeSession(id: string, options: { projectionMode: 'none'; signal?: AbortSignal }): Promise<EventObservation>
  filterEvents(id: string, filters: readonly Record<string, unknown>[]): Promise<{ seq: number; type: string; text: string }[]>
  readEvent(input: { sessionId: string; seq: number; before: 0; after: 0 }): Promise<{
    target: EventRecord; session: SessionHeader; inheritedEventCount: number
  } | undefined>
}
export interface Services {
  sessions: { get(id: string): Session | undefined; flush(session: Session): Promise<boolean> }
  sessionQuery: SessionQuery
  sessionPersistence: { open: unknown }
  get?(name: string): unknown
}
interface UserQuestions {
  ask(request: {
    questions: readonly Record<string, unknown>[]
    agent?: unknown
    signal?: AbortSignal
  }): Promise<{ answers: readonly { id: string; selected: readonly string[]; custom?: string }[] }>
}
export interface Execution {
  agent?: { readonly id?: string; session: Session }
  signal?: AbortSignal
  /** Runtime call identity recorded on the `tool/call` event before the body runs. */
  callId?: string
}
type Input = Record<string, unknown>

const resultLimit = 10

function getRevision(value: unknown): string | null {
  return value === null ? null : requiredText(value, 'expectedRevisionId', 80)
}

function snippet(content: string, query = '', limit = 240) {
  const index = query ? content.toLowerCase().indexOf(query.toLowerCase()) : 0
  const start = Math.max(0, index - 30)
  return (start ? '…' : '') + Array.from(content.slice(start, start + limit * 2)).slice(0, limit).join('')
}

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

export class Workflow {
  readonly hostId: string
  readonly ctx: Services
  readonly store: MemoryStore
  readonly spillRoot?: string
  private readonly pending = new Set<string>()

  constructor(
    ctx: Services,
    store: MemoryStore,
    spillRoot = process.env.SESSIONRECALL_SPILL_ROOT,
    hostStoreId = process.env.SESSIONRECALL_HOST_STORE_ID,
  ) {
    this.ctx = ctx
    this.store = store
    this.spillRoot = spillRoot
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    this.hostId = hostStoreId === undefined ? sha256(home).slice(0, 24) : identifier(hostStoreId, 'host store ID')
    if (typeof ctx.sessions.get !== 'function' || typeof ctx.sessions.flush !== 'function'
        || typeof ctx.sessionQuery.observeSession !== 'function' || typeof ctx.sessionPersistence.open !== 'function') {
      throw new Error('SessionRecall requires the Session observation and persistence services in DSH 0.2.2-rc.5')
    }
  }

  private caller(exec: Execution): { session: Session; project: string } {
    exec.signal?.throwIfAborted()
    const session = exec.agent?.session
    if (!session?.header.cwd || this.ctx.sessions.get(session.id) !== session) {
      throw new Error('A live DSH Session with a registered workspace is required')
    }
    return { session, project: this.store.projectForCwd(session.header.cwd).id }
  }

  private bound(exec: Execution, task?: unknown) {
    const caller = this.caller(exec)
    const binding = this.store.getBinding(this.hostId, caller.session.id)
    if (!binding || caller.project !== binding.project) throw new Error('Select a task with recall_resume first')
    if (task !== undefined && identifier(task, 'task ID') !== binding.task) {
      throw new Error('This Session is bound to a different task')
    }
    return { ...caller, binding }
  }

  async resume(input: Input, exec: Execution) {
    const { session, project } = this.caller(exec)
    if (input.confirmSelection !== undefined && typeof input.confirmSelection !== 'boolean') {
      throw new Error('confirmSelection must be a boolean')
    }
    if (input.confirmSelection !== undefined && input.taskId !== undefined) {
      throw new Error('confirmSelection cannot be combined with taskId')
    }
    const bound = this.store.getBinding(this.hostId, session.id)
    if (bound && (bound.project !== project || (input.taskId !== undefined && input.taskId !== bound.task))) {
      throw new Error('This Session is bound to a different task')
    }
    let binding = bound
    if (binding === undefined) {
      if (session.header.origin === 'subagent') {
        return confirmationRequired(project, this.store.tasks(project), 'subagent-session')
      }
      if (input.confirmSelection === true) {
        const selection = await this.selectTask(session, project, exec)
        if (typeof selection !== 'string') return selection
        exec.signal?.throwIfAborted()
        binding = this.store.bind({ host: this.hostId, session: session.id, project, task: selection })
      } else if (input.taskId === undefined) {
        return { projectId: project, candidates: this.store.tasks(project) }
      } else {
        const task = identifier(input.taskId, 'task ID')
        if (!await this.currentTurnConfirmation(session, task, exec)) {
          return confirmationRequired(project, this.store.tasks(project), 'confirmation-required')
        }
        exec.signal?.throwIfAborted()
        binding = this.store.bind({ host: this.hostId, session: session.id, project, task })
      }
    }
    return this.report(binding, input)
  }

  /**
   * Offer the native single-select question and map exactly one chosen option to
   * a task ID. Returns the ID to bind, or a structured refusal that stays unbound.
   */
  private async selectTask(session: Session, project: string, exec: Execution) {
    const candidates = this.store.tasks(project)
    const refuse = (reason: string) => confirmationRequired(project, candidates, reason)
    if (session.header.origin === 'subagent') return refuse('subagent-session')
    if (candidates.length === 0) return refuse('no-candidates')
    if (candidates.length > maxConfirmationOptions) return refuse('too-many-candidates')
    const service = this.userQuestions()
    if (!service) return refuse('user-questions-unavailable')
    if (this.pending.has(session.id)) return refuse('selection-in-progress')
    exec.signal?.throwIfAborted()
    this.pending.add(session.id)
    let answer: Awaited<ReturnType<UserQuestions['ask']>>
    try {
      answer = await service.ask({
        questions: [{
          id: confirmationQuestionId,
          question: 'SessionRecall: which task should this Session continue? The choice binds this Session; a draft is read only after you choose.',
          header: 'SessionRecall',
          options: [
            ...candidates.map(candidate => ({
              label: candidate.id,
              description: candidate.current_revision === null ? 'No saved draft yet' : 'Has a saved draft',
            })),
            { label: newWorkLabel, description: 'Do not bind a task; continue with this new work.' },
            { label: cancelLabel, description: 'Do not bind a task; no draft is read.' },
          ],
          multiSelect: false,
        }],
        ...(exec.agent === undefined ? {} : { agent: exec.agent }),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
    } catch {
      exec.signal?.throwIfAborted()
      return refuse('user-questions-unavailable')
    } finally {
      this.pending.delete(session.id)
    }
    exec.signal?.throwIfAborted()
    const answers = Array.isArray(answer?.answers) ? answer.answers : []
    const match = answers.length === 1 ? answers[0] : undefined
    if (!match || match.id !== confirmationQuestionId || match.custom !== undefined
      || !Array.isArray(match.selected) || match.selected.length !== 1) return refuse('selection-invalid')
    const label = match.selected[0]
    if (label === newWorkLabel || label === cancelLabel) return refuse('selection-declined')
    const chosen = candidates.find(candidate => candidate.id === label)
    if (!chosen) return refuse('selection-invalid')
    // An operator may move the project root while the question is open.
    if (!this.projectUnchanged(session, project)) return refuse('project-changed')
    const current = this.store.getBinding(this.hostId, session.id)
    if (current && (current.project !== project || current.task !== chosen.id)) {
      throw new Error('This Session is bound to a different task')
    }
    return chosen.id
  }

  /** Re-resolve the Session workspace after an awaited dialogue. */
  private projectUnchanged(session: Session, project: string): boolean {
    try {
      return session.header.cwd !== undefined && this.store.projectForCwd(session.header.cwd).id === project
    } catch {
      return false
    }
  }

  /** Native optional capability; an absent or failing service never blocks the typed path. */
  private userQuestions(): UserQuestions | undefined {
    try {
      const service = typeof this.ctx.get === 'function' ? this.ctx.get('userQuestions') : undefined
      if (!service || typeof service !== 'object' || typeof (service as UserQuestions).ask !== 'function') return undefined
      return service as UserQuestions
    } catch {
      return undefined
    }
  }

  /**
   * True only when this exact recorded tool call can see a complete
   * confirmation for the same task as the newest real user message of the open
   * turn. Inherited history and any event after this call are ignored, and a
   * missing call record fails closed.
   */
  private async currentTurnConfirmation(session: Session, task: string, exec: Execution): Promise<boolean> {
    const callId = exec.callId
    if (typeof callId !== 'string' || callId === '') return false
    const observation = await this.ctx.sessionQuery.observeSession(session.id, {
      projectionMode: 'none', signal: exec.signal,
    })
    try {
      if (observation.source !== 'live' || observation.header.id !== session.id) return false
      let boundary = -1
      for (const [seq, event] of observation.events.entries()) {
        if (event.type !== 'tool/call') continue
        const data = event.data as Record<string, unknown> | undefined
        if (data !== undefined && data !== null
          && data['callId'] === callId && data['name'] === 'recall_resume') boundary = seq
      }
      if (boundary < 0) return false
      return openTurnConfirmation(observation.events, observation.inheritedEventCount, boundary) === task
    } finally {
      observation[Symbol.dispose]()
    }
  }

  private report(binding: Binding, input: Input) {
    const state = this.store.current(binding)
    let hotSlice: unknown[] = []
    let hotSliceStatus: Record<string, unknown> | undefined
    if (input.includeHotSlice === true) {
      const selection = selectHotSlice(this.store, binding, state)
      hotSlice = selection.items
      hotSliceStatus = { ...selection.status }
    }
    const gapChecks = input.includeGapChecks === true ? buildGapChecks(this.store, binding, state) : undefined
    return {
      ...state,
      capabilities: this.capabilities(),
      hotSlice,
      ...(hotSliceStatus === undefined ? {} : { hotSliceStatus }),
      ...(gapChecks === undefined ? {} : { gapChecks }),
    }
  }

  async save(input: Input, exec: Execution) {
    const { binding } = this.bound(exec, input.taskId)
    const draft = validateDraft(input.draft)
    const expected = getRevision(input.expectedRevisionId)
    const key = { operation: 'save' as const, requestId: identifier(input.requestId, 'request ID'),
      binding, input: { expected, draft } }
    const previous = this.store.receipt(key)
    if (previous) return previous
    for (const id of draft.evidenceIds ?? []) {
      if ((await this.findEvidence(binding, id)).derived) throw new Error('Use the source evidence ID rather than a recall result')
    }
    exec.signal?.throwIfAborted()
    const saved = this.store.save(binding, expected, draft, key)
    const auto = await this.maybeAutoHandoff(binding, saved.revisionId, exec)
    return auto === undefined ? saved : { ...saved, autoHandoff: auto }
  }

  private handoffTriggerPolicy() {
    const mode = (process.env.SESSIONRECALL_HANDOFF_TRIGGER ?? 'off').trim()
    if (mode !== 'off' && mode !== 'on-save') {
      throw new Error('SESSIONRECALL_HANDOFF_TRIGGER must be off or on-save')
    }
    const raw = process.env.SESSIONRECALL_HANDOFF_BUDGET_EVENTS
    const budget = raw === undefined || raw.trim() === '' ? 100 : Number(raw)
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 10_000) {
      throw new Error('SESSIONRECALL_HANDOFF_BUDGET_EVENTS must be an integer between 1 and 10000')
    }
    return { mode, budget }
  }

  private capabilities() {
    let trigger = 'off'
    try {
      trigger = this.handoffTriggerPolicy().mode
    } catch {
      trigger = 'invalid'
    }
    return {
      autoHandoff: trigger === 'on-save',
      handoffTrigger: trigger,
      manualHandoff: true,
      semanticSearch: true,
      parallelTasks: 'manual-metadata-only',
    }
  }

  /**
   * Optional user-enabled DSH trigger. It runs only after a successful save,
   * only when the saved revision is still current, and only within the event
   * budget; failures are recorded in handoff state and never fail the save.
   */
  private async maybeAutoHandoff(binding: Binding, revisionId: string, exec: Execution) {
    let policy
    try {
      policy = this.handoffTriggerPolicy()
    } catch (error) {
      return { status: 'failed' as const, recoverable: true, error: error instanceof Error ? error.message : String(error) }
    }
    if (policy.mode === 'off') return undefined
    const session = exec.agent?.session
    if (!session) return { status: 'skipped' as const, reason: 'no-session' }
    if (this.store.task(binding.project, binding.task).current_revision !== revisionId) {
      return { status: 'skipped' as const, reason: 'revision-moved' }
    }
    let pending = 0
    try {
      const observation = await this.ctx.sessionQuery.observeSession(session.id, {
        projectionMode: 'none', signal: exec.signal,
      })
      try {
        pending = observation.cursor + 1 - this.store.watermark(binding.host, session.id)
      } finally {
        observation[Symbol.dispose]()
      }
    } catch (error) {
      return { status: 'failed' as const, recoverable: true, error: error instanceof Error ? error.message : String(error) }
    }
    if (pending <= 0) return { status: 'skipped' as const, reason: 'no-events' }
    if (pending > policy.budget) {
      return { status: 'skipped' as const, reason: 'budget', pendingEvents: pending, budgetEvents: policy.budget }
    }
    const requestId = `auto-handoff-${revisionId}`
    try {
      const result = await this.handoff({ requestId, expectedRevisionId: revisionId }, exec)
      return { status: 'completed' as const, handoffId: result.handoffId, pendingEvents: pending }
    } catch (error) {
      return {
        status: 'failed' as const, recoverable: !/Revision conflict|advanced beyond/i.test(String(error)),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  handoffStatus(_input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
    return {
      latest: this.store.latestHandoffAttempt(binding) ?? null,
      capabilities: this.capabilities(),
      note: 'autoHandoff is off by default and only runs for DSH on-save when explicitly enabled; Codex has manual handoff only.',
    }
  }

  async handoff(input: Input, exec: Execution) {
    const { binding, session } = this.bound(exec, input.taskId)
    const expected = requiredText(input.expectedRevisionId, 'expectedRevisionId', 80)
    const extra = evidenceIds(input.evidenceIds ?? [])
    const key = { operation: 'handoff' as const, requestId: identifier(input.requestId, 'request ID'),
      binding, input: { source: session.id, expected, extra } }
    const previous = this.store.receipt(key)
    if (previous) return previous
    this.store.beginHandoffAttempt(binding, key.requestId, expected)
    let cut = this.store.watermark(binding.host, session.id)
    try {
      const current = this.store.current(binding).taskDraft
      if (!current || current.revisionId !== expected) throw new Error('Save the current revision before starting a handoff')
      const refs = [...new Set([...(current.draft.evidenceIds ?? []), ...extra])]
      const observation = await this.ctx.sessionQuery.observeSession(session.id, { projectionMode: 'none', signal: exec.signal })
      try {
        if (observation.source !== 'live' || observation.header.id !== session.id) throw new Error('Expected a live Session observation')
        const end = observation.cursor + 1
        if (!Number.isSafeInteger(end) || end !== observation.events.length
          || !Number.isSafeInteger(observation.inheritedEventCount) || observation.inheritedEventCount < 0
          || observation.inheritedEventCount > end) throw new Error('Invalid observation sequence range')
        cut = end
        if (!await this.ctx.sessions.flush(session)) throw new Error('No durability listener participated; handoff is retryable')
        const oldEnd = this.store.watermark(binding.host, session.id)
        const evidence = []
        const events = observation.events
        for (const [seq, event] of events.entries()) {
          if (event.seq !== seq) throw new Error('Observed event sequence is not contiguous')
          const inherited = seq < observation.inheritedEventCount
          if (inherited) this.assertInherited(binding, observation.header, event)
          if (seq < oldEnd) {
            if (this.store.archiveDigest(binding.host, binding.session, seq) !== sha256(canonical(event))) {
              throw new Error('Previously archived event changed')
            }
            if (!refs.includes(eventId(binding.host, binding.session, seq))) continue
          }
          const derived = isRecallCall(event) || (event.type === 'tool/result'
            && (event.sourceEventSeqs?.some(source => events[source] !== undefined && isRecallCall(events[source])) ?? false))
          evidence.push(await eventEvidence(binding, event, inherited, this.spillRoot, derived))
        }
        exec.signal?.throwIfAborted()
        return this.store.commitHandoff(binding, expected, end, evidence, refs, key)
      } finally {
        observation[Symbol.dispose]()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.store.recordHandoffFailure(binding, key.requestId, expected, cut, message,
          !/Revision conflict|advanced beyond|Previously archived event changed/i.test(message))
      } catch {
        // Failure recording must never hide the original handoff error.
      }
      throw error
    }
  }

  private assertInherited(binding: Binding, header: SessionHeader, event: EventRecord): void {
    const parent = header.parentSession && this.store.getBinding(binding.host, header.parentSession)
    if (!parent || parent.project !== binding.project || parent.task !== binding.task
      || this.store.archiveDigest(parent.host, parent.session, event.seq) !== sha256(canonical(event))) {
      throw new Error('Inherited event is outside the verified archive of this task')
    }
  }

  private async findEvidence(binding: Binding, id: string): Promise<Evidence> {
    const archive = this.store.evidence(binding, id)
    if (archive) return archive
    if (!id.startsWith('event:')) throw new Error('Evidence is unavailable in this task')
    const position = parseEventId(id)
    const source = this.store.getBinding(position.host, position.session)
    if (!source || source.project !== binding.project || source.task !== binding.task || source.host !== this.hostId) {
      throw new Error('Evidence is unavailable in this task')
    }
    const found = await this.ctx.sessionQuery.readEvent({ sessionId: source.session, seq: position.seq, before: 0, after: 0 })
    if (!found || found.session.id !== source.session || !found.session.cwd
        || this.store.projectForCwd(found.session.cwd).id !== source.project
        || found.target.seq !== position.seq || !readableTypes.has(found.target.type)) {
      throw new Error('Evidence is unavailable in this task')
    }
    const inherited = position.seq < found.inheritedEventCount
    if (inherited) this.assertInherited(source, found.session, found.target)
    const event = found.target
    let derived = isRecallCall(event)
    if (event.type === 'tool/result') {
      for (const seq of event.sourceEventSeqs ?? []) {
        const cause = await this.ctx.sessionQuery.readEvent({ sessionId: source.session, seq, before: 0, after: 0 })
        if (cause && isRecallCall(cause.target)) { derived = true; break }
      }
    }
    return eventEvidence(source, event, inherited, this.spillRoot, derived)
  }

  private async lastEarlierSeq(session: Session, signal?: AbortSignal): Promise<number> {
    const observation = await this.ctx.sessionQuery.observeSession(session.id, { projectionMode: 'none', signal })
    try {
      const last = observation.events.findLast(event => event.type === 'step/start' || event.type === 'step/end')
      return last?.type === 'step/start' ? last.seq - 1 : observation.cursor
    } finally {
      observation[Symbol.dispose]()
    }
  }

  async search(input: Input, exec: Execution) {
    const { binding, session } = this.bound(exec)
    const query = requiredText(input.query, 'query', 240).trim()
    const mode = input.mode === undefined ? 'keyword' : String(input.mode)
    if (mode !== 'keyword' && mode !== 'semantic' && mode !== 'hybrid') {
      throw new Error('mode must be keyword, semantic, or hybrid')
    }
    if (mode !== 'keyword') {
      if (this.booleanOption(input.tutorialOnly, 'tutorialOnly')) {
        throw new Error('tutorialOnly is only available in keyword mode')
      }
      if (input.sessionId !== undefined) throw new Error('sessionId is only available in keyword mode')
      return this.semanticSearch(binding, query, mode, input)
    }
    const sessionId = input.sessionId === undefined ? undefined : requiredText(input.sessionId, 'session ID', 256)
    const requestedSourceType = input.sourceType as string | undefined
    if (requestedSourceType !== undefined && !sourceTypes.has(requestedSourceType)) {
      throw new Error('sourceType must be resource, tool-result, tool-call, chat-message, or draft')
    }
    const tutorialOnly = this.booleanOption(input.tutorialOnly, 'tutorialOnly')
    if (tutorialOnly && sessionId !== undefined) {
      throw new Error('tutorialOnly cannot be combined with sessionId')
    }
    if (tutorialOnly && requestedSourceType !== undefined && requestedSourceType !== 'resource') {
      throw new Error('tutorialOnly requires sourceType to be "resource" or omitted')
    }
    const eventTypes = tutorialOnly ? [] : eventTypesForSourceType(requestedSourceType)
    const local = this.store.search(binding, query, resultLimit + 1, sessionId, requestedSourceType, tutorialOnly)
    const sessions = eventTypes.length === 0 ? [] : this.store.sessions(binding.project, binding.task).filter(source =>
      source.host === this.hostId && (sessionId === undefined || source.session === sessionId))
    const native: { id: string; type: string; searchable: string; completeness: string }[] = []
    let incompleteSessions = 0
    let limited = sessions.length > 20
    for (const source of sessions.slice(0, 20)) {
      exec.signal?.throwIfAborted()
      try {
        const cut = this.store.watermark(source.host, source.session)
        const to = source.session === session.id ? await this.lastEarlierSeq(session, exec.signal) : undefined
        if (to !== undefined && to < cut) continue
        const hits = await this.ctx.sessionQuery.filterEvents(source.session, [
          { kind: 'text', text: query }, { kind: 'seq', from: cut, ...(to === undefined ? {} : { to }) },
          { kind: 'type', values: eventTypes },
        ])
        const selected = hits
          .map(hit => ({ ...hit, sourceType: sourceTypeOf(hit.type) }))
          .sort((a, b) => (sourceRank[a.sourceType] ?? 5) - (sourceRank[b.sourceType] ?? 5) || b.seq - a.seq)
        limited ||= selected.length > resultLimit
        let accepted = 0
        for (const hit of selected) {
          if (accepted >= resultLimit) break
          const id = eventId(source.host, source.session, hit.seq)
          const checked = await this.findEvidence(binding, id).catch(() => undefined)
          if (checked && !checked.derived) {
            native.push({ id, type: hit.type, searchable: hit.text, completeness: checked.completeness })
            accepted++
          }
        }
        limited ||= accepted < selected.length
      } catch {
        incompleteSessions++
      }
    }
    const combined = new Map<string, (typeof native)[number]>()
    for (const hit of [...local.filter(hit => hit.id.startsWith('event:')), ...native, ...local]) {
      if (!combined.has(hit.id)) combined.set(hit.id, hit)
    }
    const ordered = [...combined.values()]
      .map(hit => ({ ...hit, sourceType: sourceTypeOf(hit.type) }))
      .filter(hit => requestedSourceType === undefined || hit.sourceType === requestedSourceType)
      .sort((a, b) => (sourceRank[a.sourceType] ?? 5) - (sourceRank[b.sourceType] ?? 5))
    return {
      results: ordered.slice(0, resultLimit).map(hit => ({
        evidenceId: hit.id, type: hit.type, sourceType: hit.sourceType,
        completeness: hit.completeness, excerpt: snippet(hit.searchable, query),
      })),
      limited: combined.size > resultLimit || limited,
      unavailableHostSessions: incompleteSessions,
    }
  }

  private async semanticSearch(
    binding: Binding, query: string, mode: 'semantic' | 'hybrid', input: Input,
  ) {
    const requestedSourceType = input.sourceType as string | undefined
    if (requestedSourceType !== undefined && !sourceTypes.has(requestedSourceType)) {
      throw new Error('sourceType must be resource, tool-result, tool-call, chat-message, or draft')
    }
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
        mode, semantic: { signature: config.signature, dimensions: embedded.dimensions },
        results: semanticResults.slice(0, resultLimit), limited: semanticResults.length > resultLimit,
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
      mode, semantic: { signature: config.signature, dimensions: embedded.dimensions },
      results: fused.slice(0, resultLimit).map(entry => ({ ...entry.item, score: entry.score })),
      limited: fused.length > resultLimit || keywordRows.length >= 20 || semanticResults.length >= 20,
    }
  }

  async semanticIndex(input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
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

  async expand(input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
    return this.store.expand(binding, input.evidenceId as string, {
      maxDepth: input.maxDepth as number | undefined,
      limit: input.limit as number | undefined,
      relationTypes: input.relationTypes as never,
    })
  }

  async relationPropose(input: Input, exec: Execution) {
    const { binding, session } = this.bound(exec)
    const requestId = identifier(input.requestId, 'request ID')
    if (!Array.isArray(input.proposals)) throw new Error('proposals must be an array')
    return this.store.proposeRelations(binding, requestId, input.proposals, {
      proposer: 'dsh-agent', sourceSession: session.id,
    })
  }

  async read(input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
    const evidence = await this.findEvidence(binding, requiredText(input.evidenceId, 'evidence ID', 1024))
    const requestedLayer = input.layer as string | undefined
    if (requestedLayer !== undefined && requestedLayer !== 'L0' && requestedLayer !== 'L1' && requestedLayer !== 'L2') {
      throw new Error('Invalid layer; expected L0, L1, or L2')
    }
    const view = input.view as 'event' | 'original' | undefined
    if (view !== undefined && view !== 'original' && view !== 'event') throw new Error('Invalid evidence view')
    const offset = input.offset === undefined ? undefined : input.offset as number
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

  async resourceList(input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
    const limit = input.limit === undefined ? 20 : this.boundedInteger(input.limit, 'limit', 1, 50)
    const offset = input.offset === undefined ? 0 : this.boundedInteger(input.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)
    return this.store.resources(binding, limit, offset, this.booleanOption(input.tutorialOnly, 'tutorialOnly'))
  }

  async resourceSave(input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
    const label = requiredText(input.label, 'resource label', 240)
    const body = requiredText(input.body, 'resource body', 16 * 1024 * 1024)
    const parent = input.parent === undefined || input.parent === null
      ? null : requiredText(input.parent, 'parent resource ID', 1024)
    const sourceEvidenceId = input.sourceEvidenceId === undefined || input.sourceEvidenceId === null
      ? null : requiredText(input.sourceEvidenceId, 'source evidence ID', 1024)
    const requestId = identifier(input.requestId, 'request ID')
    const key = { operation: 'resource-save' as const, requestId, binding,
      input: { label, body, parent, sourceEvidenceId } }
    const previous = this.store.receipt<Record<string, unknown>>(key)
    if (previous) return previous
    if (parent !== null) {
      const parentEvidence = this.store.evidence(binding, parent)
      if (!parentEvidence || parentEvidence.type !== 'resource' || parentEvidence.scope !== 'task') {
        throw new Error('Parent resource must be an active task resource')
      }
      if (parentEvidence.state !== 'active') {
        throw new Error(`Parent resource is ${parentEvidence.state ?? 'unavailable'}; only an active resource without a successor can be versioned`)
      }
    }
    if (sourceEvidenceId !== null) {
      const source = await this.findEvidence(binding, sourceEvidenceId)
      if (source.derived) throw new Error('Use source evidence, not a recall result')
    }
    exec.signal?.throwIfAborted()
    return this.store.saveResource(binding, label, body, { parent, sourceEvidenceId }, key)
  }

  private booleanOption(value: unknown, name: string): boolean {
    if (value === undefined) return false
    if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`)
    return value
  }

  private boundedInteger(value: unknown, name: string, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
  }

  proposeRule(input: Input, exec: Execution) {
    const { binding } = this.bound(exec)
    return this.store.propose(`project:${binding.project}`, getRevision(input.expectedRevisionId),
      requiredText(input.body, 'rule proposal', 3000), binding.session)
  }
}
