export const REDACTED = '[redacted]'

const SENSITIVE_FIELD_NAME = /(?:^|[-_.])(?:api[-_.]?key|authorization|cookie|password|secret|token)(?:$|[-_.])/i

// Keep a few chars on each end so a mis-pasted secret is still diagnosable
// (wrong value, swapped fields, stray whitespace) without revealing enough to
// be useful. Anything too short to mask meaningfully is hidden entirely.
const VISIBLE_EDGE = 4
const MIN_MASKABLE_LENGTH = VISIBLE_EDGE * 2 + 4

export function isSensitiveField(name: string) {
  return SENSITIVE_FIELD_NAME.test(name)
}

export function redactValue(value: string): string {
  if (value.length < MIN_MASKABLE_LENGTH) {
    return REDACTED
  }
  return `${value.slice(0, VISIBLE_EDGE)}…${value.slice(-VISIBLE_EDGE)}`
}

export function redactIfSensitive(key: string, value: string | string[]): string | string[] {
  if (!isSensitiveField(key)) {
    return value
  }
  return Array.isArray(value) ? value.map(redactValue) : redactValue(value)
}

export function redactRecord(record: Record<string, string | string[]>): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, redactIfSensitive(key, value)]),
  )
}

// Mask a value that lives under a sensitive key, whatever its shape: strings get
// the edge-preserving mask, arrays are masked element-wise, and anything else
// (numbers, nested objects) is hidden entirely since we can't safely show any of it.
function maskSensitiveValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactValue(value)
  }
  if (Array.isArray(value)) {
    return value.map(maskSensitiveValue)
  }
  if (value === null || value === undefined) {
    return value
  }
  return REDACTED
}

// Secrets passed as URL query parameters, e.g. `?apikey=...` in a Torznab URL.
const SECRET_QUERY_PARAM = /([?&](?:api[-_]?key|token|access[-_]?token|password)=)[^&#\s"']+/gi

export function redactSecretQueryParams(text: string): string {
  return text.replace(SECRET_QUERY_PARAM, `$1${REDACTED}`)
}

// An Error's message and stack are own non-enumerable properties, so walking it
// with Object.entries yields `{}` and the log line loses why something failed.
// Keep what pino's err serializer would show, with secrets in it scrubbed.
function redactError(err: Error, seen: Set<unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: err.name || err.constructor?.name || 'Error',
    message: redactSecretQueryParams(String(err.message ?? '')),
  }
  if (err.stack)
    out.stack = redactSecretQueryParams(err.stack)
  for (const [key, val] of Object.entries(err)) {
    if (key in out)
      continue
    out[key] = isSensitiveField(key) ? maskSensitiveValue(val) : redactNested(val, seen)
  }
  const cause = (err as { cause?: unknown }).cause
  if (cause !== undefined && !('cause' in out))
    out.cause = redactNested(cause, seen)
  return out
}

function redactNested(value: unknown, seen: Set<unknown>): unknown {
  if (typeof value === 'string')
    return redactSecretQueryParams(value)
  if (value === null || typeof value !== 'object')
    return value
  if (seen.has(value))
    return '[circular]'
  seen.add(value)
  try {
    if (value instanceof Error)
      return redactError(value, seen)
    if (Array.isArray(value))
      return value.map(item => redactNested(item, seen))
    return Object.fromEntries(
      Object.entries(value).map(([key, val]) => [
        key,
        isSensitiveField(key) ? maskSensitiveValue(val) : redactNested(val, seen),
      ]),
    )
  }
  finally {
    seen.delete(value)
  }
}

/**
 * Scrub a log record before it is written. Like redactObject, and Errors become
 * plain `{ type, message, stack, ... }` objects so a log line keeps why something
 * failed, with secrets in query strings scrubbed. Only for logs: HTTP error
 * bodies use redactObject, which must not expose stacks.
 */
export function redactLogRecord<T>(value: T): T {
  return redactNested(value, new Set()) as T
}

// Recursively redact sensitive fields anywhere in an arbitrary value, leaving the
// surrounding structure intact. Used for HTTP error bodies and span attributes.
export function redactObject<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => redactObject(item)) as T
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, val]) => [
        key,
        isSensitiveField(key) ? maskSensitiveValue(val) : redactObject(val),
      ]),
    ) as T
  }
  return value
}
