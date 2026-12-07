/**
 * Errors that already carry an HTTP status. The read and write layers throw
 * these so the router never has to guess between a client mistake and a bug.
 */
export interface HttpError extends Error {
  status: number
  code: string
}

export function httpError(status: number, message: string, code = 'request-failed'): HttpError {
  const error = new Error(message) as HttpError
  error.status = status
  error.code = code
  return error
}

export function isHttpError(value: unknown): value is HttpError {
  return value instanceof Error && typeof (value as { status?: unknown }).status === 'number'
}