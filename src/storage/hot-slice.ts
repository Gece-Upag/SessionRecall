import { sha256, type Binding, type Evidence } from '../core/model.js'
import { isTutorial } from '../core/tutorial.js'
import type { MemoryStore } from './store.js'

/**
 * Shared hot-slice and Gaps selection for both hosts.
 *
 * The hot slice is an excerpt view: it never claims to be the current
 * workspace, and every item keeps the evidence ID, a digest and an explicit
 * source (current draft, last handoff, or the handoff's archived tool events).
 * Only the last handoff may contribute fallback items, and only after the
 * explicit draft/handoff references have been considered.
 */

const hotSliceMaxItems = 3
const hotSliceMaxChars = 2000
const supplementMaxItems = 2

export interface HotSliceItem {
  evidenceId: string
  type: string
  completeness: Evidence['completeness']
  text: string
  omitted: boolean
  source: 'draft' | 'handoff' | 'archive'
  origin: {
    kind: 'draft' | 'handoff' | 'archive'
    evidenceId: string
    digest: string
    sessionId?: string
    seq?: number
  }
  textView: 'searchable-excerpt'
  originalAvailable: boolean
  historical: boolean
  context: 'next-gaps' | 'draft' | 'handoff' | 'archive'
  textOffset: 0
  textBytes: number
  totalBytes: number
}

export interface HotSliceStatus {
  requested: true
  state: 'empty' | 'partial' | 'ready'
  reason?: string
  included: number
  skipped: number
  action?: string
  supplemented?: number
  staleHandoff?: boolean
  note?: string
}

export interface HotSliceSelection { items: HotSliceItem[]; status: HotSliceStatus }

export interface GapCheckCandidate {
  evidenceId: string
  type: string
  title: string | null
  reason: 'explicit-evidence' | 'gap-reference' | 'search-match'
  read: {
    tool: 'recall_read'
    arguments: { evidenceId: string; layer?: 'L2'; view?: 'original' }
  }
  readCommand: string
}

export interface GapCheckItem {
  gap: string
  status: 'evidence' | 'no-hit'
  candidates: GapCheckCandidate[]
  requiresCurrentWorkspace: true
  action: string
  note: string
}

export interface GapChecks {
  requested: true
  revisionId: string | null
  status: 'ready' | 'no-draft' | 'no-gaps'
  items: GapCheckItem[]
  truncated: boolean
  note: string
}

function codePointExcerpt(text: string, maximum: number): string {
  let result = ''
  let count = 0
  for (const character of text) {
    if (count >= maximum) break
    result += character
    count++
  }
  return result
}

function focusTerms(next: string, gaps: string): string[] {
  const source = `${next}\n${gaps}`
  const terms = new Set<string>()
  for (const match of source.matchAll(/[A-Za-z][A-Za-z0-9_.:/-]{2,}|[\u3400-\u9fff]{2,}/gu)) {
    const term = match[0].toLowerCase()
    if (term.length > 40) continue
    terms.add(term)
    if (terms.size >= 8) break
  }
  return [...terms]
}

function gapTerms(gap: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'check', 'verify',
    'read', 'file', 'files', 'current', 'needs', 'need', 'should', 'must', '确认', '检查', '需要', '文件',
  ])
  const terms = new Set<string>()
  for (const match of gap.matchAll(/[A-Za-z][A-Za-z0-9_.:/-]{2,}|[\u3400-\u9fff]{2,}/gu)) {
    const term = match[0].toLowerCase()
    if (term.length > 40 || stop.has(term)) continue
    terms.add(term)
    if (terms.size >= 6) break
  }
  return [...terms]
}

function contains(text: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return false
  const lower = text.toLowerCase()
  return terms.some(term => lower.includes(term))
}

function eventDigest(store: MemoryStore, id: string): string | undefined {
  return store.one<{ digest: string }>('SELECT digest FROM events WHERE id=?', id)?.digest
}

function evidenceDigest(store: MemoryStore, evidence: Evidence): string {
  if (evidence.type === 'resource' || evidence.type === 'draft/revision') return sha256(evidence.event)
  return eventDigest(store, evidence.id) ?? sha256(evidence.event)
}

function errorLike(text: string): boolean {
  return /\b(error|exception|failed|failure|traceback|exit code|EADDRINUSE|ENOENT|permission denied)\b|错误|失败|报错/iu.test(text)
}

