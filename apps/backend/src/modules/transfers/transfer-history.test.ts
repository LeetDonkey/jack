import type { FinishedTransfer } from './transfer-monitor'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { TransferHistory } from './transfer-history'
import { TransferMonitor } from './transfer-monitor'

const at = (iso: string) => new Date(iso)

function finished(overrides: Partial<FinishedTransfer> = {}): FinishedTransfer {
  return {
    direction: 'upload',
    peer: 'Flemming',
    party: 'key:3',
    filename: 'Clayface (2026).mkv',
    itemId: 'radarr:movie:12',
    downloadId: null,
    startedAt: '2026-12-22T13:35:00.000Z',
    endedAt: '2026-12-22T13:52:00.000Z',
    movedBytes: 1000,
    totalBytes: 1000,
    completed: true,
    ...overrides,
  }
}

describe('TransferHistory', () => {
  test('records a finished transfer as one entry', () => {
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished())
    expect(history.list()).toMatchObject([{ direction: 'upload', peer: 'Flemming', party: 'key:3', filename: 'Clayface (2026).mkv', bytes: 1000, completed: true }])
  })

  test('a retry of the same file within the merge window continues the entry', () => {
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished({ endedAt: '2026-12-22T13:40:00.000Z', movedBytes: 400, completed: false }))
    history.record(finished({ startedAt: '2026-12-22T14:05:00.000Z', endedAt: '2026-12-22T14:20:00.000Z', movedBytes: 600 }))
    const entries = history.list()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ bytes: 1000, completed: true, startedAt: '2026-12-22T13:35:00.000Z', endedAt: '2026-12-22T14:20:00.000Z' })
  })

  test('the same file later, or for another friend, is a new entry', () => {
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished())
    history.record(finished({ startedAt: '2026-12-23T10:00:00.000Z', endedAt: '2026-12-23T10:20:00.000Z' }))
    history.record(finished({ party: 'key:2', peer: 'Nicklas' }))
    expect(history.list()).toHaveLength(3)
    expect(history.list({ party: 'key:3' })).toHaveLength(2)
  })

  test('subtitle bytes count on the video\'s entry', () => {
    const history = new TransferHistory(new Database(':memory:'), undefined, () => at('2026-12-22T13:53:00.000Z'))
    history.record(finished())
    history.addExtra('upload', 'key:3', 'radarr:movie:12', 50)
    history.addExtra('upload', 'key:3', 'radarr:movie:99', 50)
    expect(history.list()).toMatchObject([{ extraBytes: 50 }])
  })

  test('filters by direction and pages with before', () => {
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished({ itemId: 'a', endedAt: '2026-12-20T10:00:00.000Z', startedAt: '2026-12-20T09:00:00.000Z' }))
    history.record(finished({ itemId: 'b', endedAt: '2026-12-21T10:00:00.000Z', startedAt: '2026-12-21T09:00:00.000Z' }))
    history.record(finished({ direction: 'download', party: 'peer:7f', itemId: 'c' }))
    expect(history.list({ direction: 'upload' }).map(e => e.itemId)).toEqual(['b', 'a'])
    expect(history.list({ direction: 'upload', before: '2026-12-21T00:00:00.000Z' }).map(e => e.itemId)).toEqual(['a'])
    expect(history.list({ limit: 1 })).toHaveLength(1)
  })

  test('prunes entries older than the retention', () => {
    const history = new TransferHistory(new Database(':memory:'), () => 180, () => at('2026-12-25T00:00:00.000Z'))
    history.record(finished({ itemId: 'old', startedAt: '2026-06-01T09:00:00.000Z', endedAt: '2026-06-01T10:00:00.000Z' }))
    history.record(finished({ itemId: 'new' }))
    expect(history.prune()).toBe(1)
    expect(history.list().map(e => e.itemId)).toEqual(['new'])
  })

  test('ignores a transfer that moved nothing', () => {
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished({ movedBytes: 0 }))
    expect(history.list()).toEqual([])
  })
})

