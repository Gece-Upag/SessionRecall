import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { canonical, eventId, readableTypes, sha256, type Binding, type Evidence, type EventRecord } from '../core/model.js'
import { startupSource } from './startup-hint.js'

const spillNotice = /(?:^|\n\n)\((?:Omitted \d+ bytes\.|More bytes were omitted\.)?(?: Omitted \d+ images\.)? Full formatted result stored at: ([^\r\n]+)\. Use read with offset\/limit, or grep this path to search within it\.\)$/u
const maxOriginalBytes = 16 * 1024 * 1024
const recallTools = new Set([
  'recall_status', 'recall_resume', 'recall_save', 'recall_handoff', 'recall_search',
  'recall_read', 'recall_resource_list', 'recall_resource_save', 'recall_propose_rule',
])

export function isRecallCall(event: EventRecord): boolean {
  const name = object(event.data)?.name
  return event.type === 'tool/call' && typeof name === 'string' && recallTools.has(name)
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function contentOf(event: EventRecord): string[] {
  const input = object(event.data)
  const content = object(input?.message)?.content ?? input?.content
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.flatMap(value => {
    const block = object(value)
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  })
}

function isStartupMessage(event: EventRecord): boolean {
  if (event.type !== 'user/message') return false
  const source = object(object(event.data)?.source)
  return source?.kind === startupSource
}

async function allowedSpill(root: string, sessionId: string, locator: string): Promise<string | undefined> {
  if (!isAbsolute(root) || !isAbsolute(locator) || !/^[0-9a-f]{12}-.+\.txt$/u.test(basename(locator))) return
  const directory = join(await realpath(root), 'session-' + sha256(sessionId).slice(0, 12))
  const parent = await realpath(dirname(locator))
  if (relative(directory, parent) !== '' || (await lstat(directory)).isSymbolicLink()) return
  const candidate = join(parent, basename(locator))
  const expected = await lstat(candidate)
  if (!expected.isFile() || expected.isSymbolicLink() || expected.size > maxOriginalBytes) return
  const file = await open(candidate, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
  try {
    const actual = await file.stat()
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size) return
    const bytes = Buffer.alloc(actual.size)
    const read = await file.read(bytes, 0, bytes.length, 0)
    if (read.bytesRead !== bytes.length) return
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } finally {
    await file.close()
  }
}

export async function eventEvidence(
  scope: Binding,
  event: EventRecord,
  inherited: boolean,
  spillRoot?: string,
  derived = false,
): Promise<Evidence> {
  const json = canonical(event)
  const text = contentOf(event).join('\n\n')
  const locator = event.type === 'tool/result' ? spillNotice.exec(text)?.[1] : undefined
  let original: string | undefined
  if (locator && spillRoot && !inherited && !derived) {
    // A notice is ordinary result text and never establishes filesystem authority.
    original = await allowedSpill(spillRoot, scope.session, locator).catch(() => undefined)
  }
  const startup = isStartupMessage(event)
  return {
    id: eventId(scope.host, scope.session, event.seq),
    type: event.type,
    event: json,
    original,
    completeness: locator ? (original === undefined ? 'preview-only' : 'external-original') : 'inline',
    searchable: readableTypes.has(event.type) && !derived && !startup ? (original ?? (text || json)) : '',
    derived: derived || startup,
    origin: { host: scope.host, session: scope.session, seq: event.seq, inherited },
  }
}
