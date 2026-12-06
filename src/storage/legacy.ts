import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, linkSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canonical, identifier, normalizeResourceText, requiredText, sha256 } from '../core/model.js'
import { validateTutorialBody } from '../core/tutorial.js'
import { schemaVersion } from './schema.js'

export const legacyBatchFormat = 'sessionrecall-legacy-batch'
export const legacyBatchVersion = 1
export const legacyImportOperation = 'legacy-resource-import'

export const legacyLimits = {
  sources: 20,
  segments: 100,
  selectionBytes: 1024 * 1024,
  batchBytes: 2 * 1024 * 1024,
  sourceBytes: 128 * 1024 * 1024,
  sourceLines: 2_000_000,
  selectedBytes: 32 * 1024 * 1024,
  labelBytes: 240,
  previewChars: 160,
} as const

export interface LegacySegmentInput {
  startLine: number
  endLine: number
  label?: string
  eventStart?: number
  eventEnd?: number
}

export interface LegacySourceInput {
  path: string
  label: string
  session?: string
  segments: LegacySegmentInput[]
}

export interface LegacySelection {
  projectId: string
  taskId: string
  sources: LegacySourceInput[]
}

export interface LegacySegmentRecord {
  startLine: number
  endLine: number
  label: string
  bytes: number
  sha256: string
  startByte: number
  endByte: number
  eventStart: number | null
  eventEnd: number | null
  preview: { firstLine: string; lastLine: string; truncated: boolean }
  duplicateOf: string | null
}

export interface LegacySourceRecord {
  path: string
  label: string
  session: string | null
  sha256: string
  bytes: number
  lineCount: number
  bomStripped: boolean
  segments: LegacySegmentRecord[]
}

export interface LegacyBatch {
  format: typeof legacyBatchFormat
  version: number
  projectId: string
  taskId: string
  sources: LegacySourceRecord[]
  batchSha256: string
}

export interface LegacyImportItem {
  label: string
  body: string
  writer: string
  sourceSession: string | null
  sourceEvidenceId: string
  sourceSha256: string
  segmentSha256: string
  startLine: number
  endLine: number
  eventStart: number | null
  eventEnd: number | null
}

