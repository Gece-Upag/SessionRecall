import { draftFields, readableTypes, sha256, type Draft } from '../core/model.js'
import { tutorialPredicate } from '../core/tutorial.js'
import { symmetricRelationTypes } from '../storage/relations.js'
import { schemaVersion } from '../storage/schema.js'
import { ReadOnlyDatabase } from './database.js'
import { draftDiff, diffLines, type DraftDiff, type LineDiff } from './diff.js'
import { httpError } from './errors.js'
import { managementLimits } from './limits.js'

export interface Scope {
  project: string
  task: string
}

export interface PageResult<T> {
  items: T[]
  total: number
  offset: number
  limit: number
  next: number | null
}

type SqlValue = string | number | null

interface ProjectRow { id: string; root: string; current_revision: string | null }
interface TaskRow { id: string; current_revision: string | null }
interface RevisionRow {
  id: string; project: string; task: string | null; parent: string | null
  session: string | null; created: string; body: string; chars: number; bytes: number
}
interface ResourceRow {
  id: string; label: string; task: string | null; created: string
  bytes: number; chars: number; preview: string
  parent: string | null; withdrawn_at: string | null; withdrawn_by: string | null
  writer: string | null; source_session: string | null; source_evidence_id: string | null
  possible_duplicate_of: string | null; has_successor: number
}
interface EventRow {
  id: string; host: string; session: string; seq: number; type: string; observed_at: string
  inherited: number; completeness: string; searchable: string; digest: string
  body_chars: number; body_bytes: number
  original_chars: number | null; original_bytes: number | null; has_original: number
}
interface HandoffRow {
  id: string; revision: string; host: string; session: string; end_seq: number
  evidence_ids: string; created: string
}
interface HandoffAttemptRow {
  request_id: string; expected_revision: string | null; revision: string | null; host: string; session: string
  phase: string; status: string; cut: number; recoverable: number; error: string | null
  handoff_id: string | null; updated: string
}
interface RelationRow {
  id: string; batch_id: string; project: string; task: string; type: string
  source_id: string; target_id: string; reason: string; citations: string; summary: string
  status: string; proposer: string; source_session: string | null; created: string
  approver: string | null; approved_at: string | null
  rejected_by: string | null; rejected_at: string | null; reject_reason: string | null
  withdrawn_by: string | null; withdrawn_at: string | null
}
interface RuleRevisionRow {
  id: string; scope: string; parent: string | null; body: string; digest: string
  approver: string; approved_at: string; proposal: string; expected: string | null
  created: string; source_session: string | null; active?: number
}
interface RuleProposalRow {
  id: string; scope: string; expected: string | null; body: string; digest: string
  source_session: string | null; created: string
  revision_id: string | null; approver: string | null; approved_at: string | null
}

interface EndpointView {
  evidenceId: string
  kind: 'resource' | 'draft' | 'event' | 'unknown'
  type: string
  title: string | null
  available: boolean
  reason: string | null
}

interface CitationView {
  evidenceId: string
  quote: string
  found: boolean
  available: boolean
  reason: string | null
}

const stateOf = (row: { withdrawn_at: string | null; has_successor: number }): 'active' | 'superseded' | 'withdrawn' =>
  row.withdrawn_at !== null ? 'withdrawn' : row.has_successor === 1 ? 'superseded' : 'active'

function page<T>(items: T[], total: number, offset: number, limit: number): PageResult<T> {
  return { items, total, offset, limit, next: offset + items.length < total ? offset + items.length : null }
}

function parseEvidenceIds(text: string): string[] {
  try {
    const value = JSON.parse(text) as unknown
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** Same acceptable citation text as the store: bytes and each decoded field. */
function revisionCitationTexts(body: string): string[] {
  const texts = [body]
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const value of Object.values(parsed)) {
        if (typeof value === 'string') texts.push(value)
        else if (Array.isArray(value)) {
          for (const item of value) if (typeof item === 'string') texts.push(item)
        }
      }
    }
  } catch {
    // A malformed legacy body is still citable byte-for-byte.
  }
  return texts
}

function parseDraft(body: string): Draft | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const draft = {} as Draft
    for (const field of draftFields) {
      const value = parsed[field]
      draft[field] = typeof value === 'string' ? value : ''
    }
    if (Array.isArray(parsed.evidenceIds)) {
      draft.evidenceIds = parsed.evidenceIds.filter((id): id is string => typeof id === 'string')
    }
    return draft
  } catch {
    return undefined
  }
}

/**
 * Read-only, version-aware queries for the local management UI. It never
 * creates, migrates or writes a database and every query is scoped to one
 * explicitly selected project and task.
 */
export class ManagementReadStore {
  readonly databasePath: string
  readonly version: number
  private readonly database: ReadOnlyDatabase
  private readonly resourcesV2: boolean

  constructor(databasePath: string) {
    this.database = new ReadOnlyDatabase(databasePath)
    this.databasePath = databasePath
    this.version = this.database.version
    this.resourcesV2 = this.database.columns('resources').has('writer')
  }

  close(): void {
    this.database.close()
  }

  get info() {
    return this.database.info
  }

  get identity() {
    return this.database.identity
  }

  // ------------------------------------------------------------------ scope
  private assertProject(project: string): ProjectRow {
    const row = this.database.one<ProjectRow>('SELECT id,root,current_revision FROM projects WHERE id=?', project)
    if (!row) throw httpError(404, `Unknown project: ${project}`, 'unknown-project')
    return row
  }

  private assertTask(scope: Scope): { project: ProjectRow; task: TaskRow } {
    const project = this.assertProject(scope.project)
    const task = this.database.one<TaskRow>(
      'SELECT id,current_revision FROM tasks WHERE project=? AND id=?', scope.project, scope.task)
    if (!task) throw httpError(404, `Unknown task: ${scope.project}/${scope.task}`, 'unknown-task')
    return { project, task }
  }

  projects() {
    return this.database.all<{
      id: string; root: string; current_revision: string | null; task_count: number; revision_count: number
    }>(`SELECT p.id,p.root,p.current_revision,
          (SELECT count(*) FROM tasks t WHERE t.project=p.id) AS task_count,
          (SELECT count(*) FROM revisions r WHERE r.project=p.id) AS revision_count
        FROM projects p ORDER BY p.id`)
  }

