import { draftFields, type Draft } from '../core/model.js'
import { managementLimits } from './limits.js'

export interface DiffPart {
  kind: 'equal' | 'insert' | 'delete'
  lines: string[]
}

export interface LineDiff {
  parts: DiffPart[]
  truncated: boolean
  identical: boolean
}

function split(text: string): string[] {
  if (text === '') return []
  return text.split('\n')
}

function join(lines: readonly string[]): string {
  return lines.join('\n')
}

/**
 * Line diff with a bounded LCS table. A huge pair of inputs falls back to a
 * whole-block replacement rather than allocating an unbounded matrix.
 */
export function diffLines(leftText: string, rightText: string): LineDiff {
  const left = split(leftText)
  const right = split(rightText)
  const prefixLimit = Math.min(left.length, right.length)
  let prefix = 0
  while (prefix < prefixLimit && left[prefix] === right[prefix]) prefix++
  let suffix = 0
  const suffixLimit = Math.min(left.length, right.length) - prefix
  while (suffix < suffixLimit && left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) suffix++

  const middleLeft = left.slice(prefix, left.length - suffix)
  const middleRight = right.slice(prefix, right.length - suffix)
  const parts: DiffPart[] = []
  if (prefix > 0) parts.push({ kind: 'equal', lines: left.slice(0, prefix) })

  let truncated = false
  const cells = (middleLeft.length + 1) * (middleRight.length + 1)
  if (middleLeft.length === 0) {
    if (middleRight.length > 0) parts.push({ kind: 'insert', lines: middleRight })
  } else if (middleRight.length === 0) {
    parts.push({ kind: 'delete', lines: middleLeft })
  } else if (middleLeft.length > managementLimits.diffMaximumLines
    || middleRight.length > managementLimits.diffMaximumLines
    || cells > managementLimits.diffMaximumCells) {
    parts.push({ kind: 'delete', lines: middleLeft })
    parts.push({ kind: 'insert', lines: middleRight })
    truncated = true
  } else {
    const width = middleRight.length + 1
    const table = new Int32Array((middleLeft.length + 1) * width)
    for (let i = middleLeft.length - 1; i >= 0; i--) {
      for (let j = middleRight.length - 1; j >= 0; j--) {
        table[i * width + j] = middleLeft[i] === middleRight[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < middleLeft.length || j < middleRight.length) {
      if (i < middleLeft.length && j < middleRight.length && middleLeft[i] === middleRight[j]) {
        const start = i
        while (i < middleLeft.length && j < middleRight.length && middleLeft[i] === middleRight[j]) { i++; j++ }
        parts.push({ kind: 'equal', lines: middleLeft.slice(start, i) })
      } else if (j < middleRight.length
        && (i >= middleLeft.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) {
        const start = j
        while (j < middleRight.length
          && (i >= middleLeft.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) j++
        parts.push({ kind: 'insert', lines: middleRight.slice(start, j) })
      } else {
        const start = i
        i++
        parts.push({ kind: 'delete', lines: middleLeft.slice(start, i) })
      }
    }
  }
  if (suffix > 0) parts.push({ kind: 'equal', lines: left.slice(left.length - suffix) })

  const merged: DiffPart[] = []
  for (const part of parts) {
    if (part.lines.length === 0) continue
    const previous = merged[merged.length - 1]
    if (previous !== undefined && previous.kind === part.kind) previous.lines.push(...part.lines)
    else merged.push({ kind: part.kind, lines: [...part.lines] })
  }
  let result = merged
  if (result.length > managementLimits.diffMaximumParts) {
    result = result.slice(0, managementLimits.diffMaximumParts)
    truncated = true
  }
  return {
    parts: result,
    truncated,
    identical: leftText === rightText,
  }
}

export interface DraftFieldDiff {
  field: string
  changed: boolean
  parts: DiffPart[]
  truncated: boolean
}

export interface DraftDiff {
  parsed: boolean
  fields: DraftFieldDiff[]
  evidenceIds: { added: string[]; removed: string[] }
  fallback?: LineDiff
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

/** Field-wise highlighted diff of two canonical draft revisions. */
export function draftDiff(fromBody: string, toBody: string): DraftDiff {
  const empty = (): Draft => Object.fromEntries(draftFields.map(field => [field, ''])) as Draft
  const from = fromBody === '' ? empty() : parseDraft(fromBody)
  const to = toBody === '' ? empty() : parseDraft(toBody)
  if (from === undefined || to === undefined) {
    return {
      parsed: false,
      fields: [],
      evidenceIds: { added: [], removed: [] },
      fallback: diffLines(fromBody, toBody),
    }
  }
  const fields = draftFields.map(field => {
    const changed = from[field] !== to[field]
    const diff = changed ? diffLines(from[field], to[field]) : { parts: [], truncated: false, identical: true }
    return { field, changed, parts: diff.parts, truncated: diff.truncated }
  })
  const fromIds = new Set(from.evidenceIds ?? [])
  const toIds = new Set(to.evidenceIds ?? [])
  return {
    parsed: true,
    fields,
    evidenceIds: {
      added: [...toIds].filter(id => !fromIds.has(id)),
      removed: [...fromIds].filter(id => !toIds.has(id)),
    },
  }
}

/** Reconstruct one side of a line diff for tests and CLI display. */
export function diffSide(parts: readonly DiffPart[], side: 'left' | 'right'): string {
  const lines: string[] = []
  for (const part of parts) {
    if (part.kind === 'equal' || (side === 'left' ? part.kind === 'delete' : part.kind === 'insert')) {
      lines.push(...part.lines)
    }
  }
  return join(lines)
}