/**
 * Explicit semantic retrieval support.
 *
 * Nothing here runs automatically: the host calls the embedding endpoint only
 * when an operator/agent explicitly indexes evidence or runs a semantic/hybrid
 * search. The default keyword path in MemoryStore.search is unchanged.
 */
export interface EmbeddingConfig {
  url: string
  model: string
  signature: string
  apiKey: string | null
  timeoutMs: number
  maxBatch: number
}

export interface EmbeddingResult {
  vectors: number[][]
  dimensions: number
  signature: string
}

export interface SemanticHit {
  evidenceId: string
  type: string
  score: number
  completeness: string
  title: string | null
}

const maxDimensions = 4096
const maxInputChars = 32_000

function integerEnvironment(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return value
}

/** Configuration is explicit; missing URL/model disables semantic features. */
export function embeddingConfig(environment: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const url = environment.SESSIONRECALL_EMBEDDING_URL?.trim() ?? ''
  const model = environment.SESSIONRECALL_EMBEDDING_MODEL?.trim() ?? ''
  if (url === '' || model === '') {
    throw new Error('Semantic retrieval is not configured: set SESSIONRECALL_EMBEDDING_URL and SESSIONRECALL_EMBEDDING_MODEL')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('SESSIONRECALL_EMBEDDING_URL must be an absolute HTTP(S) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('SESSIONRECALL_EMBEDDING_URL must use http or https')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('SESSIONRECALL_EMBEDDING_URL must not contain credentials')
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    || parsed.hostname === '::1' || parsed.hostname === '[::1]'
  if (!loopback && environment.SESSIONRECALL_EMBEDDING_ALLOW_REMOTE !== '1') {
    throw new Error('SESSIONRECALL_EMBEDDING_URL must be loopback by default; set SESSIONRECALL_EMBEDDING_ALLOW_REMOTE=1 to explicitly allow a remote endpoint')
  }
  const signature = environment.SESSIONRECALL_EMBEDDING_SIGNATURE?.trim()
    || `${model}@${parsed.origin}`
  const apiKey = environment.SESSIONRECALL_EMBEDDING_API_KEY?.trim() || null
  return {
    url: parsed.toString(), model, signature,
    apiKey,
    timeoutMs: integerEnvironment('SESSIONRECALL_EMBEDDING_TIMEOUT_MS', 15_000, 100, 120_000),
    maxBatch: integerEnvironment('SESSIONRECALL_EMBEDDING_BATCH', 16, 1, 64),
  }
}

/** OpenAI-compatible embeddings endpoint; the query/body is the only outbound data. */
export async function embedTexts(texts: readonly string[], config: EmbeddingConfig): Promise<EmbeddingResult> {
  if (texts.length === 0 || texts.length > config.maxBatch) {
    throw new Error(`Embedding batch must contain 1–${config.maxBatch} texts`)
  }
  for (const text of texts) {
    if (typeof text !== 'string' || text.trim() === '') throw new Error('Embedding input texts must be non-empty')
    if (text.length > maxInputChars) throw new Error(`Embedding input exceeds ${maxInputChars} characters`)
    if (text.includes('\0')) throw new Error('Embedding input cannot contain NUL')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey === null ? {} : { authorization: `Bearer ${config.apiKey}` }),
      },
      body: JSON.stringify({ model: config.model, input: texts }),
      signal: controller.signal,
      redirect: 'error',
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(`Embedding service returned HTTP ${response.status}${body === '' ? '' : ': ' + body.slice(0, 300)}`)
    }
    const payload = await response.json() as { data?: { embedding?: unknown; index?: unknown }[] }
    if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
      throw new Error('Embedding service returned an unexpected response shape')
    }
    const ordered: number[][] = new Array(texts.length)
    let dimensions: number | null = null
    for (const [position, entry] of payload.data.entries()) {
      const index = Number.isSafeInteger(entry?.index) ? entry.index as number : position
      if (index < 0 || index >= texts.length) throw new Error('Embedding service returned an invalid index')
      const vector = validateVector(entry?.embedding, `${config.model} embedding`)
      if (dimensions === null) dimensions = vector.length
      if (vector.length !== dimensions) throw new Error('Embedding service returned inconsistent dimensions')
      ordered[index] = vector
    }
    if (dimensions === null || ordered.some(vector => vector === undefined)) {
      throw new Error('Embedding service returned an incomplete batch')
    }
    return { vectors: ordered, dimensions, signature: config.signature }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Embedding service timed out after ${config.timeoutMs} ms`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export function validateVector(value: unknown, name = 'vector'): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxDimensions) {
    throw new Error(`${name} must be an array of 1–${maxDimensions} numbers`)
  }
  return value.map(entry => {
    if (typeof entry !== 'number' || !Number.isFinite(entry)) throw new Error(`${name} contains a non-finite value`)
    return entry
  })
}

export function vectorBlob(vector: readonly number[]): Uint8Array {
  const typed = Float32Array.from(vector)
  return new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
}

export function vectorFromBlob(value: unknown): number[] {
  const bytes = value instanceof Uint8Array ? value
    : value instanceof ArrayBuffer ? new Uint8Array(value)
      : null
  if (bytes === null || bytes.byteLength % 4 !== 0) throw new Error('Stored embedding vector is malformed')
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return [...new Float32Array(copy.buffer)]
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length === 0) return -1
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index++) {
    dot += left[index] * right[index]
    leftNorm += left[index] * left[index]
    rightNorm += right[index] * right[index]
  }
  if (leftNorm === 0 || rightNorm === 0) return -1
  return dot / Math.sqrt(leftNorm * rightNorm)
}