  tasks(scope: { project: string }) {
    this.assertProject(scope.project)
    return this.database.all<{
      id: string; current_revision: string | null; revision_count: number; resource_count: number
    }>(`SELECT t.id,t.current_revision,
          (SELECT count(*) FROM revisions r WHERE r.project=t.project AND r.task=t.id) AS revision_count,
          (SELECT count(*) FROM resources r WHERE r.project=t.project AND r.task=t.id) AS resource_count
        FROM tasks t WHERE t.project=? ORDER BY t.id`, scope.project)
  }

  overview(scope: Scope) {
    const { project, task } = this.assertTask(scope)
    const currentRevision = task.current_revision === null ? null : this.revisionSummary(scope, task.current_revision)
    const resources = this.resourcesV2
      ? this.database.one<{ total: number; active: number }>(
        `SELECT count(*) AS total,
                sum(CASE WHEN withdrawn_at IS NULL AND NOT EXISTS(SELECT 1 FROM resources c WHERE c.parent=resources.id)
                         THEN 1 ELSE 0 END) AS active
           FROM resources WHERE project=? AND (task IS NULL OR task=?)`, scope.project, scope.task)
      : this.database.one<{ total: number; active: number }>(
        `SELECT count(*) AS total, count(*) AS active
           FROM resources WHERE project=? AND (task IS NULL OR task=?)`, scope.project, scope.task)
    const resourceCounts = resources ?? { total: 0, active: 0 }
    const revisions = this.database.one<{ count: number }>(
      'SELECT count(*) AS count FROM revisions WHERE project=? AND task=?', scope.project, scope.task)?.count ?? 0
    const pendingRelations = this.version >= 3
      ? this.database.one<{ count: number }>(
        "SELECT count(*) AS count FROM relations WHERE project=? AND task=? AND status='pending'",
        scope.project, scope.task)?.count ?? 0
      : 0
    const activeRules = this.ruleActive(scope)
    return {
      project: { id: project.id, root: project.root },
      task: { id: task.id, currentRevision: task.current_revision },
      current: currentRevision,
      latestHandoff: this.handoff(scope),
      counts: {
        revisions, resources: resourceCounts.total, activeResources: resourceCounts.active,
        pendingRelations,
        activeRules: activeRules.length,
      },
    }
  }

  // --------------------------------------------------------------- resources
  private resourceSelect(): string {
    const extra = this.resourcesV2
      ? `r.parent,r.withdrawn_at,r.withdrawn_by,r.writer,r.source_session,r.source_evidence_id,
         r.possible_duplicate_of,EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor`
      : `NULL AS parent,NULL AS withdrawn_at,NULL AS withdrawn_by,NULL AS writer,NULL AS source_session,
         NULL AS source_evidence_id,NULL AS possible_duplicate_of,0 AS has_successor`
    return `SELECT r.id,r.label,r.task,r.created,length(CAST(r.body AS BLOB)) AS bytes,length(r.body) AS chars,
      substr(r.body,1,240) AS preview,${extra} FROM resources r`
  }

  private resourceScopeSql(scope: Scope): { sql: string; parameters: SqlValue[] } {
    return { sql: 'r.project=? AND (r.task IS NULL OR r.task=?)', parameters: [scope.project, scope.task] }
  }

  private resourceRow(scope: Scope, id: string): ResourceRow | undefined {
    const scoped = this.resourceScopeSql(scope)
    return this.database.one<ResourceRow>(
      `${this.resourceSelect()} WHERE r.id=? AND ${scoped.sql}`, id, ...scoped.parameters)
  }

  private requireResource(scope: Scope, id: string): ResourceRow {
    const row = this.resourceRow(scope, id)
    if (!row) throw httpError(404, `Unknown resource in this task: ${id}`, 'unknown-resource')
    return row
  }

  private resourceVersion(scope: Scope, id: string, parent: string | null) {
    if (!this.resourcesV2) {
      // v1 has no parent/withdrawn columns; every row is a single active version.
      return { depth: 0, rootId: id, ancestors: [], successor: null }
    }
    const ancestors: { id: string; label: string; created: string; withdrawnAt: string | null }[] = []
    let cursor = parent
    while (cursor !== null && ancestors.length < managementLimits.versionWalkLimit) {
      const row = this.database.one<{
        id: string; parent: string | null; label: string; created: string; withdrawn_at: string | null
      }>(`SELECT id,parent,label,created,withdrawn_at FROM resources
            WHERE id=? AND project=? AND (task IS NULL OR task=?)`, cursor, scope.project, scope.task)
      if (!row) break
      ancestors.push({ id: row.id, label: row.label, created: row.created, withdrawnAt: row.withdrawn_at })
      cursor = row.parent
    }
    ancestors.reverse()
    const successor = this.database.one<{
      id: string; label: string; created: string; withdrawn_at: string | null; has_successor: number
    }>(`SELECT r.id,r.label,r.created,r.withdrawn_at,
          EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor
         FROM resources r WHERE r.parent=?`, id)
    return {
      depth: ancestors.length,
      rootId: ancestors.length > 0 ? ancestors[0].id : id,
      ancestors,
      successor: successor === undefined ? null : {
        id: successor.id, label: successor.label, created: successor.created,
        state: stateOf({ withdrawn_at: successor.withdrawn_at, has_successor: successor.has_successor }),
      },
    }
  }

  private resourceView(row: ResourceRow, scope: Scope, includeVersion: boolean) {
    return {
      evidenceId: row.id,
      kind: 'resource' as const,
      type: 'resource',
      title: row.label,
      scope: row.task === null ? 'project' as const : 'task' as const,
      task: row.task,
      created: row.created,
      bytes: row.bytes,
      chars: row.chars,
      preview: row.preview,
      parent: row.parent,
      state: stateOf(row),
      withdrawnAt: row.withdrawn_at,
      withdrawnBy: row.withdrawn_by,
      writer: row.writer ?? 'unknown',
      legacy: row.writer === null,
      sourceSession: row.source_session,
      sourceEvidenceId: row.source_evidence_id,
      possibleDuplicateOf: row.possible_duplicate_of,
      hasSuccessor: row.has_successor === 1,
      ...(includeVersion ? { version: this.resourceVersion(scope, row.id, row.parent) } : {}),
    }
  }

