import { createHash } from 'node:crypto'

export const draftFields = ['objective', 'done', 'decisions', 'identifiers', 'next', 'lessons', 'gaps'] as const
export type Draft = Record<typeof draftFields[number], string> & { evidenceIds?: string[] }

export interface Binding {
  host: string
  session: string
  project: string
  task: string
}

export interface EventRecord {
  seq: number
  type: string
  time?: number
  data?: unknown
  sourceEventSeqs?: readonly number[]
}

export type ReadLayer = 'L0' | 'L1' | 'L2'

export interface Evidence {
  id: string
  type: string
  event: string
  original?: string
  completeness: 'inline' | 'external-original' | 'preview-only'
  searchable: string
  title?: string
  created?: string
  scope?: 'project' | 'task'
  parent?: string | null
  state?: 'active' | 'superseded' | 'withdrawn'
  withdrawnAt?: string | null
  withdrawnBy?: string | null
  writer?: string
  sourceSession?: string | null
  sourceEvidenceId?: string | null
  possibleDuplicateOf?: string | null
  legacy?: boolean
  derived?: boolean
  origin?: { host: string; session: string; seq: number; inherited: boolean }
}

/** Normalize resource text for duplicate hints without altering the stored body. */
export function normalizeResourceText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
}

export const readableTypes = new Set(['tool/call', 'tool/result', 'user/message', 'assistant/message'])

export function eventTypesForSourceType(sourceType?: string): string[] {
  if (sourceType === undefined) return [...readableTypes]
  if (sourceType === 'tool-result') return ['tool/result']
  if (sourceType === 'tool-call') return ['tool/call']
  if (sourceType === 'chat-message') return ['user/message', 'assistant/message']
  if (sourceType === 'resource' || sourceType === 'draft') return []
  throw new Error('Invalid source type')
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  })
}

export function requiredText(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value) > max || value.includes('\0')) {
    throw new Error(`${name} must be non-empty text of at most ${max} UTF-8 bytes`)
  }
  return value
}

export function identifier(value: unknown, name: string): string {
  const id = requiredText(value, name, 80)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error(`Invalid ${name}`)
  return id
}

export function evidenceIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('Expected at most 16 evidence IDs')
  return [...new Set(value.map(id => requiredText(id, 'evidence ID', 1024)))]
}

export function validateDraft(value: unknown): Draft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a draft object')
  const input = value as Record<string, unknown>
  const allowed: string[] = [...draftFields, 'evidenceIds']
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown draft field')
  const draft = Object.fromEntries(draftFields.map(key => {
    const field = input[key]
    if (typeof field !== 'string' || field.includes('\0')) throw new Error(`Draft field ${key} must be text`)
    return [key, field]
  })) as Draft
  requiredText(draft.objective, 'objective', 2500)
  requiredText(draft.next, 'next', 2500)
  if (Buffer.byteLength(canonical(draft)) > 6000) throw new Error('Draft exceeds 6000 UTF-8 bytes')
  if (input.evidenceIds !== undefined) draft.evidenceIds = evidenceIds(input.evidenceIds)
  return draft
}

export function eventId(host: string, session: string, seq: number): string {
  return 'event:' + Buffer.from(JSON.stringify([host, session, seq])).toString('base64url')
}

export function parseEventId(id: string): { host: string; session: string; seq: number } {
  const prefix = 'event:'
  if (!id.startsWith(prefix) || id.length > 1024) throw new Error('Invalid event evidence ID')
  const parts = JSON.parse(Buffer.from(id.slice(prefix.length), 'base64url').toString('utf8'))
  if (!Array.isArray(parts) || typeof parts[0] !== 'string' || typeof parts[1] !== 'string'
    || !Number.isSafeInteger(parts[2]) || parts[2] < 0 || id !== eventId(parts[0], parts[1], parts[2])) {
    throw new Error('Invalid event evidence ID')
  }
  return { host: parts[0], session: parts[1], seq: parts[2] }
}

function resourceBody(evidence: Evidence): string {
  const body = evidence.original ?? evidence.event
  if (typeof body !== 'string') throw new Error('The resource body is unavailable')
  return body
}

function takeChars(text: string, maximum: number): string {
  let result = ''
  let count = 0
  for (const character of text) {
    result += character
    if (++count >= maximum) break
  }
  return result
}

