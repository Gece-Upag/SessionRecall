import type { IncomingMessage, ServerResponse } from 'node:http'
import { httpError } from './errors.js'

export const contentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; "
  + "connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

export const apiContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"

function commonHeaders(): Record<string, string> {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body) + '\n'
  const buffer = Buffer.from(text, 'utf8')
  response.writeHead(status, {
    ...commonHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Security-Policy': apiContentSecurityPolicy,
    'Content-Length': String(buffer.length),
  })
  response.end(buffer)
}

export function sendHtml(response: ServerResponse, status: number, html: string): void {
  const buffer = Buffer.from(html, 'utf8')
  response.writeHead(status, {
    ...commonHeaders(),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': contentSecurityPolicy,
    'Content-Length': String(buffer.length),
  })
  response.end(buffer)
}

export function sendScript(response: ServerResponse, source: string): void {
  const buffer = Buffer.from(source, 'utf8')
  response.writeHead(200, {
    ...commonHeaders(),
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Security-Policy': apiContentSecurityPolicy,
    'Content-Length': String(buffer.length),
  })
  response.end(buffer)
}

export function sendStyle(response: ServerResponse, source: string): void {
  const buffer = Buffer.from(source, 'utf8')
  response.writeHead(200, {
    ...commonHeaders(),
    'Content-Type': 'text/css; charset=utf-8',
    'Content-Security-Policy': apiContentSecurityPolicy,
    'Content-Length': String(buffer.length),
  })
  response.end(buffer)
}

export function sendNoContent(response: ServerResponse): void {
  response.writeHead(204, commonHeaders())
  response.end()
}

export function sendError(response: ServerResponse, status: number, message: string, code: string): void {
  const payload = { error: { code, message } }
  if (response.headersSent) {
    response.end()
    return
  }
  sendJson(response, status, payload)
  if (status === 413) response.on('finish', () => response.destroy())
}

interface BodyOptions {
  maximumBytes: number
  request: IncomingMessage
}

/**
 * Read one JSON body with a hard byte budget. The stream is destroyed after
 * the limit so an oversized request cannot keep the process busy.
 */
export function readJsonBody(options: BodyOptions): Promise<unknown> {
  const { request, maximumBytes } = options
  const declared = request.headers['content-length']
  if (declared !== undefined) {
    const length = Number(declared)
    if (!Number.isSafeInteger(length) || length < 0) return Promise.reject(httpError(400, 'Invalid Content-Length'))
    if (length > maximumBytes) {
      request.destroy()
      return Promise.reject(httpError(413, `Request body exceeds ${maximumBytes} bytes`))
    }
  }
  const type = request.headers['content-type']
  if (typeof type !== 'string' || !/^application\/json(?:\s*;.*)?$/iu.test(type)) {
    return Promise.reject(httpError(415, 'Content-Type must be application/json'))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    request.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > maximumBytes) {
        request.destroy()
        fail(httpError(413, `Request body exceeds ${maximumBytes} bytes`))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        reject(httpError(400, 'A JSON body is required'))
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(httpError(400, 'Body must be valid JSON'))
      }
    })
    request.on('error', error => fail(error instanceof Error ? error : httpError(400, 'Request stream failed')))
    request.on('aborted', () => fail(httpError(400, 'Request was aborted')))
  })
}

/** Strict object shape for write bodies: unknown fields are a client bug. */
export function jsonObject(value: unknown, allowed: readonly string[], name: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, `${name} must be a JSON object`)
  }
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).filter(key => !allowed.includes(key))
  if (unknown.length > 0) throw httpError(400, `Unknown ${name} field: ${unknown.sort().join(', ')}`)
  return record
}

export function requiredJsonText(value: unknown, name: string, maximumBytes: number): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === ''
    || Buffer.byteLength(value, 'utf8') > maximumBytes) {
    throw httpError(400, `${name} must be non-empty text of at most ${maximumBytes} UTF-8 bytes`)
  }
  return value
}