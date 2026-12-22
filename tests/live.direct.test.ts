import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createPool } from '../src/browser.js'
import { loadConfig } from '../src/config.js'
import { extract } from '../src/extract.js'
import { createDirect, loadWreqFetch, type DirectClient } from '../src/direct.js'
import type { Album, Playlist } from '../src/types.js'

// Opt-in: compares what the direct path returns with what the browser
// returns for the same ids, against real Spotify. Never run by CI or the
// release gate. Needs wreq-js installed.
const ENABLED = process.env.SLEEVENOTE_LIVE === '1'

const cfg = loadConfig({ POOL_SIZE: '1', DIRECT_FETCH: 'on' })
const trackShape = (l: Album | Playlist) =>
  l.tracks.map((t) => [t.id, t.name, t.durationMs, t.url, t.artists.map((a) => a.id)])

describe.skipIf(!ENABLED)('live parity: the direct path against the browser', () => {
  let pool: Awaited<ReturnType<typeof createPool>>
  let direct: DirectClient
  beforeAll(async () => {
    const http = await loadWreqFetch(cfg.direct!.browserProfile)
    if (http === null) throw new Error('wreq-js is not installed')
    direct = createDirect(cfg.direct!, { fetch: http })
    pool = await createPool(cfg)
  }, 60_000)
  afterAll(async () => { await pool?.close() })

  it('track: identical', async () => {
    const id = '0c6xIDDpzE81m2q797ordA'
    expect(await direct.resolve('track', id)).toEqual(await extract('track', id, pool, cfg))
  }, 120_000)

  for (const [kind, id] of [
    ['album', '5s5svl5DzlSmEvkjuL8Upw'],
    ['playlist', '37i9dQZF1DX4o1oenSJRJd'], // editorial: the case the Web API cannot serve
    ['playlist', '3tlExkExp1aaYcU91Qhp79'],
  ] as const) {
    it(`${kind} ${id}: same listing, same order`, async () => {
      const viaDirect = (await direct.resolve(kind, id)) as Album | Playlist
      const viaBrowser = (await extract(kind, id, pool, cfg)) as Album | Playlist
      expect(viaDirect.name).toBe(viaBrowser.name)
      expect(viaDirect.declaredItems).toBe(viaBrowser.declaredItems)
      expect(viaDirect.unresolvedItems).toBe(viaBrowser.unresolvedItems)
      expect(viaDirect.complete).toBe(true)
      expect(trackShape(viaDirect)).toEqual(trackShape(viaBrowser))
    }, 180_000)
  }
})

if (!ENABLED) {
  console.log('SKIP live direct parity -- needs SLEEVENOTE_LIVE=1')
}
