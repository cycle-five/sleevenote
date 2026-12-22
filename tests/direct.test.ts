import { describe, it, expect, beforeEach } from 'vitest'
import { readFile } from 'node:fs/promises'
import {
  createDirect,
  DirectAttemptError,
  EMBED_BASE,
  OUTAGE_COOLDOWN_MS,
  REFUSED_COOLDOWN_MS,
  nextDataFrom,
  sessionFrom,
  embedSaysUnavailable,
  type DirectOutcome,
  type HttpFetch,
  type HttpInit,
  type HttpResponse,
} from '../src/direct.js'
import { PATHFINDER_URL, normalizeAlbum, normalizePlaylist, normalizeTrack } from '../src/normalize.js'
import { DEFAULT_HASHES, notePathfinderRequest, resetLearnedHashes } from '../src/pathfinder-ops.js'
import type { Album, Playlist, Recorded } from '../src/types.js'

// The ids inside the browser-recorded fixtures. The direct path's answer is
// checked against what normalize makes of the browser's own capture: same
// queries, same shapes, so the same Track/Album/Playlist.
const TRACK = '0c6xIDDpzE81m2q797ordA' // tests/fixtures/track.json
const ALBUM = '6ymZBbRSmzAvoSGmwAFoxm' // tests/fixtures/album.json
const PLAYLIST = '37i9dQZF1DX4o1oenSJRJd' // tests/fixtures/playlist-large.json, 150 items

async function recorded(name: string): Promise<Recorded[]> {
  return JSON.parse(await readFile(`tests/fixtures/${name}.json`, 'utf8'))
}

