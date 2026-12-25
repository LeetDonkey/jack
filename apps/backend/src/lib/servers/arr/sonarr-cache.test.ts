import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { SonarrServerConnector } from './sonarr'

const SONARR_URL = 'http://sonarr-cache.test:8989'

const counts = { series: 0, seriesByTvdb: 0, episodes: 0 }

function episode(id: number, seasonNumber: number, episodeNumber: number) {
  return {
    id,
    seriesId: 4,
    seasonNumber,
    episodeNumber,
    hasFile: true,
    episodeFile: { id: id + 100, path: `/tv/The Simpsons/S${seasonNumber}E${episodeNumber}.mkv`, size: 1000 },
  }
}

const server = setupServer(
  http.get(`${SONARR_URL}/api/v3/system/status`, () => HttpResponse.json({ appName: 'Sonarr', version: '4.0.0' })),
  http.get(`${SONARR_URL}/api/v3/series`, ({ request }) => {
    if (new URL(request.url).searchParams.has('tvdbId'))
      counts.seriesByTvdb++
    else
      counts.series++
    return HttpResponse.json([
      { id: 4, title: 'The Simpsons', tvdbId: 71663, statistics: { episodeFileCount: 2 } },
      { id: 5, title: 'Other', tvdbId: 1, statistics: { episodeFileCount: 0 } },
    ])
  }),
  http.get(`${SONARR_URL}/api/v3/episode`, () => {
    counts.episodes++
    return HttpResponse.json([episode(1, 1, 1), episode(2, 1, 2)])
  }),
)

beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }))
afterEach(() => {
  counts.series = 0
  counts.seriesByTvdb = 0
  counts.episodes = 0
})
afterAll(() => server.close())

function makeSonarr() {
  return new SonarrServerConnector({
    url: SONARR_URL,
    apiKey: 'a'.repeat(32),
    name: 'Sonarr',
    source: true,
    destination: true,
    autoregister: { enable: false, priority: 1 },
  })
}

describe('SonarrServerConnector search cache', () => {
  test('repeated tvdb searches read the series and episode lists once', async () => {
    const sonarr = makeSonarr()
    const first = await sonarr.searchByTvdbId('71663', 1, 2)
    const second = await sonarr.searchByTvdbId('71663', 1, 1)
    expect(first.map(r => r.episode)).toEqual([2])
    expect(second.map(r => r.episode)).toEqual([1])
    expect(counts.series).toBe(1)
    expect(counts.seriesByTvdb).toBe(0)
    expect(counts.episodes).toBe(1)
  })

  test('a tvdb id Sonarr doesn\'t have finds nothing without asking for episodes', async () => {
    const sonarr = makeSonarr()
    expect(await sonarr.searchByTvdbId('88091')).toEqual([])
    expect(counts.episodes).toBe(0)
  })
})