/**
 * Select the bounded hot slice. Explicit draft evidence is considered first;
 * the last successful handoff's archived tool calls/results supplement only
 * remaining slots. A newer draft than the handoff is reported as stale.
 */
export function selectHotSlice(
  store: MemoryStore, binding: Binding,
  state: ReturnType<MemoryStore['current']>,
  options: { maxItems?: number; maxChars?: number; supplement?: boolean } = {},
): HotSliceSelection {
  const maxItems = options.maxItems ?? hotSliceMaxItems
  const maxChars = options.maxChars ?? hotSliceMaxChars
  const supplementEnabled = options.supplement !== false
  const draftIds = state.taskDraft?.draft.evidenceIds ?? []
  const handoffIds = state.lastHandoff?.evidenceIds ?? []
  const refs = [...new Set([...draftIds, ...handoffIds])]
  const terms = focusTerms(state.taskDraft?.draft.next ?? '', state.taskDraft?.draft.gaps ?? '')
  const draftSet = new Set(draftIds)
  const handoffSet = new Set(handoffIds)
  // Resolve each reference once; group order is strict draft group first, then
  // handoff group, with Next/Gaps relevance sorting inside each group.
  const resolved = refs.map((id, index) => ({
    id, index, group: draftSet.has(id) ? 'draft' as const : handoffSet.has(id) ? 'handoff' as const : 'draft' as const,
    evidence: store.evidence(binding, id),
  }))
  const byRelevance = (left: typeof resolved[number], right: typeof resolved[number]) => {
    const leftPriority = contains(left.evidence?.searchable ?? '', terms) ? 0 : 1
    const rightPriority = contains(right.evidence?.searchable ?? '', terms) ? 0 : 1
    return leftPriority - rightPriority || left.index - right.index
  }
  const ordered = [
    ...resolved.filter(entry => entry.group === 'draft').sort(byRelevance),
    ...resolved.filter(entry => entry.group === 'handoff').sort(byRelevance),
  ]

  const items: HotSliceItem[] = []
  const included = new Set<string>()
  let remaining = maxChars
  let unavailable = 0
  let inactive = 0
  let preview = 0
  let tutorial = 0

  for (const { id, evidence, group } of ordered) {
    if (evidence === undefined || evidence.derived || evidence.searchable === '') {
      unavailable++
      continue
    }
    if (evidence.completeness === 'preview-only') {
      preview++
      continue
    }
    if (evidence.type === 'resource') {
      if (isTutorial(evidence.event)) {
        tutorial++
        continue
      }
      if (evidence.state !== 'active') {
        inactive++
        continue
      }
    }
    if (items.length >= maxItems || remaining <= 0) continue
    const text = codePointExcerpt(evidence.searchable, remaining)
    if (text === '') {
      unavailable++
      continue
    }
    const source = group
    items.push({
      evidenceId: id,
      type: evidence.type,
      completeness: evidence.completeness,
      text,
      omitted: text !== evidence.searchable,
      source,
      origin: {
        kind: source, evidenceId: id, digest: evidenceDigest(store, evidence),
        ...(evidence.origin === undefined ? {} : { sessionId: evidence.origin.session }),
        ...(evidence.origin === undefined ? {} : { seq: evidence.origin.seq }),
      },
      textView: 'searchable-excerpt',
      originalAvailable: evidence.type === 'resource' || evidence.type === 'draft/revision'
        || evidence.original !== undefined,
      historical: true,
      context: contains(evidence.searchable, terms)
        ? 'next-gaps' : source === 'draft' ? 'draft' : 'handoff',
      textOffset: 0,
      textBytes: Buffer.byteLength(text),
      totalBytes: Buffer.byteLength(evidence.searchable),
    })
    included.add(id)
    remaining -= Array.from(text).length
  }

  const explicitIncluded = items.length
  let supplemented = 0
  const supplementNoteParts: string[] = []
  const handoff = state.lastHandoff
  if (supplementEnabled && handoff !== null && items.length < maxItems && remaining > 0) {
    const owner = store.one<{ project: string; task: string }>(
      'SELECT project,task FROM bindings WHERE host=? AND session=?', handoff.hostStoreId, handoff.sourceSessionId)
    if (owner && owner.project === binding.project && owner.task === binding.task) {
      const rows = store.all<{
        id: string; type: string; seq: number; digest: string; completeness: Evidence['completeness']; searchable: string
      }>(`SELECT id,type,seq,digest,completeness,searchable FROM events
           WHERE host=? AND session=? AND seq<? AND type IN ('tool/call','tool/result')
             AND searchable<>'' AND completeness<>'preview-only'
           ORDER BY seq DESC LIMIT 50`,
      handoff.hostStoreId, handoff.sourceSessionId, handoff.archivedThroughSeqExclusive)
      const candidates = rows
        .filter(row => !refs.includes(row.id) && !included.has(row.id))
        .sort((left, right) => Number(errorLike(right.searchable)) - Number(errorLike(left.searchable))
          || right.seq - left.seq)
      for (const row of candidates) {
        if (supplemented >= supplementMaxItems || items.length >= maxItems || remaining <= 0) break
        const evidence = store.evidence(binding, row.id)
        if (!evidence || evidence.derived || evidence.completeness === 'preview-only') continue
        const text = codePointExcerpt(evidence.searchable, remaining)
        if (text === '') continue
        items.push({
          evidenceId: row.id,
          type: evidence.type,
          completeness: evidence.completeness,
          text,
          omitted: text !== evidence.searchable,
          source: 'archive',
          origin: {
            kind: 'archive', evidenceId: row.id, digest: row.digest,
            sessionId: handoff.sourceSessionId, seq: row.seq,
          },
          textView: 'searchable-excerpt',
          originalAvailable: evidence.original !== undefined,
          historical: true,
          context: 'archive',
          textOffset: 0,
          textBytes: Buffer.byteLength(text),
          totalBytes: Buffer.byteLength(evidence.searchable),
        })
        included.add(row.id)
        remaining -= Array.from(text).length
        supplemented++
      }
      if (supplemented > 0) {
        supplementNoteParts.push(
          `Supplemented ${supplemented} archived tool event(s) from the last handoff; they are historical excerpts, not current workspace state.`)
      }
    }
  }

  const skipped = refs.length - explicitIncluded
  let reason: string | undefined
  if (refs.length === 0) reason = 'no-evidence-ids'
  else if (explicitIncluded === 0) {
    reason = unavailable > 0 ? 'evidence-unavailable'
      : inactive > 0 ? 'evidence-inactive'
        : preview > 0 ? 'evidence-preview-only'
          : tutorial > 0 ? 'tutorial-reference-only' : 'budget-exhausted'
  } else if (skipped > 0) {
    reason = unavailable > 0 ? 'some-evidence-unavailable'
      : inactive > 0 ? 'some-evidence-inactive'
        : preview > 0 ? 'some-evidence-preview-only'
          : tutorial > 0 ? 'some-tutorial-reference-only' : 'budget-exhausted'
  }
  const action = reason === 'no-evidence-ids'
    ? 'Save evidenceIds in the draft or pass them to recall_handoff, then retry.'
    : reason === 'evidence-unavailable'
      ? 'Run recall_search or check the task binding; the referenced evidence is not archived for this task.'
      : reason === 'some-evidence-unavailable'
        ? 'Read the unavailable evidence directly or refresh the handoff archive, then retry.'
        : reason === 'evidence-inactive' || reason === 'some-evidence-inactive'
          ? 'The referenced resource is withdrawn or superseded; read the active version or update the draft reference.'
          : reason === 'evidence-preview-only' || reason === 'some-evidence-preview-only'
            ? 'Only a preview is archived; read the external original before relying on it.'
            : reason === 'tutorial-reference-only' || reason === 'some-tutorial-reference-only'
              ? 'Tutorials are reference material; read the tutorial by evidence ID with recall_read when the user asks.'
              : reason === 'budget-exhausted'
                ? 'Read the evidence IDs directly with recall_read; the hot-slice budget is full.'
                : undefined
  const notes = [...supplementNoteParts]
  if (state.handoffIsStale) notes.push('The current draft is newer than the last handoff; the handoff is historical only.')
  return {
    items,
    status: {
      requested: true,
      state: items.length === 0
        ? 'empty'
        : explicitIncluded === 0 || skipped > 0 ? 'partial' : 'ready',
      ...(reason === undefined ? {} : { reason }),
      included: items.length,
      skipped,
      ...(action === undefined ? {} : { action }),
      ...(supplemented === 0 ? {} : { supplemented }),
      ...(state.handoffIsStale ? { staleHandoff: true } : {}),
      ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
    },
  }
}

