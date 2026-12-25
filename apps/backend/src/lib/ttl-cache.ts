/**
 * Remembers the result of an async load for `ttlMs`. Concurrent callers of a key
 * that is loading share the one request. A load that fails is not kept, so the
 * next caller tries again.
 */
export class TtlCache<K, V> {
  private readonly entries = new Map<K, { at: number, value: Promise<V> }>()

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get(key: K, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key)
    if (hit && this.now() - hit.at < this.ttlMs)
      return hit.value
    const value = load()
    const entry = { at: this.now(), value }
    this.entries.set(key, entry)
    value.catch(() => {
      if (this.entries.get(key) === entry)
        this.entries.delete(key)
    })
    return value
  }

  clear(): void {
    this.entries.clear()
  }
}
