import { describe, expect, test } from 'bun:test'
import { TtlCache } from './ttl-cache'

describe('TtlCache', () => {
  test('returns the cached value until the ttl runs out', async () => {
    let now = 0
    let loads = 0
    const cache = new TtlCache<string, number>(1000, () => now)
    const load = async () => ++loads
    expect(await cache.get('a', load)).toBe(1)
    now = 999
    expect(await cache.get('a', load)).toBe(1)
    now = 1000
    expect(await cache.get('a', load)).toBe(2)
  })

  test('concurrent callers share one load', async () => {
    let loads = 0
    let release!: (v: number) => void
    const cache = new TtlCache<string, number>(1000, () => 0)
    const load = () => {
      loads++
      return new Promise<number>((resolve) => {
        release = resolve
      })
    }
    const both = Promise.all([cache.get('a', load), cache.get('a', load)])
    release(7)
    expect(await both).toEqual([7, 7])
    expect(loads).toBe(1)
  })

  test('a failed load is not kept', async () => {
    let loads = 0
    const cache = new TtlCache<string, number>(1000, () => 0)
    const failing = async () => {
      loads++
      throw new Error('timeout')
    }
    const working = async () => {
      loads++
      return 3
    }
    await expect(cache.get('a', failing)).rejects.toThrow('timeout')
    expect(await cache.get('a', working)).toBe(3)
    expect(loads).toBe(2)
  })

  test('keys are cached separately', async () => {
    const cache = new TtlCache<number, string>(1000, () => 0)
    expect(await cache.get(1, async () => 'one')).toBe('one')
    expect(await cache.get(2, async () => 'two')).toBe('two')
  })
})
