import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { managementLimits } from './limits.js'

/** A launch token is generated per process unless the operator supplies one. */
export function createLaunchToken(): string {
  return randomBytes(32).toString('base64url')
}

export function validateLaunchToken(value: string): string {
  if (typeof value !== 'string'
    || Buffer.byteLength(value, 'utf8') < managementLimits.minimumTokenBytes
    || Buffer.byteLength(value, 'utf8') > managementLimits.maximumTokenBytes
    || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error(
      `Launch token must be ${managementLimits.minimumTokenBytes}–${managementLimits.maximumTokenBytes} base64url characters`)
  }
  return value
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** Constant-time comparison; a differing length never reaches timingSafeEqual. */
export function tokenMatches(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || provided.length > 512) return false
  return timingSafeEqual(digest(expected), digest(provided))
}

/** Only the loopback host on the actual listening port is accepted (DNS-rebinding guard). */
export function hostAllowed(header: string | undefined, port: number): boolean {
  if (typeof header !== 'string') return false
  const match = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/iu.exec(header.trim())
  if (match === null) return false
  const headerPort = match[2] === undefined ? 80 : Number(match[2])
  return headerPort === port
}

/** A browser Origin, when present, must be this exact loopback origin. */
export function originAllowed(header: string | undefined, port: number): boolean {
  if (header === undefined) return true
  const roots = ['127.0.0.1', 'localhost']
  const allowed = port === 80
    ? roots.flatMap(host => ['http://' + host, 'http://' + host + ':80'])
    : roots.map(host => 'http://' + host + ':' + port)
  return allowed.includes(header.trim().toLowerCase())
}

/**
 * A browser POST must present an Origin that exactly matches the request's
 * own Host (same loopback name and effective port). This is stricter than the
 * GET check: a missing Origin or a sibling loopback name is refused.
 */
export function postOriginAllowed(
  origin: string | undefined, host: string | undefined, port: number,
): boolean {
  if (typeof origin !== 'string' || !hostAllowed(host, port)) return false
  const match = /^(127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/iu.exec((host as string).trim())
  if (match === null) return false
  const hostName = match[1].toLowerCase()
  const hostPort = match[2] === undefined ? 80 : Number(match[2])
  const expected = hostPort === 80
    ? ['http://' + hostName, 'http://' + hostName + ':80']
    : ['http://' + hostName + ':' + hostPort]
  return expected.includes(origin.trim().toLowerCase())
}