  resources(
    scope: Scope, options: { query?: string; offset?: number; limit?: number; state?: string } = {},
  ): PageResult<ReturnType<ManagementReadStore['resourceView']>> {
    this.assertTask(scope)
    const offset = options.offset ?? 0
    const limit = options.limit ?? managementLimits.pageLimitDefault
    if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, 'offset must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > managementLimits.pageLimitMax) {
      throw httpError(400, `limit must be an integer between 1 and ${managementLimits.pageLimitMax}`)
    }
    const query = (options.query ?? '').trim()
    const state = options.state ?? 'all'
    if (!['all', 'active', 'superseded', 'withdrawn'].includes(state)) {
      throw httpError(400, 'state must be all, active, superseded or withdrawn')
    }
    const scoped = this.resourceScopeSql(scope)
    const clauses = [scoped.sql]
    const parameters: SqlValue[] = [...scoped.parameters]
    if (query !== '') {
      clauses.push('instr(lower(r.label || char(10) || r.body),lower(?))>0')
      parameters.push(query)
    }
    if (state === 'withdrawn') {
      if (!this.resourcesV2) return page([], 0, offset, limit)
      clauses.push('r.withdrawn_at IS NOT NULL')
    }
    if (state === 'active' && this.resourcesV2) {
      clauses.push('r.withdrawn_at IS NULL AND NOT EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id)')
    }
    if (state === 'superseded') {
      if (!this.resourcesV2) return page([], 0, offset, limit)
      clauses.push('r.withdrawn_at IS NULL AND EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id)')
    }
    const where = clauses.join(' AND ')
    const total = this.database.one<{ count: number }>(
      `SELECT count(*) AS count FROM resources r WHERE ${where}`, ...parameters)?.count ?? 0
    const rows = this.database.all<ResourceRow>(
      `${this.resourceSelect()} WHERE ${where} ORDER BY r.created DESC,r.id DESC LIMIT ? OFFSET ?`,
      ...parameters, limit, offset)
    return page(rows.map(row => this.resourceView(row, scope, false)), total, offset, limit)
  }

  resourceDetail(scope: Scope, id: string) {
    this.assertTask(scope)
    const row = this.requireResource(scope, id)
    return this.resourceView(row, scope, true)
  }

  resourceBody(scope: Scope, id: string, offset: number, chars: number) {
    this.assertTask(scope)
    const row = this.requireResource(scope, id)
    return {
      ...this.resourceView(row, scope, true),
      view: 'body' as const,
      ...this.textPage('resources', 'body', 'id', id, offset, chars, {
        project: scope.project, task: scope.task,
      }),
    }
  }

  /**
   * Shared character-based paging for one text column of one row. SQLite
   * length()/substr() count UTF-8 characters, so offsets survive emoji.
   */
  private textPage(
    table: 'resources' | 'revisions' | 'events', column: 'body' | 'original', idColumn: string,
    id: string, offset: number, chars: number, scope: { project: string; task: string } | null,
  ) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, 'offset must be a non-negative integer')
    if (!Number.isSafeInteger(chars) || chars < 1 || chars > managementLimits.bodyPageCharsMax) {
      throw httpError(400, `chars must be an integer between 1 and ${managementLimits.bodyPageCharsMax}`)
    }
    const scopeSql = scope === null ? ''
      : table === 'resources' ? ' AND project=? AND (task IS NULL OR task=?)'
        : table === 'revisions' ? ' AND project=? AND (task IS NULL OR task=?)'
          : ''
    const scopeParameters = scope === null ? [] : [scope.project, scope.task]
    const where = `${idColumn}=?${scopeSql}`
    const totals = this.database.one<{ chars: number | null; bytes: number | null }>(
      `SELECT length(${column}) AS chars,length(CAST(${column} AS BLOB)) AS bytes FROM ${table} WHERE ${where}`,
      id, ...scopeParameters)
    if (totals === undefined) throw httpError(404, 'Unknown evidence row', 'unknown-evidence')
    const totalChars = totals.chars ?? 0
    const totalBytes = totals.bytes ?? 0
    const safeOffset = Math.min(Math.max(offset, 0), totalChars)
    const slice = this.database.one<{ text: string | null; chars: number | null }>(
      `SELECT substr(${column},?,?) AS text,length(substr(${column},?,?)) AS chars
         FROM ${table} WHERE ${where}`,
      safeOffset + 1, chars, safeOffset + 1, chars, id, ...scopeParameters)
    const text = slice?.text ?? ''
    const returned = slice?.chars ?? 0
    return {
      offset: safeOffset,
      chars: returned,
      charsRequested: chars,
      totalChars,
      totalBytes,
      next: safeOffset + returned < totalChars ? safeOffset + returned : null,
      text,
    }
  }

  // ---------------------------------------------------------------- evidence
  private eventRow(scope: Scope, id: string): (EventRow & { project: string; task: string }) | undefined {
    return this.database.one<EventRow & { project: string; task: string }>(
      `SELECT e.id,e.host,e.session,e.seq,e.type,e.observed_at,e.inherited,e.completeness,
              e.searchable,e.digest,length(e.body) AS body_chars,
              length(CAST(e.body AS BLOB)) AS body_bytes,
              length(e.original) AS original_chars,
              length(CAST(e.original AS BLOB)) AS original_bytes,
              (e.original IS NOT NULL) AS has_original
         FROM events e JOIN bindings b USING(host,session)
        WHERE e.id=? AND b.project=? AND b.task=?`, id, scope.project, scope.task)
  }

  private requireEvent(scope: Scope, id: string) {
    const row = this.eventRow(scope, id)
    if (!row) throw httpError(404, `Unknown archived evidence in this task: ${id}`, 'unknown-evidence')
    return row
  }

  private eventView(row: EventRow) {
    return {
      evidenceId: row.id,
      kind: 'event' as const,
      type: row.type,
      title: null,
      created: row.observed_at,
      source: { host: row.host, session: row.session, seq: row.seq, inherited: row.inherited === 1 },
      completeness: row.completeness,
      derived: row.searchable === '',
      readable: readableTypes.has(row.type),
      bytes: row.body_bytes,
      chars: row.body_chars,
      originalBytes: row.original_bytes,
      originalChars: row.original_chars,
      hasOriginal: row.has_original === 1,
    }
  }

  evidenceDetail(scope: Scope, id: string) {
    this.assertTask(scope)
    if (id.startsWith('resource:')) return this.resourceDetail(scope, id)
    if (id.startsWith('revision:')) return this.revisionDetail(scope, id.slice('revision:'.length))
    return this.eventView(this.requireEvent(scope, id))
  }

  evidenceBody(
    scope: Scope, id: string, view: string, offset: number, chars: number,
  ) {
    this.assertTask(scope)
    if (id.startsWith('resource:')) {
      if (view !== 'body' && view !== '') {
        throw httpError(400, 'A resource only has the stored body view')
      }
      return this.resourceBody(scope, id, offset, chars)
    }
    if (id.startsWith('revision:')) {
      if (view !== 'body' && view !== '') {
        throw httpError(400, 'A draft revision only has the stored body view')
      }
      const revisionId = id.slice('revision:'.length)
      const detail = this.revisionDetail(scope, revisionId)
      return {
        ...detail,
        view: 'body' as const,
        ...this.textPage('revisions', 'body', 'id', revisionId, offset, chars,
          { project: scope.project, task: scope.task }),
      }
    }
    const row = this.requireEvent(scope, id)
    const requested = view === '' ? (row.has_original === 1 ? 'original' : 'body') : view
    if (requested !== 'body' && requested !== 'original') {
      throw httpError(400, 'view must be body or original')
    }
    if (requested === 'original' && row.has_original !== 1) {
      throw httpError(400, 'The external original is unavailable for this evidence; read the stored body instead')
    }
    return {
      ...this.eventView(row),
      view: requested,
      ...this.textPage('events', requested === 'original' ? 'original' : 'body', 'id', id, offset, chars, null),
    }
  }

  search(
    scope: Scope,
    options: { query?: string; kind?: string; offset?: number; limit?: number } = {},
  ) {
    this.assertTask(scope)
    const offset = options.offset ?? 0
    const limit = options.limit ?? managementLimits.searchLimitDefault
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > managementLimits.searchOffsetMax) {
      throw httpError(400, `offset must be an integer between 0 and ${managementLimits.searchOffsetMax}`)
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > managementLimits.searchLimitMax) {
      throw httpError(400, `limit must be an integer between 1 and ${managementLimits.searchLimitMax}`)
    }
    const kind = options.kind ?? 'all'
    if (!['all', 'resource', 'draft', 'event'].includes(kind)) {
      throw httpError(400, 'kind must be all, resource, draft or event')
    }
    const query = (options.query ?? '').trim()
    // Fetch exactly enough rows per source to serve this page; the offset is
    // bounded by searchOffsetMax so this stays a small multiple of the limit.
    const fetch = offset + limit
    const resourceWhere = 'r.project=? AND (r.task IS NULL OR r.task=?)'
    const resourceFilter = query === '' ? '' : ' AND instr(lower(r.label || char(10) || r.body),lower(?))>0'
    const resources: {
      evidenceId: string; type: string; title: string; created: string; bytes: number; chars: number
      preview: string; state: string; parent: string | null; writer: string | null
      sourceSession: string | null; legacy: boolean
    }[] = []
    const resourceTotal = kind === 'resource' || kind === 'all'
      ? this.database.one<{ count: number }>(
        `SELECT count(*) AS count FROM resources r WHERE ${resourceWhere}${resourceFilter}`,
        scope.project, scope.task, ...(query === '' ? [] : [query]))?.count ?? 0
      : 0
    if (kind === 'resource' || kind === 'all') {
      resources.push(...this.database.all<{
        id: string; label: string; created: string; bytes: number; chars: number; preview: string
        parent: string | null; withdrawn_at: string | null; has_successor: number; writer: string | null
        source_session: string | null
      }>(
        `${this.resourceSelect()} WHERE ${resourceWhere}${resourceFilter}
           ORDER BY r.created DESC,r.id DESC LIMIT ?`,
        scope.project, scope.task, ...(query === '' ? [] : [query]), fetch).map(row => ({
        evidenceId: row.id, type: 'resource', title: row.label, created: row.created,
        bytes: row.bytes, chars: row.chars, preview: row.preview,
        state: stateOf(row), parent: row.parent, writer: row.writer,
        sourceSession: row.source_session, legacy: row.writer === null,
      })))
    }
    const revisionWhere = 'r.project=? AND (r.task IS NULL OR r.task=?)'
    const revisionFilter = query === '' ? '' : ' AND instr(lower(r.body),lower(?))>0'
    const revisionTotal = kind === 'draft' || kind === 'all'
      ? this.database.one<{ count: number }>(
        `SELECT count(*) AS count FROM revisions r WHERE ${revisionWhere}${revisionFilter}`,
        scope.project, scope.task, ...(query === '' ? [] : [query]))?.count ?? 0
      : 0
    const drafts: {
      evidenceId: string; type: string; title: string | null; created: string; bytes: number; chars: number
      preview: string; parent: string | null; sourceSession: string | null
    }[] = []
    if (kind === 'draft' || kind === 'all') {
      drafts.push(...this.database.all<{
        id: string; parent: string | null; session: string | null; created: string; bytes: number
        chars: number; preview: string
      }>(
        `SELECT r.id,r.parent,r.session,r.created,length(CAST(r.body AS BLOB)) AS bytes,
                length(r.body) AS chars,substr(r.body,1,240) AS preview
           FROM revisions r WHERE ${revisionWhere}${revisionFilter}
          ORDER BY r.created DESC,r.id DESC LIMIT ?`,
        scope.project, scope.task, ...(query === '' ? [] : [query]), fetch).map(row => ({
        evidenceId: 'revision:' + row.id, type: 'draft/revision', title: null, created: row.created,
        bytes: row.bytes, chars: row.chars, preview: row.preview, parent: row.parent,
        sourceSession: row.session,
      })))
    }
    const eventWhere = 'b.project=? AND b.task=?'
    const eventFilter = query === '' ? '' : ' AND instr(lower(e.searchable),lower(?))>0'
    const eventTotal = kind === 'event' || kind === 'all'
      ? this.database.one<{ count: number }>(
        `SELECT count(*) AS count FROM events e JOIN bindings b USING(host,session)
          WHERE ${eventWhere}${eventFilter}`,
        scope.project, scope.task, ...(query === '' ? [] : [query]))?.count ?? 0
      : 0
    const events: {
      evidenceId: string; type: string; title: string | null; created: string; bytes: number; chars: number
      preview: string; source: { host: string; session: string; seq: number }
      completeness: string; derived: boolean; readable: boolean
    }[] = []
    if (kind === 'event' || kind === 'all') {
      events.push(...this.database.all<{
        id: string; host: string; session: string; seq: number; type: string; observed_at: string
        bytes: number; chars: number; preview: string; searchable: string; completeness: string
      }>(
        `SELECT e.id,e.host,e.session,e.seq,e.type,e.observed_at,
                length(CAST(e.body AS BLOB)) AS bytes,length(e.body) AS chars,
                substr(e.searchable,1,240) AS preview,e.searchable,e.completeness
           FROM events e JOIN bindings b USING(host,session)
          WHERE ${eventWhere}${eventFilter}
          ORDER BY e.observed_at DESC,e.seq DESC LIMIT ?`,
        scope.project, scope.task, ...(query === '' ? [] : [query]), fetch).map(row => ({
        evidenceId: row.id, type: row.type, title: null, created: row.observed_at,
        bytes: row.bytes, chars: row.chars, preview: row.preview,
        source: { host: row.host, session: row.session, seq: row.seq },
        completeness: row.completeness, derived: row.searchable === '',
        readable: readableTypes.has(row.type),
      })))
    }
    const merged = [...resources, ...drafts, ...events]
      .sort((left, right) => (left.created < right.created ? 1 : left.created > right.created ? -1
        : left.evidenceId < right.evidenceId ? -1 : 1))
    const total = resourceTotal + revisionTotal + eventTotal
    return {
      query,
      kind,
      items: merged.slice(offset, offset + limit),
      total,
      offset, limit,
      next: offset + Math.min(limit, Math.max(0, merged.length - offset)) < total
        ? offset + Math.min(limit, Math.max(0, merged.length - offset)) : null,
      counts: { resource: resourceTotal, draft: revisionTotal, event: eventTotal },
    }
  }

  // ------------------------------------------------------------------ drafts
  private revisionSummary(scope: Scope, id: string) {
    const row = this.database.one<{
      id: string; parent: string | null; created: string; bytes: number
    }>('SELECT id,parent,created,length(CAST(body AS BLOB)) AS bytes FROM revisions WHERE id=? AND project=? AND (task IS NULL OR task=?)',
      id, scope.project, scope.task)
    return row === undefined ? null : {
      revisionId: row.id, parentRevisionId: row.parent, created: row.created, bytes: row.bytes,
    }
  }

  revisions(
    scope: Scope, options: { query?: string; offset?: number; limit?: number } = {},
  ): PageResult<{
    revisionId: string; parentRevisionId: string | null; session: string | null; created: string
    bytes: number; chars: number; preview: string; current: boolean
  }> {
    const { task } = this.assertTask(scope)
    const offset = options.offset ?? 0
    const limit = options.limit ?? managementLimits.pageLimitDefault
    if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, 'offset must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > managementLimits.pageLimitMax) {
      throw httpError(400, `limit must be an integer between 1 and ${managementLimits.pageLimitMax}`)
    }
    const query = (options.query ?? '').trim()
    const filter = query === '' ? '' : " AND (instr(lower(r.id),lower(?))>0 OR instr(lower(r.body),lower(?))>0 OR instr(lower(COALESCE(r.session,'')),lower(?))>0)"
    const parameters = query === '' ? [] : [query, query, query]
    const total = this.database.one<{ count: number }>(
      `SELECT count(*) AS count FROM revisions r WHERE r.project=? AND r.task=?${filter}`,
      scope.project, scope.task, ...parameters)?.count ?? 0
    const rows = this.database.all<{
      id: string; parent: string | null; session: string | null; created: string
      bytes: number; chars: number; preview: string
    }>(
      `SELECT r.id,r.parent,r.session,r.created,length(CAST(r.body AS BLOB)) AS bytes,
              length(r.body) AS chars,substr(r.body,1,240) AS preview
         FROM revisions r WHERE r.project=? AND r.task=?${filter}
        ORDER BY r.created DESC,r.id DESC LIMIT ? OFFSET ?`,
      scope.project, scope.task, ...parameters, limit, offset)
    return page(rows.map(row => ({
      revisionId: row.id, parentRevisionId: row.parent, session: row.session, created: row.created,
      bytes: row.bytes, chars: row.chars, preview: row.preview,
      current: row.id === task.current_revision,
    })), total, offset, limit)
  }

  private requireRevision(scope: Scope, id: string): RevisionRow {
    const row = this.database.one<RevisionRow>(
      `SELECT r.id,r.project,r.task,r.parent,r.session,r.created,r.body,
              length(r.body) AS chars,length(CAST(r.body AS BLOB)) AS bytes
         FROM revisions r WHERE r.id=? AND r.project=? AND (r.task IS NULL OR r.task=?)`,
      id, scope.project, scope.task)
    if (!row) throw httpError(404, `Unknown draft revision in this scope: ${id}`, 'unknown-revision')
    return row
  }

  revisionDetail(scope: Scope, id: string) {
    const { task } = this.assertTask(scope)
    const row = this.requireRevision(scope, id)
    const draft = parseDraft(row.body)
    const parent = row.parent === null ? null : this.database.one<{ id: string; created: string }>(
      'SELECT id,created FROM revisions WHERE id=? AND project=? AND (task IS NULL OR task=?)',
      row.parent, scope.project, scope.task)
    return {
      evidenceId: 'revision:' + row.id,
      kind: 'draft' as const,
      type: 'draft/revision',
      revisionId: row.id,
      project: row.project,
      task: row.task,
      scope: row.task === null ? 'project' as const : 'task' as const,
      parent: parent === undefined || parent === null ? null : { id: parent.id, created: parent.created },
      parentRevisionId: row.parent,
      session: row.session,
      created: row.created,
      bytes: row.bytes,
      chars: row.chars,
      current: row.id === task.current_revision,
      body: row.body,
      draft,
    }
  }

  revisionDiff(scope: Scope, id: string, against: string) {
    this.assertTask(scope)
    const to = this.requireRevision(scope, id)
    let from: RevisionRow | null = null
    if (against === '' || against === 'parent') {
      if (to.parent !== null) from = this.requireRevision(scope, to.parent)
    } else {
      from = this.requireRevision(scope, against)
    }
    const diff: DraftDiff = draftDiff(from?.body ?? '', to.body)
    return {
      project: scope.project,
      task: scope.task,
      from: from === null ? null : { revisionId: from.id, created: from.created },
      to: { revisionId: to.id, created: to.created, current: this.revisionDetail(scope, to.id).current },
      ...diff,
    }
  }

  // --------------------------------------------------------------- handoffs
  handoff(scope: Scope) {
    this.assertTask(scope)
    const row = this.database.one<HandoffRow>(
      'SELECT * FROM handoffs WHERE project=? AND task=? ORDER BY rowid DESC LIMIT 1',
      scope.project, scope.task)
    const attempt = this.version >= 5
      ? this.database.one<HandoffAttemptRow>(
        'SELECT * FROM handoff_attempts WHERE project=? AND task=? ORDER BY updated DESC,rowid DESC LIMIT 1',
        scope.project, scope.task)
      : undefined
    const task = this.database.one<{ current_revision: string | null }>(
      'SELECT current_revision FROM tasks WHERE project=? AND id=?', scope.project, scope.task)
    if (!row) {
      return {
        handoff: null,
        attempt: attempt ?? null,
        stale: false,
        note: 'No handoff has been recorded for this task yet.',
      }
    }
    const evidenceIds = parseEvidenceIds(row.evidence_ids)
    const revision = this.database.one<{ id: string; created: string }>(
      'SELECT id,created FROM revisions WHERE id=?', row.revision)
    return {
      handoff: {
        handoffId: row.id, revisionId: row.revision,
        revisionCreated: revision?.created ?? null,
        host: row.host, session: row.session,
        archivedThroughSeqExclusive: row.end_seq,
        evidenceCount: evidenceIds.length,
        evidenceIds,
        created: row.created,
      },
      attempt: attempt ?? null,
      stale: task === undefined ? true : row.revision !== task.current_revision,
    }
  }

  // --------------------------------------------------------------- relations
  private relationEndpoint(scope: Scope, id: string): EndpointView {
    if (id.startsWith('resource:')) {
      const tutorial = tutorialPredicate('r.body')
      const row = this.database.one<{
        label: string; withdrawn_at: string | null; has_successor: number; tutorial: number
      }>(`SELECT r.label,r.withdrawn_at,
                EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor,
                ${tutorial.sql} AS tutorial
           FROM resources r WHERE r.id=? AND r.project=? AND r.task=?`,
      ...tutorial.parameters, id, scope.project, scope.task)
      if (!row) {
        return { evidenceId: id, kind: 'resource', type: 'resource', title: null, available: false, reason: 'unavailable' }
      }
      const reason = row.withdrawn_at !== null ? 'withdrawn'
        : row.has_successor === 1 ? 'superseded'
          : row.tutorial === 1 ? 'tutorial' : null
      return {
        evidenceId: id, kind: 'resource', type: 'resource', title: row.label,
        available: reason === null, reason,
      }
    }
    if (id.startsWith('revision:')) {
      const row = this.database.one<{ id: string }>(
        'SELECT id FROM revisions WHERE id=? AND project=? AND task=?',
        id.slice('revision:'.length), scope.project, scope.task)
      return {
        evidenceId: id, kind: 'draft', type: 'draft/revision', title: null,
        available: row !== undefined, reason: row === undefined ? 'unavailable' : null,
      }
    }
    const row = this.eventRow(scope, id)
    if (!row) {
      return { evidenceId: id, kind: 'unknown', type: 'unknown', title: null, available: false, reason: 'unavailable' }
    }
    const reason = !readableTypes.has(row.type) ? 'unreadable'
      : row.searchable === '' ? 'derived'
        : row.completeness === 'preview-only' ? 'preview-only'
          : row.completeness === 'external-original' && row.has_original !== 1 ? 'original-unavailable' : null
    return {
      evidenceId: id, kind: 'event', type: row.type, title: null,
      available: reason === null, reason,
    }
  }

  private citationView(scope: Scope, citation: { evidenceId: string; quote: string }): CitationView {
    const endpoint = this.relationEndpoint(scope, citation.evidenceId)
    let found = false
    if (citation.evidenceId.startsWith('resource:')) {
      found = (this.database.one<{ found: number }>(
        'SELECT instr(body,?) AS found FROM resources WHERE id=? AND project=? AND (task IS NULL OR task=?)',
        citation.quote, citation.evidenceId, scope.project, scope.task)?.found ?? 0) > 0
    } else if (citation.evidenceId.startsWith('revision:')) {
      const body = this.database.one<{ body: string }>(
        'SELECT body FROM revisions WHERE id=? AND project=? AND (task IS NULL OR task=?)',
        citation.evidenceId.slice('revision:'.length), scope.project, scope.task)?.body
      if (body !== undefined) found = revisionCitationTexts(body).some(text => text.includes(citation.quote))
    } else {
      found = (this.database.one<{ found: number }>(
        `SELECT instr(COALESCE(e.original,e.body),?) AS found
           FROM events e JOIN bindings b USING(host,session)
          WHERE e.id=? AND b.project=? AND b.task=?`,
        citation.quote, citation.evidenceId, scope.project, scope.task)?.found ?? 0) > 0
    }
    return {
      evidenceId: citation.evidenceId, quote: citation.quote, found,
      available: endpoint.available, reason: endpoint.reason,
    }
  }

  private relationView(scope: Scope, row: RelationRow) {
    let citations: { evidenceId: string; quote: string }[] = []
    try {
      const parsed = JSON.parse(row.citations) as unknown
      if (Array.isArray(parsed)) {
        citations = parsed.filter((item): item is { evidenceId: string; quote: string } =>
          item !== null && typeof item === 'object'
          && typeof (item as { evidenceId?: unknown }).evidenceId === 'string'
          && typeof (item as { quote?: unknown }).quote === 'string')
      }
    } catch {
      citations = []
    }
    const type = row.type as 'implements' | 'derived_from' | 'contradicts' | 'related_to'
    const target = row.batch_id
    return {
      relationId: row.id, batchId: row.batch_id, type, status: row.status,
      summary: row.summary, reason: row.reason,
      endpoints: {
        source: this.relationEndpoint(scope, row.source_id),
        target: this.relationEndpoint(scope, row.target_id),
      },
      direction: {
        symmetric: symmetricRelationTypes.has(type),
        meaning: symmetricRelationTypes.has(type)
          ? '对称关系：两个端点互为对照，审批后按存储顺序展示。'
          : '有向关系：source 指向 target，方向由类型语义固定。',
      },
      citations: citations.map(citation => this.citationView(scope, citation)),
      proposer: row.proposer, sourceSession: row.source_session, created: row.created,
      approver: row.approver, approvedAt: row.approved_at,
      rejectedBy: row.rejected_by, rejectedAt: row.rejected_at, rejectReason: row.reject_reason,
      withdrawnBy: row.withdrawn_by, withdrawnAt: row.withdrawn_at,
      review: {
        approval: 'cli-only' as const,
        target,
        command: `node "dist/admin.js" relation-review ${scope.project} ${scope.task} ${target}`,
        note: '审批与拒绝只能在 CLI 执行；网页不会写关系状态。',
      },
    }
  }

  relations(
    scope: Scope,
    options: { status?: string; batchId?: string; offset?: number; limit?: number } = {},
  ) {
    this.assertTask(scope)
    if (this.version < 3) {
      return {
        available: false as const, schemaVersion: this.version,
        note: 'Relations require schema v3 or newer; this database is read-only and is not migrated.',
        items: [], total: 0, offset: 0, limit: 0, next: null,
      }
    }
    const status = options.status ?? 'pending'
    if (status !== 'all' && !['pending', 'active', 'rejected', 'withdrawn'].includes(status)) {
      throw httpError(400, 'status must be pending, active, rejected, withdrawn or all')
    }
    const offset = options.offset ?? 0
    const limit = options.limit ?? managementLimits.pageLimitDefault
    if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, 'offset must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > managementLimits.pageLimitMax) {
      throw httpError(400, `limit must be an integer between 1 and ${managementLimits.pageLimitMax}`)
    }
    const clauses = ['project=?', 'task=?']
    const parameters: SqlValue[] = [scope.project, scope.task]
    if (status !== 'all') {
      clauses.push('status=?')
      parameters.push(status)
    }
    if (options.batchId !== undefined) {
      clauses.push('batch_id=?')
      parameters.push(options.batchId)
    }
    const where = clauses.join(' AND ')
    const total = this.database.one<{ count: number }>(
      `SELECT count(*) AS count FROM relations WHERE ${where}`, ...parameters)?.count ?? 0
    const rows = this.database.all<RelationRow>(
      `SELECT * FROM relations WHERE ${where} ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?`,
      ...parameters, limit, offset)
    return {
      available: true as const,
      schemaVersion: this.version,
      items: rows.map(row => this.relationView(scope, row)),
      total, offset, limit, next: offset + rows.length < total ? offset + rows.length : null,
      approval: 'cli-only' as const,
    }
  }

  relationDetail(scope: Scope, id: string) {
    this.assertTask(scope)
    if (this.version < 3) throw httpError(404, 'Relations are unavailable in this schema version')
    const row = this.database.one<RelationRow>(
      'SELECT * FROM relations WHERE id=? AND project=? AND task=?', id, scope.project, scope.task)
    if (!row) throw httpError(404, `Unknown relation in this task: ${id}`, 'unknown-relation')
    return this.relationView(scope, row)
  }

  // ------------------------------------------------------------------- rules
  private ruleScopes(project: string): string[] {
    return ['global', `project:${project}`]
  }

  private ruleActive(scope: { project: string }) {
    return this.database.all<{
      scope: string; id: string; parent: string | null; body: string; digest: string
      approver: string; approved_at: string
    }>(`SELECT r.scope,r.id,r.parent,r.body,r.digest,r.approver,r.approved_at
           FROM active_rules a JOIN rule_revisions r ON a.revision=r.id
          WHERE r.scope IN ('global',?) ORDER BY r.scope`, `project:${scope.project}`)
  }

  rules(scope: Scope) {
    this.assertTask(scope)
    const scopes = this.ruleScopes(scope.project)
    const active = this.ruleActive(scope)
    const proposals = this.database.all<RuleProposalRow>(
      `SELECT p.id,p.scope,p.expected,p.body,p.digest,p.source_session,p.created,
              rr.id AS revision_id,rr.approver,rr.approved_at
         FROM rule_proposals p LEFT JOIN rule_revisions rr ON rr.proposal=p.id
        WHERE p.scope IN ('global',?) ORDER BY p.created DESC,p.rowid DESC LIMIT ?`,
      `project:${scope.project}`, managementLimits.historyLimit)
    const history = this.database.all<RuleRevisionRow>(
      `SELECT r.id,r.scope,r.parent,r.body,r.digest,r.approver,r.approved_at,r.proposal,
              p.expected,p.created,p.source_session,
              CASE WHEN a.revision=r.id THEN 1 ELSE 0 END AS active
         FROM rule_revisions r JOIN rule_proposals p ON p.id=r.proposal
         LEFT JOIN active_rules a ON a.scope=r.scope
        WHERE r.scope IN ('global',?) ORDER BY r.approved_at DESC,r.rowid DESC LIMIT ?`,
      `project:${scope.project}`, managementLimits.historyLimit)
    return {
      project: scope.project,
      task: scope.task,
      scopes,
      approval: 'cli-only' as const,
      active,
      pending: proposals.filter(proposal => proposal.revision_id === null).map(proposal => ({
        proposalId: proposal.id, scope: proposal.scope, scopeKind: proposal.scope === 'global' ? 'global' : 'project',
        expected: proposal.expected, body: proposal.body, sha256: proposal.digest,
        sourceSession: proposal.source_session, created: proposal.created,
        approveCommand: `node "dist/admin.js" rule-approve ${proposal.id} ${proposal.digest}`,
        showCommand: `node "dist/admin.js" rule-show ${proposal.id}`,
        note: '规则审批只能在 CLI 执行；网页只显示正文、摘要和待执行命令。',
      })),
      proposals: proposals.map(proposal => ({
        proposalId: proposal.id, scope: proposal.scope, expected: proposal.expected,
        body: proposal.body, sha256: proposal.digest, sourceSession: proposal.source_session,
        created: proposal.created, approved: proposal.revision_id !== null,
        revisionId: proposal.revision_id, approver: proposal.approver, approvedAt: proposal.approved_at,
      })),
      history: history.map(row => ({
        revisionId: row.id, scope: row.scope, parent: row.parent, body: row.body,
        sha256: row.digest, approver: row.approver, approvedAt: row.approved_at,
        proposalId: row.proposal, expected: row.expected, proposedAt: row.created,
        active: row.active === 1,
      })),
      note: '审批通过率由 active_rules 决定；网页从不修改规则。',
    }
  }

  private allowedRuleScope(scope: Scope, ruleScope: string): boolean {
    return this.ruleScopes(scope.project).includes(ruleScope)
  }

  ruleDetail(scope: Scope, id: string) {
    this.assertTask(scope)
    const revision = this.database.one<RuleRevisionRow & { active: number; expected: string | null; created: string }>(
      `SELECT r.id,r.scope,r.parent,r.body,r.digest,r.approver,r.approved_at,r.proposal,
              p.expected,p.created,p.source_session,
              CASE WHEN a.revision=r.id THEN 1 ELSE 0 END AS active
         FROM rule_revisions r JOIN rule_proposals p ON p.id=r.proposal
         LEFT JOIN active_rules a ON a.scope=r.scope WHERE r.id=?`, id)
    if (revision !== undefined && this.allowedRuleScope(scope, revision.scope)) {
      return {
        kind: 'revision' as const, revisionId: revision.id, scope: revision.scope,
        scopeKind: revision.scope === 'global' ? 'global' : 'project',
        parent: revision.parent, body: revision.body, sha256: revision.digest,
        approver: revision.approver, approvedAt: revision.approved_at,
        proposalId: revision.proposal, expected: revision.expected,
        proposedAt: revision.created, active: revision.active === 1,
        approval: 'cli-only' as const,
        command: `node "dist/admin.js" rule-revision ${revision.id}`,
      }
    }
    const proposal = this.database.one<RuleProposalRow>(
      `SELECT p.id,p.scope,p.expected,p.body,p.digest,p.source_session,p.created,
              rr.id AS revision_id,rr.approver,rr.approved_at
         FROM rule_proposals p LEFT JOIN rule_revisions rr ON rr.proposal=p.id WHERE p.id=?`, id)
    if (proposal !== undefined && this.allowedRuleScope(scope, proposal.scope)) {
      return {
        kind: 'proposal' as const, proposalId: proposal.id, scope: proposal.scope,
        scopeKind: proposal.scope === 'global' ? 'global' : 'project',
        body: proposal.body, sha256: proposal.digest, expected: proposal.expected,
        sourceSession: proposal.source_session, created: proposal.created,
        approved: proposal.revision_id !== null, revisionId: proposal.revision_id,
        approver: proposal.approver, approvedAt: proposal.approved_at,
        approval: 'cli-only' as const,
        approveCommand: proposal.revision_id === null
          ? `node "dist/admin.js" rule-approve ${proposal.id} ${proposal.digest}` : null,
      }
    }
    throw httpError(404, `Unknown rule proposal or revision in this project: ${id}`, 'unknown-rule')
  }

  ruleDiff(scope: Scope, id: string, against: string) {
    this.assertTask(scope)
    const to = this.database.one<RuleRevisionRow>(
      `SELECT r.id,r.scope,r.parent,r.body,r.digest,r.approver,r.approved_at,r.proposal,
              p.expected,p.created,p.source_session
         FROM rule_revisions r JOIN rule_proposals p ON p.id=r.proposal WHERE r.id=?`, id)
    if (to === undefined || !this.allowedRuleScope(scope, to.scope)) {
      throw httpError(404, 'Unknown rule revision in this project', 'unknown-rule')
    }
    const parentId = against === '' || against === 'parent' ? to.parent : against
    let from: RuleRevisionRow | null = null
    if (parentId !== null && parentId !== '') {
      from = this.database.one<RuleRevisionRow>(
        `SELECT r.id,r.scope,r.parent,r.body,r.digest,r.approver,r.approved_at,r.proposal,
                p.expected,p.created,p.source_session
           FROM rule_revisions r JOIN rule_proposals p ON p.id=r.proposal WHERE r.id=?`, parentId) ?? null
      if (from === null) throw httpError(404, 'Unknown rule revision in this project', 'unknown-rule')
    }
    if (from !== null && from.scope !== to.scope) {
      throw httpError(400, 'Both rule revisions must share one scope')
    }
    const diff: LineDiff = diffLines(from?.body ?? '', to.body)
    return {
      scope: to.scope,
      from: from === undefined || from === null ? null
        : { revisionId: from.id, approver: from.approver, approvedAt: from.approved_at },
      to: { revisionId: to.id, approver: to.approver, approvedAt: to.approved_at },
      ...diff,
    }
  }

  // ------------------------------------------------------------------ writes
  /** Preflight shown before every write; never writes anything. */
  writeTarget(scope: Scope, parentId?: string) {
    const { project, task } = this.assertTask(scope)
    const writable = this.version === schemaVersion
    let parent: Record<string, unknown> | null = null
    if (parentId !== undefined && parentId !== '') {
      const row = this.requireResource(scope, parentId)
      const body = this.database.one<{ body: string }>(
        'SELECT body FROM resources WHERE id=? AND project=? AND (task IS NULL OR task=?)',
        parentId, scope.project, scope.task)?.body ?? ''
      const successor = this.resourcesV2
        ? this.database.one<{ id: string }>('SELECT id FROM resources WHERE parent=?', parentId)
        : undefined
      parent = {
        evidenceId: row.id,
        label: row.label,
        created: row.created,
        bytes: row.bytes,
        sha256: sha256(body),
        state: stateOf(row),
        withdrawnAt: row.withdrawn_at,
        withdrawnBy: row.withdrawn_by,
        parent: row.parent,
        hasSuccessor: successor !== undefined,
        successorId: successor?.id ?? null,
        version: this.resourceVersion(scope, row.id, row.parent),
      }
    }
    return {
      database: this.info.path,
      schemaVersion: this.version,
      requiredSchemaVersion: schemaVersion,
      writable,
      writableReason: writable ? null
        : `Writes require schema v${schemaVersion}; this database is v${this.version} and is never migrated by the management UI.`,
      project: { id: project.id, root: project.root },
      task: { id: task.id, currentRevision: task.current_revision },
      parent,
      approval: 'cli-only' as const,
    }
  }
}