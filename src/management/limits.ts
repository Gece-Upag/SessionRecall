/**
 * Explicit bounds for the local management server. Every request, page and
 * diff is capped here so no route can be turned into an unbounded read.
 */
export const managementLimits = {
  // A 16 MiB resource body can double when JSON-escaped; the store still
  // enforces its own 16 MiB body limit, so this is only a transport bound.
  maximumBodyBytes: 64 * 1024 * 1024,
  maximumUrlBytes: 8192,
  maximumHeaderCount: 64,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  maximumConcurrentRequests: 32,
  minimumTokenBytes: 32,
  maximumTokenBytes: 256,
  pageLimitDefault: 25,
  pageLimitMax: 200,
  searchLimitDefault: 20,
  searchLimitMax: 100,
  searchOffsetMax: 1000,
  bodyPageCharsDefault: 32_000,
  bodyPageCharsMax: 200_000,
  queryBytes: 1024,
  diffMaximumLines: 2_000,
  diffMaximumCells: 4_000_000,
  diffMaximumParts: 4_000,
  versionWalkLimit: 64,
  historyLimit: 200,
} as const

/** Parse a bounded non-negative integer query/route parameter. */
export function boundedInteger(
  value: string | null | undefined, name: string, fallback: number, minimum: number, maximum: number,
): number {
  if (value === null || value === undefined || value === '') return fallback
  if (!/^\d+$/u.test(value)) throw new Error(`${name} must be a non-negative integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return parsed
}

/** Query text is user input, never SQL. Only its size is enforced here. */
export function boundedQuery(value: string | null | undefined): string {
  if (value === null || value === undefined) return ''
  if (Buffer.byteLength(value, 'utf8') > managementLimits.queryBytes) {
    throw new Error(`query must be at most ${managementLimits.queryBytes} UTF-8 bytes`)
  }
  return value.trim()
}