function res(status: number, body: string, headers: Record<string, string> = {}): HttpResponse {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return { status, headers: { get: (n) => lower[n.toLowerCase()] ?? null }, text: async () => body }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => res(status, JSON.stringify(body), headers)

// A minimal embed page: the parts the direct path reads, in the place
// Spotify puts them.
function embedHtml(pageProps: unknown): string {
  const next = { props: { pageProps }, page: '/embed/[type]/[id]', buildId: 'x' }
  return `<!DOCTYPE html><html><head><title>Spotify Embed</title></head><body><div id="__next"></div>` +
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(next)}</script></body></html>`
}
let tokenSeq = 0
const embedPage = (expiresAt = 10_000_000) =>
  res(200, embedHtml({ state: { data: { entity: {} }, settings: { session: { accessToken: `anon-${++tokenSeq}`, accessTokenExpirationTimestampMs: expiresAt, isAnonymous: true } } } }))

type Call = { url: string; init: HttpInit; body: any }
type Handler = (body: any, call: Call, n: number) => HttpResponse | Promise<HttpResponse>

function harness(pathfinder: Handler, embed: (url: string) => HttpResponse = () => embedPage(), timeoutMs = 5000) {
  const calls: Call[] = []
  let clock = 1_000_000
  const fake: HttpFetch = async (url, init) => {
    const call = { url, init, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    if (url.startsWith(EMBED_BASE)) return embed(url)
    if (url === PATHFINDER_URL) return pathfinder(call.body, call, calls.length)
    throw new Error(`unexpected url ${url}`)
  }
  const client = createDirect({ timeoutMs }, { fetch: fake, now: () => clock })
  return {
    client,
    calls,
    embedCalls: () => calls.filter((c) => c.url.startsWith(EMBED_BASE)),
    queries: () => calls.filter((c) => c.url === PATHFINDER_URL),
    advance: (ms: number) => void (clock += ms),
  }
}

async function failure(p: Promise<unknown>): Promise<DirectAttemptError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(DirectAttemptError)
    return e as DirectAttemptError
  }
  throw new Error('expected a rejection')
}

// The entity-bearing pathfinder body from a browser capture.
async function entityBody(name: string, key: string, uri: string): Promise<unknown> {
  for (const r of await recorded(name)) {
    const v = (r.body as any)?.data?.[key]
    if (r.url === PATHFINDER_URL && v?.uri === uri) return r.body
  }
  throw new Error(`no ${key} ${uri} in ${name}`)
}

// Serves fetchPlaylist windows sliced from the browser's capture of the
// 150-item playlist: the entity with the first window, content alone after.
async function playlistServer() {
  const capture = await recorded('playlist-large')
  const pages = capture
    .map((r) => (r.body as any)?.data?.playlistV2)
    .filter((p) => p?.content?.pagingInfo)
  const entity = pages.find((p) => p.uri === `spotify:playlist:${PLAYLIST}`)
  const items: unknown[] = []
  for (const p of pages) p.content.items.forEach((it: unknown, i: number) => (items[p.content.pagingInfo.offset + i] = it))
  const total = entity.content.totalCount as number
  return (offset: number, limit: number) => {
    const content = { ...entity.content, totalCount: total, pagingInfo: { offset, limit }, items: items.slice(offset, offset + limit) }
    const v2 = offset === 0 ? { ...entity, content } : { __typename: 'Playlist', content }
    return { data: { playlistV2: v2 } }
  }
}

beforeEach(() => resetLearnedHashes())

describe('embed page parsing', () => {
  it('reads the anonymous session out of __NEXT_DATA__', () => {
    const next = nextDataFrom(embedHtml({ state: { settings: { session: { accessToken: 'abc', accessTokenExpirationTimestampMs: 42 } } } }))
    expect(next).not.toBeNull()
    expect(sessionFrom(next!)).toEqual({ token: 'abc', expiresAt: 42 })
  })

  it('finds no session in a page without one, and none at all in a page without __NEXT_DATA__', () => {
    expect(sessionFrom(nextDataFrom(embedHtml({ state: { settings: {} } }))!)).toBeNull()
    expect(nextDataFrom('<html><body>Just a moment...</body></html>')).toBeNull()
    expect(nextDataFrom('<script id="__NEXT_DATA__" type="application/json">{not json</script>')).toBeNull()
  })

  it('recognises an embed page that reports the entity unavailable', () => {
    expect(embedSaysUnavailable(nextDataFrom(embedHtml({ status: 404 }))!)).toBe(true)
    expect(embedSaysUnavailable(nextDataFrom(embedHtml({ state: {} }))!)).toBe(false)
  })
})

describe('direct path: serving', () => {
  it('serves a track: the same Track normalize makes of the browser capture', async () => {
    const body = await entityBody('track', 'trackUnion', `spotify:track:${TRACK}`)
    const h = harness(() => json(body))
    const track = await h.client.resolve('track', TRACK)
    expect(track).toEqual(normalizeTrack(await recorded('track'), TRACK))

    // The token came off this entity's own embed page, and the query is the
    // web player's: POST, bearer, persisted query.
    expect(h.embedCalls().map((c) => c.url)).toEqual([`${EMBED_BASE}/track/${TRACK}`])
    const q = h.queries()[0]!
    expect(q.init.method).toBe('POST')
    expect(q.init.headers?.['authorization']).toMatch(/^Bearer anon-\d+$/)
    expect(q.init.headers?.['app-platform']).toBe('WebPlayer')
    expect(q.body).toEqual({
      variables: { uri: `spotify:track:${TRACK}` },
      operationName: 'getTrack',
      extensions: { persistedQuery: { version: 1, sha256Hash: DEFAULT_HASHES['getTrack'] } },
    })
  })

  it('serves an album in one window', async () => {
    const body = await entityBody('album', 'albumUnion', `spotify:album:${ALBUM}`)
    const h = harness(() => json(body))
    const album = (await h.client.resolve('album', ALBUM)) as Album
    expect(album).toEqual(normalizeAlbum(await recorded('album'), ALBUM))
    expect(album.complete).toBe(true)
    expect(h.queries()).toHaveLength(1)
    expect(h.queries()[0]!.body.variables).toMatchObject({ uri: `spotify:album:${ALBUM}`, offset: 0, limit: 50 })
  })

  it('pages a playlist to the end and matches the browser listing item for item', async () => {
    const serve = await playlistServer()
    const h = harness((b) => json(serve(b.variables.offset, b.variables.limit)))
    const playlist = (await h.client.resolve('playlist', PLAYLIST)) as Playlist
    const viaBrowser = normalizePlaylist(await recorded('playlist-large'), PLAYLIST)!
    expect(playlist.complete).toBe(true)
    expect(playlist.declaredItems).toBe(150)
    expect(playlist.tracks.length + playlist.unresolvedItems).toBe(150)
    expect(playlist.tracks.map((t) => t.id)).toEqual(viaBrowser.tracks.map((t) => t.id))
    expect(h.queries().map((q) => q.body.variables.offset).sort((a: number, b: number) => a - b)).toEqual([0, 100])
  })

  it('reuses one token across lookups, and bootstraps again once it nears expiry', async () => {
    const body = await entityBody('track', 'trackUnion', `spotify:track:${TRACK}`)
    const h = harness(() => json(body), () => embedPage(1_000_000 + 120_000))
    await h.client.resolve('track', TRACK)
    await h.client.resolve('track', TRACK)
    expect(h.embedCalls()).toHaveLength(1)
    h.advance(61_000) // inside the 60s margin
    await h.client.resolve('track', TRACK)
    expect(h.embedCalls()).toHaveLength(2)
  })

  it('a 401 drops the token and bootstraps once more; a second 401 is forbidden', async () => {
    const body = await entityBody('track', 'trackUnion', `spotify:track:${TRACK}`)
    let n = 0
    const h = harness(() => (++n === 1 ? json({}, 401) : json(body)))
    await h.client.resolve('track', TRACK)
    expect(h.embedCalls()).toHaveLength(2)

    const h2 = harness(() => json({}, 401))
    const e = await failure(h2.client.resolve('track', TRACK))
    expect(e.outcome).toBe('forbidden')
    expect(h2.embedCalls()).toHaveLength(2)
  })
})

describe('direct path: giving way to the browser', () => {
  const cases: [string, () => ReturnType<typeof harness>, DirectOutcome][] = [
    ['embed page 404', () => harness(() => json({}), () => res(404, '')), 'not_found'],
    ['embed page reports the entity unavailable', () => harness(() => json({}), () => res(200, embedHtml({ status: 404 }))), 'not_found'],
    ['pathfinder says NotFound', () => harness(() => json({ data: { trackUnion: { __typename: 'NotFound', message: 'gone' } } })), 'not_found'],
    ['pathfinder union is null', () => harness(() => json({ data: { trackUnion: null } })), 'not_found'],
    ['pathfinder 500', () => harness(() => json({}, 500)), 'error'],
    ['pathfinder body is not JSON', () => harness(() => res(200, '<html>')), 'error'],
    ['nothing matches the track shape', () => harness(() => json({ data: { trackUnion: { __typename: 'Track', uri: 'spotify:track:other' } } })), 'error'],
  ]
  it.each(cases)('%s', async (_label, make, outcome) => {
    const e = await failure(make().client.resolve('track', TRACK))
    expect(e.outcome).toBe(outcome)
  })

  it('a page with no __NEXT_DATA__ is a block, and pauses the path', async () => {
    const h = harness(() => json({}), () => res(200, '<html><title>Just a moment...</title></html>'))
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('blocked')
    const before = h.calls.length
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
    expect(h.calls.length).toBe(before)
    h.advance(REFUSED_COOLDOWN_MS)
    await failure(h.client.resolve('track', TRACK))
    expect(h.calls.length).toBeGreaterThan(before)
  })

  it('a 403 on the embed page is a block', async () => {
    const h = harness(() => json({}), () => res(403, ''))
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('blocked')
  })

  it('a 429 pauses for Retry-After, clamped', async () => {
    const h = harness(() => json({}, 429, { 'Retry-After': '7' }))
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('rate_limited')
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
    h.advance(7_000)
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('rate_limited')
  })

  it('a network failure pauses the path for the outage cooldown', async () => {
    const h = harness(() => {
      throw new Error('ECONNRESET')
    })
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('error')
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
    h.advance(OUTAGE_COOLDOWN_MS)
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('error')
  })

  it('times out at its own deadline', async () => {
    const h = harness(() => new Promise<HttpResponse>(() => {}), undefined, 50)
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('timeout')
  })

  it('a stale hash stops asking until the browser teaches a new one', async () => {
    const body = await entityBody('track', 'trackUnion', `spotify:track:${TRACK}`)
    const fresh = 'f'.repeat(64)
    const h = harness((b) =>
      b.extensions.persistedQuery.sha256Hash === fresh ? json(body) : json({ errors: [{ message: 'PersistedQueryNotFound' }] }),
    )
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('stale_hash')
    const before = h.calls.length
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('stale_hash')
    expect(h.calls.length).toBe(before) // skipped without a request

    // What extract.ts does with every pathfinder request the page issues.
    notePathfinderRequest({ operationName: 'getTrack', variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash: fresh } } })
    expect((await h.client.resolve('track', TRACK)).id).toBe(TRACK)
  })

  it('a listing that declares nothing is empty, for the browser to judge', async () => {
    const h = harness(() => json({ data: { playlistV2: { __typename: 'Playlist', uri: `spotify:playlist:${PLAYLIST}`, name: 'x', content: { totalCount: 0, pagingInfo: { offset: 0, limit: 100 }, items: [] } } } }))
    expect((await failure(h.client.resolve('playlist', PLAYLIST))).outcome).toBe('empty')
  })

  it('a window that fails fails the attempt rather than serving a short listing', async () => {
    const serve = await playlistServer()
    const h = harness((b) => (b.variables.offset === 0 ? json(serve(0, b.variables.limit)) : json({}, 502)))
    expect((await failure(h.client.resolve('playlist', PLAYLIST))).outcome).toBe('error')
  })

  it('a window that comes back short is incomplete, never served', async () => {
    const serve = await playlistServer()
    const h = harness((b) => {
      const page = serve(b.variables.offset, b.variables.limit) as any
      if (b.variables.offset > 0) page.data.playlistV2.content.items = page.data.playlistV2.content.items.slice(0, 10)
      return json(page)
    })
    expect((await failure(h.client.resolve('playlist', PLAYLIST))).outcome).toBe('incomplete')
  })

  it('never puts the token in an error message', async () => {
    const h = harness(() => json({}, 401))
    const e = await failure(h.client.resolve('track', TRACK))
    expect(e.message).not.toMatch(/anon-\d+/)
  })
})