describe('TransferMonitor finished transfers', () => {
  const timers = { setInterval: () => 0 as any, clearInterval: () => {} }

  test('a transfer without resumeKey finishes when it ends', () => {
    const monitor = new TransferMonitor(timers, () => at('2026-12-22T13:40:00.000Z'))
    const seen: FinishedTransfer[] = []
    monitor.onFinished(t => seen.push(t))
    const upload = monitor.start({ direction: 'upload', peer: 'Flemming', party: 'key:3', filename: 'f.mkv', totalBytes: 10, itemId: 'i' })
    upload.add(10)
    upload.end()
    expect(seen).toMatchObject([{ peer: 'Flemming', party: 'key:3', itemId: 'i', movedBytes: 10, completed: true }])
  })

  test('Range windows of one file finish once, with every window\'s bytes', () => {
    let now = Date.parse('2026-12-22T13:40:00.000Z')
    const monitor = new TransferMonitor(timers, () => new Date(now))
    const seen: FinishedTransfer[] = []
    monitor.onFinished(t => seen.push(t))
    const first = monitor.start({ direction: 'upload', peer: 'F', party: 'key:3', filename: 'f.mkv', totalBytes: 20, offsetBytes: 0, resumeKey: 'key:3:i' })
    first.add(10)
    first.end()
    now += 1000
    const second = monitor.start({ direction: 'upload', peer: 'F', party: 'key:3', filename: 'f.mkv', totalBytes: 20, offsetBytes: 10, resumeKey: 'key:3:i' })
    second.add(10)
    second.end()
    expect(seen).toEqual([])
    now += 6000
    monitor.tick()
    expect(seen).toMatchObject([{ movedBytes: 20, completed: true }])
  })

  test('an interrupted transfer finishes incomplete', () => {
    const monitor = new TransferMonitor(timers, () => at('2026-12-22T13:40:00.000Z'))
    const seen: FinishedTransfer[] = []
    monitor.onFinished(t => seen.push(t))
    const upload = monitor.start({ direction: 'upload', peer: 'F', filename: 'f.mkv', totalBytes: 100 })
    upload.add(40)
    upload.end()
    expect(seen).toMatchObject([{ movedBytes: 40, completed: false }])
  })
})

describe('TransferHistory parties filter', () => {
  test('lists entries for any of several parties', () => {
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished({ party: 'key:3', itemId: 'a' }))
    history.record(finished({ party: 'peer:7f', direction: 'download', itemId: 'b' }))
    history.record(finished({ party: 'key:2', itemId: 'c' }))
    expect(history.list({ parties: ['key:3', 'peer:7f'] }).map(e => e.itemId).sort()).toEqual(['a', 'b'])
  })
})

describe('GET /transfers/history', () => {
  test('lists the history, filtered by direction and parties, and validates its query', async () => {
    const { TransfersService } = await import('./transfers.service')
    const { getTransfersRouter } = await import('./transfers.router')
    const history = new TransferHistory(new Database(':memory:'))
    history.record(finished({ party: 'key:3', itemId: 'a' }))
    history.record(finished({ party: 'peer:7f', direction: 'download', itemId: 'b' }))
    history.record(finished({ party: 'key:2', itemId: 'c' }))
    const service = new TransfersService(() => undefined, () => null, { history })
    const app = getTransfersRouter(service)

    const all = await (await app.request('/history')).json() as { entries: Array<{ itemId: string }> }
    expect(all.entries).toHaveLength(3)
    const flemming = await (await app.request('/history?party=key:3,peer:7f')).json() as { entries: Array<{ itemId: string }> }
    expect(flemming.entries.map(e => e.itemId).sort()).toEqual(['a', 'b'])
    const uploads = await (await app.request('/history?direction=upload&limit=1')).json() as { entries: unknown[] }
    expect(uploads.entries).toHaveLength(1)
    expect((await app.request('/history?limit=0')).status).toBe(400)
  })

  test('the route is absent without a history', async () => {
    const { TransfersService } = await import('./transfers.service')
    const { getTransfersRouter } = await import('./transfers.router')
    const app = getTransfersRouter(new TransfersService(() => undefined, () => null))
    expect((await app.request('/history')).status).toBe(404)
  })
})