function resourceMeta(evidence: Evidence, body: string) {
  return {
    evidenceId: evidence.id, type: evidence.type, title: evidence.title, scope: evidence.scope,
    created: evidence.created, completeness: evidence.completeness,
    parent: evidence.parent, state: evidence.state,
    withdrawnAt: evidence.withdrawnAt, withdrawnBy: evidence.withdrawnBy,
    writer: evidence.writer, sourceSession: evidence.sourceSession,
    sourceEvidenceId: evidence.sourceEvidenceId, possibleDuplicateOf: evidence.possibleDuplicateOf,
    legacy: evidence.legacy || undefined,
    totalBytes: Buffer.byteLength(body), sha256: sha256(body), containsFullText: false,
  }
}

/** Extractive L0 preview: metadata plus at most 300 Unicode characters, never the full body. */
export function resourceSummary(evidence: Evidence) {
  const body = resourceBody(evidence)
  const preview = takeChars(body, 300)
  return {
    ...resourceMeta(evidence, body),
    layer: 'L0' as const,
    extraction: 'prefix' as const,
    preview,
    previewChars: Array.from(preview).length,
    previewTruncated: preview !== body,
  }
}

/** Bounded L1 outline: headings and a short extractive excerpt, never the full body. */
export function resourceOverview(evidence: Evidence) {
  const body = resourceBody(evidence)
  const allHeadings = [...body.matchAll(/^#{1,6}\s+\S[^\r\n]*/gmu)].map(match => match[0].trim())
  let headings = allHeadings.slice(0, 20).map(line => takeChars(line, 160))
  const excerptSource = takeChars(body, 8192)
  const paragraphs = excerptSource.split(/\r?\n\s*\r?\n/u).map(paragraph => paragraph.trim()).filter(Boolean)
  const fullExcerpt = paragraphs.slice(0, 2).join('\n\n')
  let excerpt = takeChars(fullExcerpt, 1200)
  let trimmed = body !== excerpt || allHeadings.length > headings.length
  const overview: Record<string, unknown> = {
    ...resourceMeta(evidence, body),
    layer: 'L1',
    headings,
    excerpt,
    truncated: trimmed,
  }
  while (Buffer.byteLength(JSON.stringify(overview)) > 2048) {
    if (excerpt !== '') excerpt = Array.from(excerpt).slice(0, Math.floor(Array.from(excerpt).length * 0.8)).join('')
    else if (headings.length > 0) headings = headings.slice(0, -1)
    else break
    trimmed = true
    overview.headings = headings
    overview.excerpt = excerpt
    overview.truncated = trimmed
  }
  return overview
}

export function pageEvidence(
  evidence: Evidence, offset = 0, requested?: 'event' | 'original', layer: ReadLayer = 'L2',
) {
  const view = requested ?? (evidence.original === undefined ? 'event' : 'original')
  const content = view === 'original' ? evidence.original : evidence.event
  if (content === undefined) throw new Error('The external original is unavailable. Use view "event" to read the stored record, which may be a preview.')
  const data = Buffer.from(content, 'utf8')
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > data.length
    || (offset < data.length && (data[offset] & 0xc0) === 0x80)) {
    throw new Error('The offset must be on a UTF-8 character boundary')
  }
  const meta = {
    evidenceId: evidence.id, type: evidence.type, title: evidence.title, scope: evidence.scope,
    created: evidence.created, parent: evidence.parent, state: evidence.state,
    withdrawnAt: evidence.withdrawnAt, withdrawnBy: evidence.withdrawnBy,
    writer: evidence.writer, sourceSession: evidence.sourceSession,
    sourceEvidenceId: evidence.sourceEvidenceId, possibleDuplicateOf: evidence.possibleDuplicateOf,
    legacy: evidence.legacy || undefined,
    origin: evidence.origin, completeness: evidence.completeness,
    derived: evidence.derived || undefined, layer,
    view, offset, totalBytes: data.length, sha256: sha256(content),
  }
  let end = Math.min(data.length, offset + 7600)
  while (end > offset) {
    while (end < data.length && (data[end] & 0xc0) === 0x80) end--
    const next = end < data.length ? end : null
    const page = {
      ...meta, end, next, hasMore: next !== null,
      containsFullText: offset === 0 && next === null,
      text: data.toString('utf8', offset, end),
    }
    if (Buffer.byteLength(JSON.stringify(page)) <= 8192) return page
    end = offset + Math.floor((end - offset) / 2)
  }
  return {
    ...meta, end: offset, next: null, hasMore: false,
    containsFullText: data.length === 0 && offset === 0, text: '',
  }
}