function objectValue(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Expected ${name} to be an object`)
  }
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], name: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`Unknown field in ${name}`)
}

function integerValue(value: unknown, name: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return value
}

function textValue(value: unknown, name: string, maximum = 256): string {
  return requiredText(value, name, maximum)
}

function previewText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > 1024) {
    throw new Error(`${name} must be at most 1024 UTF-8 bytes of text`)
  }
  return value
}

function optionalText(value: unknown, name: string, maximum = 256): string | null {
  return value === undefined || value === null ? null : textValue(value, name, maximum)
}

function hexDigest(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) throw new Error(`${name} must be a lowercase SHA-256 digest`)
  return value
}

function sha256Buffer(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function decodeUtf8(value: Buffer, name: string): string {
  try {
    // ignoreBOM keeps a U+FEFF inside a selected segment; only the file-leading
    // BOM is stripped explicitly in readSourceContent.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value)
  } catch {
    throw new Error(`${name} is not valid UTF-8`)
  }
}

export function parseLegacySelection(value: unknown): LegacySelection {
  const input = objectValue(value, 'legacy selection')
  exactKeys(input, ['projectId', 'taskId', 'sources'], 'legacy selection')
  const projectId = identifier(input.projectId, 'project ID')
  const taskId = identifier(input.taskId, 'task ID')
  if (!Array.isArray(input.sources) || input.sources.length === 0 || input.sources.length > legacyLimits.sources) {
    throw new Error(`A legacy selection needs 1–${legacyLimits.sources} sources`)
  }
  let totalSegments = 0
  const sources = input.sources.map((entry, sourceIndex) => {
    const source = objectValue(entry, `source ${sourceIndex + 1}`)
    exactKeys(source, ['path', 'label', 'session', 'segments'], `source ${sourceIndex + 1}`)
    const path = textValue(source.path, 'source path', 4096)
    if (!isAbsolute(path)) throw new Error('Legacy source paths must be absolute')
    const label = textValue(source.label, 'source label', legacyLimits.labelBytes)
    const session = optionalText(source.session, 'source session', 256)
    if (!Array.isArray(source.segments) || source.segments.length === 0) {
      throw new Error(`Source ${sourceIndex + 1} needs at least one segment`)
    }
    totalSegments += source.segments.length
    if (totalSegments > legacyLimits.segments) {
      throw new Error(`A legacy selection has at most ${legacyLimits.segments} segments`)
    }
    const segments = source.segments.map((segmentEntry, segmentIndex) => {
      const segment = objectValue(segmentEntry, `segment ${segmentIndex + 1}`)
      exactKeys(segment, ['startLine', 'endLine', 'label', 'eventStart', 'eventEnd'], `segment ${segmentIndex + 1}`)
      const startLine = integerValue(segment.startLine, 'startLine', 1)
      const endLine = integerValue(segment.endLine, 'endLine', startLine)
      const segmentLabel = optionalText(segment.label, 'segment label', legacyLimits.labelBytes)
      const hasEvents = segment.eventStart !== undefined || segment.eventEnd !== undefined
      if (hasEvents && (segment.eventStart === undefined || segment.eventEnd === undefined)) {
        throw new Error('eventStart and eventEnd must be provided together')
      }
      const eventStart = hasEvents ? integerValue(segment.eventStart, 'eventStart', 0) : null
      const eventEnd = hasEvents ? integerValue(segment.eventEnd, 'eventEnd', eventStart!) : null
      return {
        startLine, endLine,
        ...(segmentLabel === null ? {} : { label: segmentLabel }),
        ...(eventStart === null ? {} : { eventStart, eventEnd: eventEnd! }),
      }
    })
    return { path, label, ...(session === null ? {} : { session }), segments }
  })
  return { projectId, taskId, sources }
}

interface SourceContent {
  sha256: string
  bytes: number
  bomStripped: boolean
  content: Buffer
}

function readSourceContent(path: string): SourceContent {
  let stats
  try {
    stats = statSync(path)
  } catch {
    throw new Error(`Legacy source is unavailable: ${path}`)
  }
  if (!stats.isFile()) throw new Error(`Legacy source is not a regular file: ${path}`)
  if (stats.size > legacyLimits.sourceBytes) throw new Error(`Legacy source is too large: ${path}`)
  const raw = readFileSync(path)
  const bomStripped = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  const content = bomStripped ? raw.subarray(3) : raw
  if (!isUtf8(content)) throw new Error(`Legacy source ${path} is not valid UTF-8`)
  return { sha256: sha256Buffer(raw), bytes: raw.length, bomStripped, content }
}

interface LineTable { starts: number[]; ends: number[] }

function lineTable(content: Buffer): LineTable {
  const starts: number[] = []
  const ends: number[] = []
  let start = 0
  for (let index = 0; index < content.length; index++) {
    if (content[index] !== 0x0a) continue
    starts.push(start)
    ends.push(index > start && content[index - 1] === 0x0d ? index - 1 : index)
    if (starts.length > legacyLimits.sourceLines) {
      throw new Error(`Legacy source has more than ${legacyLimits.sourceLines} lines`)
    }
    start = index + 1
  }
  if (start < content.length) {
    starts.push(start)
    ends.push(content.length)
  }
  return { starts, ends }
}

function previewLine(line: string): { text: string; truncated: boolean } {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line
  let result = ''
  let count = 0
  for (const character of clean) {
    if (count === legacyLimits.previewChars) return { text: result + '…', truncated: true }
    result += character
    count++
  }
  return { text: result, truncated: false }
}

interface SegmentBody {
  body: string
  bytes: number
  sha256: string
  startByte: number
  endByte: number
  preview: { firstLine: string; lastLine: string; truncated: boolean }
}

interface SegmentBudget { used: number }

function extractSegment(
  content: Buffer, table: LineTable, startLine: number, endLine: number, budget: SegmentBudget,
): SegmentBody {
  if (startLine < 1 || endLine < startLine || endLine > table.starts.length) {
    throw new Error(`Segment lines ${startLine}-${endLine} are outside the source (${table.starts.length} lines)`)
  }
  const startByte = table.starts[startLine - 1]
  const endByte = table.ends[endLine - 1]
  const bytes = endByte - startByte
  if (budget.used + bytes > legacyLimits.selectedBytes) {
    throw new Error(`Selected text exceeds the ${legacyLimits.selectedBytes}-byte batch limit`)
  }
  const body = decodeUtf8(content.subarray(startByte, endByte), 'Selected segment')
  requiredText(body, 'legacy segment body', 16 * 1024 * 1024)
  validateTutorialBody(body)
  const firstBreak = body.indexOf('\n')
  const lastBreak = body.lastIndexOf('\n')
  const first = previewLine(firstBreak === -1 ? body : body.slice(0, firstBreak))
  const last = previewLine(lastBreak === -1 ? body : body.slice(lastBreak + 1))
  budget.used += bytes
  return {
    body, bytes, sha256: sha256Buffer(content.subarray(startByte, endByte)),
    startByte, endByte,
    preview: {
      firstLine: first.text, lastLine: last.text, truncated: first.truncated || last.truncated,
    },
  }
}

function resourceLabel(sourceLabel: string, startLine: number, endLine: number, custom: string | undefined): string {
  const base = `${sourceLabel} · L${startLine}-L${endLine}`
  return requiredText(custom === undefined ? base : `${base} · ${custom}`, 'resource label', legacyLimits.labelBytes)
}

interface LoadedSource { record: LegacySourceRecord; bodies: string[] }

function loadLegacySource(source: LegacySourceInput, budget: SegmentBudget): LoadedSource {
  const content = readSourceContent(source.path)
  const table = lineTable(content.content)
  const bodies: string[] = []
  const segments = source.segments.map(segment => {
    const extracted = extractSegment(content.content, table, segment.startLine, segment.endLine, budget)
    bodies.push(extracted.body)
    return {
      startLine: segment.startLine,
      endLine: segment.endLine,
      label: resourceLabel(source.label, segment.startLine, segment.endLine, segment.label),
      bytes: extracted.bytes,
      sha256: extracted.sha256,
      startByte: extracted.startByte,
      endByte: extracted.endByte,
      eventStart: segment.eventStart ?? null,
      eventEnd: segment.eventEnd ?? null,
      preview: extracted.preview,
      duplicateOf: null as string | null,
    }
  })
  return {
    record: {
      path: source.path,
      label: source.label,
      session: source.session ?? null,
      sha256: content.sha256,
      bytes: content.bytes,
      lineCount: table.starts.length,
      bomStripped: content.bomStripped,
      segments,
    },
    bodies,
  }
}

export function planLegacyBatch(
  selection: LegacySelection, lookup: { duplicate: (body: string) => string | undefined },
): LegacyBatch {
  const sources: LegacySourceRecord[] = []
  const budget: SegmentBudget = { used: 0 }
  for (const input of selection.sources) {
    const loaded = loadLegacySource(input, budget)
    loaded.record.segments.forEach((segment, index) => {
      segment.duplicateOf = lookup.duplicate(loaded.bodies[index]) ?? null
    })
    sources.push(loaded.record)
  }
  const batch: LegacyBatch = {
    format: legacyBatchFormat,
    version: legacyBatchVersion,
    projectId: selection.projectId,
    taskId: selection.taskId,
    sources,
    batchSha256: '',
  }
  batch.batchSha256 = legacyBatchDigest(batch)
  return batch
}

export function legacyBatchPayload(batch: LegacyBatch): Record<string, unknown> {
  return {
    format: batch.format,
    version: batch.version,
    projectId: batch.projectId,
    taskId: batch.taskId,
    sources: batch.sources.map(source => ({
      path: source.path,
      label: source.label,
      session: source.session,
      sha256: source.sha256,
      bytes: source.bytes,
      lineCount: source.lineCount,
      bomStripped: source.bomStripped,
      segments: source.segments.map(segment => ({
        startLine: segment.startLine,
        endLine: segment.endLine,
        label: segment.label,
        bytes: segment.bytes,
        sha256: segment.sha256,
        startByte: segment.startByte,
        endByte: segment.endByte,
        eventStart: segment.eventStart,
        eventEnd: segment.eventEnd,
        preview: {
          firstLine: segment.preview.firstLine,
          lastLine: segment.preview.lastLine,
          truncated: segment.preview.truncated,
        },
      })),
    })),
  }
}

export function legacyBatchDigest(batch: LegacyBatch): string {
  return sha256(canonical(legacyBatchPayload(batch)))
}

function parseBatchSegment(value: unknown): LegacySegmentRecord {
  const segment = objectValue(value, 'batch segment')
  exactKeys(segment, [
    'startLine', 'endLine', 'label', 'bytes', 'sha256', 'startByte', 'endByte',
    'eventStart', 'eventEnd', 'preview', 'duplicateOf',
  ], 'batch segment')
  const startLine = integerValue(segment.startLine, 'startLine', 1)
  const endLine = integerValue(segment.endLine, 'endLine', startLine)
  const label = textValue(segment.label, 'segment label', legacyLimits.labelBytes)
  const bytes = integerValue(segment.bytes, 'segment bytes', 1, 16 * 1024 * 1024)
  const digest = hexDigest(segment.sha256, 'segment sha256')
  const startByte = integerValue(segment.startByte, 'startByte', 0)
  const endByte = integerValue(segment.endByte, 'endByte', startByte)
  if (endByte - startByte !== bytes) throw new Error('Segment byte offsets do not match its byte length')
  const preview = objectValue(segment.preview, 'segment preview')
  exactKeys(preview, ['firstLine', 'lastLine', 'truncated'], 'segment preview')
  const firstLine = previewText(preview.firstLine, 'preview firstLine')
  const lastLine = previewText(preview.lastLine, 'preview lastLine')
  if (Array.from(firstLine).length > legacyLimits.previewChars + 1
      || Array.from(lastLine).length > legacyLimits.previewChars + 1) {
    throw new Error('Batch previews must stay bounded')
  }
  if (typeof preview.truncated !== 'boolean') throw new Error('preview truncated must be a boolean')
  const duplicateOf = segment.duplicateOf === null
    ? null : textValue(segment.duplicateOf, 'duplicateOf', 1024)
  const eventStart = segment.eventStart === null ? null : integerValue(segment.eventStart, 'eventStart', 0)
  const eventEnd = segment.eventEnd === null ? null : integerValue(segment.eventEnd, 'eventEnd', eventStart ?? 0)
  if ((eventStart === null) !== (eventEnd === null)) throw new Error('eventStart and eventEnd must be provided together')
  return {
    startLine, endLine, label, bytes, sha256: digest, startByte, endByte,
    eventStart, eventEnd,
    preview: { firstLine, lastLine, truncated: preview.truncated },
    duplicateOf,
  }
}

export function validateLegacyBatch(value: unknown): LegacyBatch {
  const input = objectValue(value, 'legacy batch')
  exactKeys(input, ['format', 'version', 'projectId', 'taskId', 'sources', 'batchSha256'], 'legacy batch')
  if (input.format !== legacyBatchFormat) throw new Error('Unsupported legacy batch format')
  if (input.version !== legacyBatchVersion) throw new Error('Unsupported legacy batch version')
  const projectId = identifier(input.projectId, 'project ID')
  const taskId = identifier(input.taskId, 'task ID')
  if (!Array.isArray(input.sources) || input.sources.length === 0 || input.sources.length > legacyLimits.sources) {
    throw new Error(`A legacy batch needs 1–${legacyLimits.sources} sources`)
  }
  let totalSegments = 0
  const sources = input.sources.map((entry, sourceIndex) => {
    const source = objectValue(entry, `batch source ${sourceIndex + 1}`)
    exactKeys(source, ['path', 'label', 'session', 'sha256', 'bytes', 'lineCount', 'bomStripped', 'segments'],
      `batch source ${sourceIndex + 1}`)
    const path = textValue(source.path, 'source path', 4096)
    if (!isAbsolute(path)) throw new Error('Legacy source paths must be absolute')
    const label = textValue(source.label, 'source label', legacyLimits.labelBytes)
    const session = optionalText(source.session, 'source session', 256)
    const sourceSha256 = hexDigest(source.sha256, 'source sha256')
    const bytes = integerValue(source.bytes, 'source bytes', 0, legacyLimits.sourceBytes)
    const lineCount = integerValue(source.lineCount, 'source lineCount', 0)
    if (typeof source.bomStripped !== 'boolean') throw new Error('source bomStripped must be a boolean')
    if (!Array.isArray(source.segments) || source.segments.length === 0) {
      throw new Error(`Batch source ${sourceIndex + 1} needs at least one segment`)
    }
    totalSegments += source.segments.length
    if (totalSegments > legacyLimits.segments) throw new Error(`A legacy batch has at most ${legacyLimits.segments} segments`)
    const segments = source.segments.map(parseBatchSegment)
    for (const segment of segments) {
      if (segment.endLine > lineCount) throw new Error(`Segment lines ${segment.startLine}-${segment.endLine} exceed the source`)
    }
    return {
      path, label, session, sha256: sourceSha256, bytes, lineCount,
      bomStripped: source.bomStripped, segments,
    }
  })
  const batch = {
    format: legacyBatchFormat, version: legacyBatchVersion, projectId, taskId, sources,
    batchSha256: hexDigest(input.batchSha256, 'batchSha256'),
  }
  if (legacyBatchDigest(batch) !== batch.batchSha256) throw new Error('Batch digest does not match its contents')
  return batch
}

function provenance(item: {
  sourceSha256: string; startLine: number; endLine: number; segmentSha256: string
  session: string | null; eventStart: number | null; eventEnd: number | null
}): string {
  return requiredText('legacy:' + item.sourceSha256
    + `:L${item.startLine}-L${item.endLine}:` + item.segmentSha256
    + (item.session === null ? '' : ':session=' + item.session)
    + (item.eventStart === null ? '' : `:event=${item.eventStart}-${item.eventEnd}`), 'source evidence ID', 1024)
}

export function verifyLegacyBatch(batch: LegacyBatch, writer: string): LegacyImportItem[] {
  const operator = requiredText(writer, 'resource writer', 240)
  const items: LegacyImportItem[] = []
  const budget: SegmentBudget = { used: 0 }
  for (const source of batch.sources) {
    const content = readSourceContent(source.path)
    if (content.sha256 !== source.sha256 || content.bytes !== source.bytes
        || content.bomStripped !== source.bomStripped) {
      throw new Error(`Legacy source changed since review: ${source.label}`)
    }
    const table = lineTable(content.content)
    if (table.starts.length !== source.lineCount) {
      throw new Error(`Legacy source line count changed since review: ${source.label}`)
    }
    for (const segment of source.segments) {
      const extracted = extractSegment(content.content, table, segment.startLine, segment.endLine, budget)
      if (extracted.bytes !== segment.bytes || extracted.sha256 !== segment.sha256
          || extracted.startByte !== segment.startByte || extracted.endByte !== segment.endByte) {
        throw new Error(`Legacy segment changed since review: ${segment.label}`)
      }
      if (extracted.preview.firstLine !== segment.preview.firstLine
          || extracted.preview.lastLine !== segment.preview.lastLine
          || extracted.preview.truncated !== segment.preview.truncated) {
        throw new Error(`Legacy segment preview changed since review: ${segment.label}`)
      }
      items.push({
        label: segment.label,
        body: extracted.body,
        writer: operator,
        sourceSession: source.session,
        sourceEvidenceId: provenance({
          sourceSha256: source.sha256, startLine: segment.startLine, endLine: segment.endLine,
          segmentSha256: segment.sha256, session: source.session,
          eventStart: segment.eventStart, eventEnd: segment.eventEnd,
        }),
        sourceSha256: source.sha256,
        segmentSha256: segment.sha256,
        startLine: segment.startLine,
        endLine: segment.endLine,
        eventStart: segment.eventStart,
        eventEnd: segment.eventEnd,
      })
    }
  }
  return items
}

export function writeLegacyBatchFile(path: string, batch: LegacyBatch): void {
  const destination = resolve(path)
  const temporary = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.tmp`)
  writeFileSync(temporary, JSON.stringify(batch, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try {
    linkSync(temporary, destination)
  } catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') {
      throw new Error('Batch file already exists; choose a new path')
    }
    throw error
  } finally {
    unlinkSync(temporary)
  }
}

