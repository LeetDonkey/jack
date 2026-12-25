import type { Database } from 'bun:sqlite'
import type { FinishedTransfer, TransferDirection } from './transfer-monitor'

export interface TransferHistoryEntry {
  id: number
  direction: TransferDirection
  /** `key:<api key id>` for a friend downloading from us, `peer:<connector id>` for a friend we download from. */
  party: string
  /** The friend's name when the transfer ran. */
  peer: string
  filename: string
  itemId: string | null
  downloadId: number | null
  startedAt: string
  endedAt: string
  /** Bytes moved for the file itself, across retries that were merged into this entry. */
  bytes: number
  /** Subtitle files moved with it. */
  extraBytes: number
  totalBytes: number | null
  completed: boolean
}

export interface HistoryQuery {
  direction?: TransferDirection
  party?: string
  /** Any of these parties (combined with `party` when both are given). */
  parties?: string[]
  /** Entries that ended before this ISO time, for paging. */
  before?: string
  limit?: number
}

// Fork-only table, created outside the drizzle migrations like peer_traffic.
const CREATE = [
  `create table if not exists transfer_history (
    id integer primary key autoincrement,
    direction text not null check (direction in ('download', 'upload')),
    party text not null,
    peer text not null,
    filename text not null,
    item_id text,
    download_id integer,
    started_at text not null,
    ended_at text not null,
    bytes integer not null default 0,
    extra_bytes integer not null default 0,
    total_bytes integer,
    completed integer not null default 0
  )`,
  'create index if not exists transfer_history_ended on transfer_history (ended_at)',
  'create index if not exists transfer_history_party on transfer_history (party, ended_at)',
]

// A transfer of the same file with the same friend that starts within this long
// after the previous one ended continues that entry: a retry after a dropped
// connection, or a friend's jack repairing a piece, is not a second download.
export const MERGE_WINDOW_MS = 30 * 60_000
export const DEFAULT_RETENTION_DAYS = 180
const MAX_LIMIT = 500
const PRUNE_EVERY_MS = 6 * 3600_000

interface Row {
  id: number
  direction: TransferDirection
  party: string
  peer: string
  filename: string
  item_id: string | null
  download_id: number | null
  started_at: string
  ended_at: string
  bytes: number
  extra_bytes: number
  total_bytes: number | null
  completed: number
}

function toEntry(r: Row): TransferHistoryEntry {
  return {
    id: r.id,
    direction: r.direction,
    party: r.party,
    peer: r.peer,
    filename: r.filename,
    itemId: r.item_id,
    downloadId: r.download_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    bytes: r.bytes,
    extraBytes: r.extra_bytes,
    totalBytes: r.total_bytes,
    completed: r.completed === 1,
  }
}

/**
 * One row per file a friend downloaded from us or we downloaded from a friend.
 * Fed by TransferMonitor's finished transfers, which already join the Range
 * windows of one file into one transfer; retries within MERGE_WINDOW_MS join the
 * same row. Rows older than the retention are pruned.
 */
export class TransferHistory {
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly sqlite: Database,
    private readonly retentionDays: () => number = () => DEFAULT_RETENTION_DAYS,
    private readonly now: () => Date = () => new Date(),
  ) {
    for (const sql of CREATE)
      sqlite.exec(sql)
  }

  start(): void {
    this.prune()
    if (this.timer)
      return
    this.timer = setInterval(() => this.prune(), PRUNE_EVERY_MS)
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  stop(): void {
    if (this.timer)
      clearInterval(this.timer)
    this.timer = undefined
  }

  /** The row a transfer of this file with this party continues, if any. */
  private continued(direction: TransferDirection, party: string, itemId: string | undefined, filename: string, startedAt: string): Row | null {
    const since = new Date(Date.parse(startedAt) - MERGE_WINDOW_MS).toISOString()
    const sameFile = itemId ? 'item_id = ?' : 'item_id is null and filename = ?'
    return this.sqlite.query<Row, [string, string, string, string]>(
      `select * from transfer_history where direction = ? and party = ? and ${sameFile} and ended_at >= ? order by ended_at desc limit 1`,
    ).get(direction, party, itemId ?? filename, since)
  }

  record(t: FinishedTransfer): void {
    if (t.movedBytes <= 0)
      return
    const party = t.party ?? 'master'
    const row = this.continued(t.direction, party, t.itemId, t.filename, t.startedAt)
    if (row) {
      this.sqlite.query(
        `update transfer_history set ended_at = max(ended_at, ?), bytes = bytes + ?, total_bytes = coalesce(?, total_bytes),
          completed = max(completed, ?), peer = ?, download_id = coalesce(download_id, ?) where id = ?`,
      ).run(t.endedAt, t.movedBytes, t.totalBytes, t.completed ? 1 : 0, t.peer, t.downloadId, row.id)
      return
    }
    this.sqlite.query(
      `insert into transfer_history (direction, party, peer, filename, item_id, download_id, started_at, ended_at, bytes, total_bytes, completed)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(t.direction, party, t.peer, t.filename, t.itemId ?? null, t.downloadId, t.startedAt, t.endedAt, t.movedBytes, t.totalBytes, t.completed ? 1 : 0)
  }

  /**
   * Count subtitle bytes on the entry of the video they belong to (the latest one
   * for this item and party within the merge window). Without such an entry they
   * aren't recorded: subtitles follow a finished video.
   */
  addExtra(direction: TransferDirection, party: string, itemId: string, bytes: number): void {
    if (bytes <= 0)
      return
    const row = this.continued(direction, party, itemId, '', this.now().toISOString())
    if (row)
      this.sqlite.query('update transfer_history set extra_bytes = extra_bytes + ? where id = ?').run(bytes, row.id)
  }

  list(query: HistoryQuery = {}): TransferHistoryEntry[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (query.direction) {
      where.push('direction = ?')
      params.push(query.direction)
    }
    const parties = [...(query.party ? [query.party] : []), ...(query.parties ?? [])]
    if (parties.length) {
      where.push(`party in (${parties.map(() => '?').join(', ')})`)
      params.push(...parties)
    }
    if (query.before) {
      where.push('ended_at < ?')
      params.push(query.before)
    }
    const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? 50)), MAX_LIMIT)
    params.push(limit)
    const sql = `select * from transfer_history ${where.length ? `where ${where.join(' and ')}` : ''} order by ended_at desc, id desc limit ?`
    return this.sqlite.query<Row, Array<string | number>>(sql).all(...params).map(toEntry)
  }

  /** Delete entries that ended more than the retention ago. Returns how many. */
  prune(): number {
    const days = this.retentionDays()
    const cutoff = new Date(this.now().getTime() - days * 86_400_000).toISOString()
    return this.sqlite.query('delete from transfer_history where ended_at < ?').run(cutoff).changes
  }
}
