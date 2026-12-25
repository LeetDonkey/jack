import { describe, expect, test } from 'bun:test'
import { REDACTED, redactLogRecord, redactObject } from '../redact'

describe('redactObject', () => {
  test('masks string values under sensitive keys, keeping edges', () => {
    const result = redactObject({ authorization: 'Bearer super-secret-token-value' })
    expect(result.authorization).toBe('Bear…alue')
  })

  test('fully redacts sensitive strings too short to mask meaningfully', () => {
    expect(redactObject({ token: 'short' }).token).toBe(REDACTED)
  })

  test('leaves non-sensitive fields untouched', () => {
    const input = { userId: 42, action: 'login', nested: { count: 1 } }
    expect(redactObject(input)).toEqual(input)
  })

  test('recurses into nested objects and arrays', () => {
    const result = redactObject({
      request: {
        headers: { cookie: 'session=abcdefghijklmnop' },
        body: { ok: true },
      },
      items: [{ apiKey: 'abcdefghijklmnop' }, { id: 7 }],
    })
    expect(result).toEqual({
      request: {
        headers: { cookie: 'sess…mnop' },
        body: { ok: true },
      },
      items: [{ apiKey: 'abcd…mnop' }, { id: 7 }],
    })
  })

  test('hides non-string values under sensitive keys entirely', () => {
    expect(redactObject<Record<string, unknown>>({ password: { hash: 'x' } }).password).toBe(REDACTED)
    expect(redactObject<Record<string, unknown>>({ secret: 12345 }).secret).toBe(REDACTED)
  })

  test('masks each element of a sensitive array', () => {
    const result = redactObject({ token: ['abcdefghijklmnop', 'short'] })
    expect(result.token).toEqual(['abcd…mnop', REDACTED])
  })
})

describe('redactLogRecord with errors', () => {
  test('keeps an error\'s type, message and stack instead of turning it into {}', () => {
    const result = redactLogRecord({ err: new TypeError('fetch failed') }) as unknown as { err: Record<string, unknown> }
    expect(result.err.type).toBe('TypeError')
    expect(result.err.message).toBe('fetch failed')
    expect(String(result.err.stack)).toContain('fetch failed')
  })

  test('keeps extra fields and the cause, masking sensitive ones', () => {
    const cause = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })
    const err = Object.assign(new Error('Unable to connect', { cause }), { path: 'http://h/x', apiKey: 'abcdefghijklmnop' })
    const result = redactLogRecord({ err }) as unknown as { err: Record<string, any> }
    expect(result.err.path).toBe('http://h/x')
    expect(result.err.apiKey).toBe('abcd…mnop')
    expect(result.err.cause.message).toBe('ECONNREFUSED')
    expect(result.err.cause.code).toBe('ECONNREFUSED')
  })

  test('scrubs secrets passed as query parameters in an error\'s text', () => {
    const err = new Error('GET http://jackett:9117/api?apikey=5t09n0voheownf8k&t=search failed')
    const result = redactLogRecord({ err }) as unknown as { err: Record<string, unknown> }
    expect(result.err.message).toBe(`GET http://jackett:9117/api?apikey=${REDACTED}&t=search failed`)
  })

  test('survives an error that refers to itself', () => {
    const err = new Error('loop') as Error & { self?: unknown }
    err.self = err
    const result = redactLogRecord({ err }) as unknown as { err: Record<string, unknown> }
    expect(result.err.self).toBe('[circular]')
  })
})

describe('redactObject keeps errors as before', () => {
  test('an error passed to an HTTP body shows only its own enumerable fields, never a stack', () => {
    const err = Object.assign(new Error('boom'), { code: 'X' })
    const result = redactObject({ error: err }) as unknown as { error: Record<string, unknown> }
    expect(result.error).toEqual({ code: 'X' })
  })
})
