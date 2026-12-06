import { canonical, requiredText, sha256 } from '../core/model.js'

/**
 * Relation proposals are extracted by the host AI and approved by an operator.
 * This module owns the bounded input contract and the review digests; SQLite
 * persistence and evidence verification live in the store.
 */
export const relationTypes = ['implements', 'derived_from', 'contradicts', 'related_to'] as const
export type RelationType = typeof relationTypes[number]

export const relationStatuses = ['pending', 'active', 'rejected', 'withdrawn'] as const
export type RelationStatus = typeof relationStatuses[number]

/** Symmetric edges normalize endpoint order so one pair cannot be stored twice. */
export const symmetricRelationTypes: ReadonlySet<RelationType> = new Set(['contradicts', 'related_to'])

export interface RelationScope { project: string; task: string }

export interface RelationCitation { evidenceId: string; quote: string }

export interface RelationProposal {
  source: string
  target: string
  type: RelationType
  reason: string
  citations: RelationCitation[]
}

export interface RelationSummaryInput {
  project: string
  task: string
  type: RelationType
  source: string
  target: string
  reason: string
  citations: RelationCitation[]
}

export interface RelationTarget { batchId?: string; ids?: string[] }

export const relationLimits = {
  proposalsPerRequest: 20,
  citationsPerRelation: 3,
  quoteBytes: 600,
  citationsBytes: 4096,
  reasonBytes: 2000,
  targetsPerAction: 50,
} as const

/** Lower rank = more explicit semantics; used for expansion ordering. */
export const relationTypeRank: Record<RelationType, number> = {
  implements: 0, derived_from: 1, contradicts: 2, related_to: 3,
}

export const expandLimits = {
  defaultDepth: 1,
  maxDepth: 2,
  defaultLimit: 5,
  maxLimit: 10,
  edgesPerNode: 20,
  maxEdges: 100,
  responseBytes: 8192,
} as const

export type ExpansionDirection = 'forward' | 'reverse'

export interface RelationHop {
  relationId: string
  type: RelationType
  direction: ExpansionDirection
  reason: string
  evidenceId: string
  /** Bounded supporting locations: the verified evidence ID and its exact quote. */
  refs: RelationCitation[]
}

export function normalizeRelationEndpoints(type: RelationType, source: string, target: string) {
  if (source === target) throw new Error('A relation cannot point to the same evidence')
  if (symmetricRelationTypes.has(type) && source > target) return { source: target, target: source }
  return { source, target }
}

function validateCitation(value: unknown): RelationCitation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a citation object')
  }
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => key !== 'evidenceId' && key !== 'quote')) {
    throw new Error('Unknown citation field')
  }
  return {
    evidenceId: requiredText(input.evidenceId, 'citation evidence ID', 1024),
    quote: requiredText(input.quote, 'citation quote', relationLimits.quoteBytes),
  }
}

/** Strict, self-contained validation of one AI proposal. */
export function validateRelationProposal(value: unknown): RelationProposal {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a relation proposal object')
  }
  const input = value as Record<string, unknown>
  const allowed = ['source', 'target', 'type', 'reason', 'citations']
  if (Object.keys(input).some(key => !allowed.includes(key))) {
    throw new Error('Unknown relation proposal field')
  }
  if (typeof input.type !== 'string' || !(relationTypes as readonly string[]).includes(input.type)) {
    throw new Error(`Relation type must be one of: ${relationTypes.join(', ')}`)
  }
  const type = input.type as RelationType
  const endpoints = normalizeRelationEndpoints(type,
    requiredText(input.source, 'relation endpoint', 1024),
    requiredText(input.target, 'relation endpoint', 1024))
  const reason = requiredText(input.reason, 'relation reason', relationLimits.reasonBytes)
  if (!Array.isArray(input.citations)
    || input.citations.length < 1 || input.citations.length > relationLimits.citationsPerRelation) {
    throw new Error(`A relation needs 1–${relationLimits.citationsPerRelation} citations`)
  }
  const citations = input.citations.map(validateCitation)
  const seen = new Set<string>()
  for (const citation of citations) {
    const key = citation.evidenceId + '\0' + citation.quote
    if (seen.has(key)) throw new Error('A relation repeats a citation')
    seen.add(key)
  }
  if (Buffer.byteLength(canonical(citations)) > relationLimits.citationsBytes) {
    throw new Error(`Relation citations exceed ${relationLimits.citationsBytes} UTF-8 bytes`)
  }
  if (type === 'contradicts') {
    for (const endpoint of [endpoints.source, endpoints.target]) {
      if (!citations.some(citation => citation.evidenceId === endpoint)) {
        throw new Error('A contradicts relation needs a citation from each endpoint')
      }
    }
  }
  return { source: endpoints.source, target: endpoints.target, type, reason, citations }
}

/**
 * Digest rechecked inside the approval transaction. It covers the reviewed
 * content only, so a changed row cannot be approved under an old review.
 */
export function relationSummary(value: RelationSummaryInput): string {
  return sha256(canonical({
    project: value.project, task: value.task, type: value.type,
    source: value.source, target: value.target, reason: value.reason, citations: value.citations,
  }))
}

/** Stable digest of the rows an operator reviewed together under one batch. */
export function batchSummary(rows: readonly { relationId: string; summary: string }[]): string {
  return sha256(canonical(rows.map(row => [row.relationId, row.summary])
    .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)))
}

/**
 * Digest of exactly what one review command showed: the selected target set
 * and the reviewed content of each row. Approval and rejection must present
 * this digest, so a replaced row or a different selection cannot be approved
 * under an older review.
 */
export function reviewDigest(input: {
  project: string
  task: string
  target: RelationTarget
  rows: readonly { relationId: string; summary: string }[]
}): string {
  const target = input.target.batchId !== undefined
    ? { batchId: input.target.batchId }
    : { ids: [...(input.target.ids ?? [])].sort() }
  return sha256(canonical({
    project: input.project,
    task: input.task,
    target,
    rows: input.rows.map(row => [row.relationId, row.summary])
      .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
  }))
}

/** Accepts `batch:<id>` or a comma-separated relation ID list. */
export function parseRelationTarget(text: string): RelationTarget {
  const value = requiredText(text, 'relation target', 8192)
  if (value.startsWith('batch:')) return { batchId: requiredText(value, 'batch ID', 200) }
  const ids = [...new Set(value.split(',').map(part => part.trim()).filter(Boolean))]
  if (ids.length === 0) throw new Error('Expected a batch ID or a comma-separated relation ID list')
  if (ids.length > relationLimits.targetsPerAction) {
    throw new Error(`At most ${relationLimits.targetsPerAction} relations can be changed at once`)
  }
  return { ids }
}