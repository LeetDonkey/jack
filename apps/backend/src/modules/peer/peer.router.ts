import type { AuthVariables } from '../../middleware/require-auth'
import type { TransfersService } from '../transfers/transfers.service'
import type { PeerController } from './peer.controller'
import type { PieceHasher } from './piece-hasher'
import { Buffer } from 'node:buffer'
import { Hono } from 'hono'
import { describeRoute, resolver, validator as zValidator } from 'hono-openapi'
import z from 'zod'
import { createFileStream } from './file-stream'

// Strip characters that could break out of the quoted filename or inject extra
// response headers (CR/LF/quote). The name comes from a trusted *arr basename, so
// this is defense-in-depth.
const UNSAFE_FILENAME_CHARS = /["\r\n]/g
function safeFilename(name: string): string {
  return name.replace(UNSAFE_FILENAME_CHARS, '')
}

// Seconds a peer is told to wait while a file's piece hashes are computed.
const PIECES_PENDING_RETRY_AFTER_S = 30

export function getPeerRouter(
  controller: PeerController,
  transfers?: Pick<TransfersService, 'monitor' | 'uploadLimiter' | 'uploadRefusal' | 'ledger' | 'history'>,
  pieceHasher?: Pick<PieceHasher, 'get'>,
) {
  const app = new Hono<{ Variables: AuthVariables }>()

  app.get('/items/:itemId/pieces', describeRoute({
    tags: ['Peer'],
    summary: 'Piece hashes of the release file',
    description: 'SHA-256 of every 16 MiB piece of the file, so a downloader can verify what it fetched and recognise the same file at another peer. Computed in the background on first request.',
    security: [{ 'X-Api-Key': [] }],
    responses: {
      200: { description: '`{ size, pieceBytes, algorithm: "sha256", hashes }` with `hashes` the base64 of the concatenated digests' },
      202: { description: 'Still hashing; retry after the Retry-After delay' },
      404: { description: 'No item with this id, its file is missing, or this jack does not hash files' },
    },
  }), async (c) => {
    const path = pieceHasher ? await controller.filePathFor(c.req.param('itemId')) : null
    const pieces = path ? await pieceHasher!.get(path).catch(() => null) : null
    if (!pieces)
      return c.json({ error: 'File not found' }, 404)
    if (pieces === 'pending')
      return c.json({ pending: true }, 202, { 'Retry-After': String(PIECES_PENDING_RETRY_AFTER_S) })
    return c.json({ size: pieces.size, pieceBytes: pieces.pieceBytes, algorithm: 'sha256', hashes: Buffer.from(pieces.hashes).toString('base64') })
  })

  app.get(
    '/search',
    describeRoute({
      tags: ['Peer'],
      summary: 'Search this library',
      description: 'Search the local Radarr/Sonarr libraries by external id. Only movies/episodes that have files are returned. Serves empty results when no local source is configured.',
      security: [{ 'X-Api-Key': [] }],
      responses: {
        200: {
          description: 'Matching releases, mirroring the *arr file metadata',
          content: { 'application/json': { schema: resolver(z.object({ items: z.array(z.record(z.string(), z.unknown())) })) } },
        },
      },
    }),
    zValidator('query', z.object({
      imdbId: z.string().optional(),
      tmdbId: z.string().optional(),
      tvdbId: z.string().optional(),
      season: z.coerce.number().int().optional(),
      episode: z.coerce.number().int().optional(),
      // ISO time: with no id, return only files added since then (the RSS feed).
      since: z.string().optional(),
    })),
    async (c) => {
      const params = c.req.valid('query')
      const results = await controller.search(params)
      return c.json({ items: results })
    },
  )

  app.get('/items/:itemId/subtitles', describeRoute({
    tags: ['Peer'],
    summary: 'Subtitle files of the release',
    description: 'The subtitle files the local Radarr/Sonarr lists as extra files of the release\'s video file (`.srt`, `.ass`, `.ssa`, `.sub`, `.idx`, `.sup`, `.vtt`, `.smi`, at most 64 MiB each). `suffix` is what follows the video\'s name without its extension, e.g. `.da.srt`; the downloader appends it to its own copy\'s name so Radarr/Sonarr import the file with the video.',
    security: [{ 'X-Api-Key': [] }],
    responses: {
      200: { description: '`{ items: [{ index, suffix, size }] }`, empty when the release has no subtitle files' },
      404: { description: 'No item with this id' },
    },
  }), async (c) => {
    const entries = await controller.subtitles(c.req.param('itemId'))
    if (!entries)
      return c.json({ error: 'Not found' }, 404)
    return c.json({ items: entries.map(({ index, suffix, size }) => ({ index, suffix, size })) })
  })

  app.get('/items/:itemId/subtitles/:index', describeRoute({
    tags: ['Peer'],
    summary: 'Download one subtitle file',
    description: 'The subtitle file with this `index` from the subtitles list. Subtitle files don\'t take an upload slot, but a pause of sharing and the friend\'s daily limit apply.',
    security: [{ 'X-Api-Key': [] }],
    responses: {
      200: { description: 'The file', content: { 'application/octet-stream': {} } },
      404: { description: 'No item with this id, or no subtitle file with this index' },
      429: { description: 'This friend\'s daily upload limit is reached' },
      503: { description: 'Sharing is paused' },
    },
  }), async (c) => {
    const apiKeyId = c.get('apiKeyId')
    const party = apiKeyId != null ? `key:${apiKeyId}` : undefined
    const refusal = transfers?.uploadRefusal(party, undefined, { ignoreSlots: true })
    if (refusal)
      return c.json({ error: refusal.message }, refusal.status, { 'Retry-After': String(refusal.retryAfterSeconds) })
    const index = Number(c.req.param('index'))
    const entries = Number.isSafeInteger(index) ? await controller.subtitles(c.req.param('itemId')) : null
    const entry = entries?.find(e => e.index === index)
    if (!entry)
      return c.json({ error: 'Not found' }, 404)
    const file = Bun.file(entry.path)
    if (!await file.exists())
      return c.json({ error: 'Not found' }, 404)
    // Small enough to send from memory, which works the same under node:http.
    const body = new Uint8Array(await file.arrayBuffer())
    transfers?.ledger?.add('out', party ?? 'master', c.get('apiKeyName') ?? 'unknown peer', body.byteLength)
    transfers?.history?.addExtra('upload', party ?? 'master', c.req.param('itemId'), body.byteLength)
    return new Response(body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.byteLength),
        'Content-Disposition': `attachment; filename="${safeFilename(entry.path.split('/').pop() ?? 'subtitle')}"`,
      },
    })
  })

  app.get('/items/:itemId', describeRoute({
    tags: ['Peer'],
    summary: 'Get release metadata',
    security: [{ 'X-Api-Key': [] }],
    responses: {
      200: { description: 'Release metadata for the item' },
      404: { description: 'No item with this id' },
    },
  }), async (c) => {
    const { itemId } = c.req.param()
    const item = await controller.getItem(itemId)
    if (!item) {
      return c.json({ error: 'Not found' }, 404)
    }
    return c.json(item)
  })

  app.get('/items/:itemId/file', describeRoute({
    tags: ['Peer'],
    summary: 'Stream the release file',
    description: 'Streams the file straight from disk at the path the local *arr reports. Supports HTTP Range requests for resumable transfers.',
    security: [{ 'X-Api-Key': [] }],
    responses: {
      200: { description: 'Full file stream', content: { 'application/octet-stream': {} } },
      206: { description: 'Partial content for a satisfiable Range request', content: { 'application/octet-stream': {} } },
      404: { description: 'No item with this id, or its file is missing on disk' },
      416: { description: 'Unsatisfiable Range request' },
      429: { description: 'This friend\'s daily upload limit is reached; retry after the Retry-After delay (local midnight)' },
      503: { description: 'Every upload slot (or every slot for this friend) is in use, or the owner paused sharing (`error: "Sharing is paused"`); retry after the Retry-After delay. While sharing is paused, the next Range window of an upload that was already running is still served.' },
    },
  }), async (c) => {
    // Limits are per friend: one api key is one friend. The master key has none.
    const apiKeyId = c.get('apiKeyId')
    const party = apiKeyId != null ? `key:${apiKeyId}` : undefined
    const label = c.get('apiKeyName') ?? 'unknown peer'
    const { itemId } = c.req.param()
    const range = c.req.header('Range')
    // A peer fetching in Range windows stays one transfer across its requests.
    const resumeKey = `${party ?? 'master'}:${itemId}`
    const refusal = transfers?.uploadRefusal(party, range ? resumeKey : undefined)
    if (refusal) {
      return c.json({ error: refusal.message }, refusal.status, {
        'Retry-After': String(refusal.retryAfterSeconds),
      })
    }

    const result = await controller.streamFile(itemId, range)

    if (!result) {
      return c.json({ error: 'File not found' }, 404)
    }

    if (result.type === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${result.totalSize}`,
          'Accept-Ranges': 'bytes',
        },
      })
    }

    // Track the upload and pace it through the shared upload limit. The transfer
    // ends when the stream completes, errors, or the peer disconnects.
    // Under node:http (Bun) a client that disconnects mid-stream neither cancels the
    // body nor aborts the request signal; only the request's 'close' tells, and
    // without it the upload keeps reading the file into nowhere and holds its slot.
    const disconnected = new AbortController()
    const env = c.env as { incoming?: { once: (event: string, fn: () => void) => void }, outgoing?: { writableFinished?: boolean } } | undefined
    env?.incoming?.once('close', () => {
      if (!env.outgoing?.writableFinished)
        disconnected.abort(new Error('Peer disconnected'))
    })
    const signal = AbortSignal.any([c.req.raw.signal, disconnected.signal])
    const upload = transfers?.monitor.start({
      direction: 'upload',
      peer: label,
      filename: result.filename,
      totalBytes: result.type === 'partial' ? result.totalSize : result.size,
      offsetBytes: result.type === 'partial' ? result.start : 0,
      party,
      resumeKey: result.type === 'partial' ? resumeKey : undefined,
      itemId,
    })
    const body = createFileStream(result.body, {
      onChunk: async (bytes) => {
        await transfers?.uploadLimiter.take(bytes, signal)
        upload?.add(bytes)
        transfers?.ledger?.add('out', party ?? 'master', label, bytes)
      },
      onEnd: () => upload?.end(),
      signal,
    })

    if (result.type === 'partial') {
      return new Response(body, {
        status: 206,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(result.size),
          'Content-Range': `bytes ${result.start}-${result.end}/${result.totalSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': `attachment; filename="${safeFilename(result.filename)}"`,
        },
      })
    }

    return new Response(body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(result.size),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `attachment; filename="${safeFilename(result.filename)}"`,
      },
    })
  })

  return app
}
