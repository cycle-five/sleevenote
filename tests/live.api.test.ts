import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createPool } from '../src/browser.js'
import { loadConfig } from '../src/config.js'
import { extract } from '../src/extract.js'
import { ApiAttemptError, createSpotifyApi, type SpotifyApi } from '../src/spotify-api.js'
import type { Album, Playlist } from '../src/types.js'

// Opt-in, and needs a real key: compares what the Web API returns with what
// the browser returns for the same ids. Never run by CI or the release gate
// (`test:live` names live.smoke.test.ts only). Reads the key from the
// environment and never prints it.
const ENABLED =
  process.env.SLEEVENOTE_LIVE === '1' &&
  !!process.env.SPOTIFY_CLIENT_ID &&
  !!process.env.SPOTIFY_CLIENT_SECRET

const cfg = loadConfig({ POOL_SIZE: '1' })

// What a consumer sees of a listing, in order. Positions matter, so this is a
// list rather than a set.
const trackShape = (l: Album | Playlist) =>
  l.tracks.map((t) => [t.id, t.name, t.durationMs, t.url, t.artists.map((a) => a.id)])

describe.skipIf(!ENABLED)('live parity: Spotify Web API against the browser', () => {
  let pool: Awaited<ReturnType<typeof createPool>>
  let api: SpotifyApi
  beforeAll(async () => {
    api = createSpotifyApi({
      clientId: process.env.SPOTIFY_CLIENT_ID!,
      clientSecret: process.env.SPOTIFY_CLIENT_SECRET!,
      timeoutMs: cfg.spotifyApi?.timeoutMs ?? 15_000,
    })
    pool = await createPool(cfg)
  }, 60_000)
  afterAll(async () => { await pool?.close() })

  it('track: identical', async () => {
    const id = '2h8wlptrZOjSnZQKoNnLge'
    const [viaApi, viaBrowser] = [await api.resolve('track', id), await extract('track', id, pool, cfg)]
    expect(viaApi).toEqual(viaBrowser)
  }, 120_000)

  for (const [kind, id] of [
    ['album', '5s5svl5DzlSmEvkjuL8Upw'],
    ['playlist', '3tlExkExp1aaYcU91Qhp79'],
  ] as const) {
    it(`${kind}: same listing, same order`, async () => {
      const viaApi = (await api.resolve(kind, id)) as Album | Playlist
      const viaBrowser = (await extract(kind, id, pool, cfg)) as Album | Playlist
      expect(viaApi.name).toBe(viaBrowser.name)
      expect(viaApi.declaredItems).toBe(viaBrowser.declaredItems)
      expect(viaApi.unresolvedItems).toBe(viaBrowser.unresolvedItems)
      expect(viaApi.complete).toBe(viaBrowser.complete)
      expect(trackShape(viaApi)).toEqual(trackShape(viaBrowser))
    }, 180_000)
  }

  // The case the browser exists for: Spotify-owned editorial playlists are
  // refused to this key. Any outcome counts; what matters is that it is an
  // ApiAttemptError the server can fall back from.
  it('an editorial playlist is refused as an ApiAttemptError', async () => {
    await expect(api.resolve('playlist', '37i9dQZF1DXcBWIGoYBM5M')).rejects.toBeInstanceOf(ApiAttemptError)
  }, 60_000)
})

if (!ENABLED) {
  console.log('SKIP live API parity -- needs SLEEVENOTE_LIVE=1, SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET')
}