function gapCandidate(
  store: MemoryStore, binding: Binding, evidenceId: string,
  reason: GapCheckCandidate['reason'],
): GapCheckCandidate | undefined {
  const evidence = store.evidence(binding, evidenceId)
  if (!evidence || evidence.derived || evidence.completeness === 'preview-only') return undefined
  if (evidence.type === 'resource') {
    if (evidence.state !== 'active' || isTutorial(evidence.event)) return undefined
  }
  const args: GapCheckCandidate['read']['arguments'] = evidence.type === 'resource'
    ? { evidenceId, layer: 'L2' }
    : evidence.original !== undefined ? { evidenceId, view: 'original' } : { evidenceId }
  return {
    evidenceId,
    type: evidence.type,
    title: evidence.title ?? null,
    reason,
    read: { tool: 'recall_read', arguments: args },
    readCommand: `recall_read(${JSON.stringify(args)})`,
  }
}

/**
 * Parse the saved draft's Gaps into a bounded verification checklist. This is a
 * read-only hint list: it never reads workspace files and never claims a gap is
 * verified. Callers must inspect the current workspace before trusting any
 * historical evidence.
 */
export function buildGapChecks(
  store: MemoryStore, binding: Binding, state: ReturnType<MemoryStore['current']>,
): GapChecks {
  const note = 'Gap candidates are archived historical evidence. Read the actual current file or workspace before claiming verification; a saved summary cannot prove current state.'
  if (state.taskDraft === null) {
    return { requested: true, revisionId: null, status: 'no-draft', items: [], truncated: false, note }
  }
  const gapsText = state.taskDraft.draft.gaps ?? ''
  const parsed = gapsText.split(/\r?\n|[；;]/u)
    .map(line => line.trim().replace(/^[-*•]\s+|^\d+[.)]\s+/u, '').trim())
    .filter(line => line !== '')
  if (parsed.length === 0) {
    return { requested: true, revisionId: state.taskDraft.revisionId, status: 'no-gaps', items: [], truncated: false, note }
  }
  const truncated = parsed.length > 8
  const draftIds = state.taskDraft.draft.evidenceIds ?? []
  const currentRevisionId = 'revision:' + state.taskDraft.revisionId
  const items: GapCheckItem[] = parsed.slice(0, 8).map(gap => {
    const boundedGap = codePointExcerpt(gap, 500)
    const terms = gapTerms(boundedGap)
    const candidates: GapCheckCandidate[] = []
    const seen = new Set<string>()
    const add = (candidate: GapCheckCandidate | undefined) => {
      if (candidate === undefined || candidate.evidenceId === currentRevisionId || seen.has(candidate.evidenceId)
          || candidates.length >= 3) return
      seen.add(candidate.evidenceId)
      candidates.push(candidate)
    }
    for (const match of boundedGap.matchAll(/(?:resource|event|revision):[A-Za-z0-9_-]+/gu)) {
      add(gapCandidate(store, binding, match[0], 'gap-reference'))
    }
    for (const id of draftIds) {
      const evidence = store.evidence(binding, id)
      if (!evidence) continue
      if (terms.length === 0 || contains(evidence.searchable, terms)) {
        add(gapCandidate(store, binding, id, 'explicit-evidence'))
      }
    }
    for (const term of terms.slice(0, 3)) {
      if (candidates.length >= 3) break
      for (const hit of store.search(binding, term, 5)) {
        if (candidates.length >= 3) break
        if (hit.id === currentRevisionId) continue
        add(gapCandidate(store, binding, hit.id, 'search-match'))
      }
    }
    return {
      gap: boundedGap,
      status: candidates.length === 0 ? 'no-hit' : 'evidence',
      candidates,
      requiresCurrentWorkspace: true,
      action: candidates.length === 0
        ? 'No archived evidence matched. Inspect the current workspace or run recall_search with a narrower identifier.'
        : 'Read a candidate with recall_read, then inspect the actual current workspace/file and report any difference before treating it as current.',
      note,
    }
  })
  return {
    requested: true, revisionId: state.taskDraft.revisionId, status: 'ready',
    items, truncated, note,
  }
}