/** Read-only access to an existing store: never creates or migrates a database. */
export class LegacyReadStore {
  readonly directory: string
  readonly version: number
  private readonly database: DatabaseSync

  constructor(directory: string) {
    if (!isAbsolute(directory)) throw new Error('Legacy import storage must be an absolute path')
    const file = join(directory, 'memory.sqlite')
    if (!existsSync(file)) throw new Error('Target SessionRecall store does not exist')
    this.directory = directory
    this.database = new DatabaseSync(file, { readOnly: true })
    try {
      this.database.exec('PRAGMA busy_timeout=5000')
      const version = (this.database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      if (version < 1 || version > schemaVersion) {
        throw new Error(`Unsupported SessionRecall database version: ${version}`)
      }
      const tables = new Set((this.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
        .map(row => row.name))
      for (const required of ['projects', 'tasks', 'resources', 'receipts']) {
        if (!tables.has(required)) throw new Error(`Target store is missing the ${required} table`)
      }
      this.version = version
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  project(id: string): { id: string } | undefined {
    return this.database.prepare('SELECT id FROM projects WHERE id=?').get(id) as { id: string } | undefined
  }

  task(project: string, id: string): { id: string } | undefined {
    return this.database.prepare('SELECT id FROM tasks WHERE project=? AND id=?').get(project, id) as { id: string } | undefined
  }

  duplicate(project: string, task: string, body: string): string | undefined {
    const rows = this.version === 1
      ? this.database.prepare(
        'SELECT id,body FROM resources WHERE project=? AND (task IS NULL OR task=?) ORDER BY rowid',
      ).all(project, task) as { id: string; body: string }[]
      : this.database.prepare(
        `SELECT r.id,r.body FROM resources r
          WHERE r.project=? AND (r.task IS NULL OR r.task=?) AND r.withdrawn_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM resources c WHERE c.parent=r.id)
          ORDER BY r.rowid`,
      ).all(project, task) as { id: string; body: string }[]
    const normalized = normalizeResourceText(body)
    return rows.find(row => normalizeResourceText(row.body) === normalized)?.id
  }

  receipt(project: string, task: string, operation: string, requestId: string): { digest: string; result: string } | undefined {
    return this.database.prepare(
      'SELECT digest,result FROM receipts WHERE project=? AND task=? AND operation=? AND request_id=?',
    ).get(project, task, operation, requestId) as { digest: string; result: string } | undefined
  }

  close(): void {
    this.database.close()
  }
}

export function legacyReceiptDigest(batch: LegacyBatch): string {
  return sha256(canonical(legacyBatchPayload(batch)))
}