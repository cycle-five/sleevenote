import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import {
  createSpotifyApi,
  ApiAttemptError,
  API_MAX_PAGES,
  OUTAGE_COOLDOWN_MS,
  type ApiOutcome,
} from '../src/spotify-api.js'

const SECRET = 'test-secret'
const BASIC = Buffer.from(`test-id:${SECRET}`).toString('base64')
const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const API = 'https://api.spotify.com/v1'
const TRACK = '2h8wlptrZOjSnZQKoNnLge' // the id inside tests/fixtures/api/track.json

async function fixture(name: string): Promise<any> {
  return JSON.parse(await readFile(`tests/fixtures/api/${name}.json`, 'utf8'))
}

type Call = { url: string; init: RequestInit }
type Handler = (url: string, init: RequestInit, n: number) => Response | Promise<Response>

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers })
let tokenSeq = 0
const tokenRes = (expiresIn = 3600) => json({ access_token: `tok-${++tokenSeq}`, token_type: 'Bearer', expires_in: expiresIn })

// Answers the token endpoint itself; `api` answers everything else.
function harness(api: Handler, token: () => Response = () => tokenRes(), timeoutMs = 5000) {
  const calls: Call[] = []
  let clock = 1_000_000
  const fake = (async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    calls.push({ url, init })
    if (url === TOKEN_URL) return token()
    return api(url, init, calls.length)
  }) as typeof fetch
  const client = createSpotifyApi(
    { clientId: 'test-id', clientSecret: SECRET, timeoutMs },
    { fetch: fake, now: () => clock },
  )
  return {
    client,
    calls,
    tokenCalls: () => calls.filter((c) => c.url === TOKEN_URL),
    apiCalls: () => calls.filter((c) => c.url !== TOKEN_URL),
    advance: (ms: number) => void (clock += ms),
  }
}

async function failure(p: Promise<unknown>): Promise<ApiAttemptError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(ApiAttemptError)
    return e as ApiAttemptError
  }
  throw new Error('expected a rejection')
}

const apiTrack = (id: string) => ({
  type: 'track',
  id,
  name: `t${id}`,
  duration_ms: 1000,
  artists: [{ name: 'A', id: 'a1' }],
  album: { name: 'Al', id: 'al1', images: [] },
})
const entries = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({ is_local: false, item: apiTrack(`id${from + i}`) }))
const playlistBody = (total: number, embedded: number) => ({
  id: 'p1',
  name: 'P',
  owner: { display_name: 'O' },
  images: [],
  items: { items: entries(0, embedded), total },
})
const header = (c: Call, name: string) => (c.init.headers as Record<string, string>)[name]

describe('spotify-api', () => {
  it('resolves a track with one token request and one API request', async () => {
    const h = harness(async () => json(await fixture('track')))
    const got = await h.client.resolve('track', TRACK)
    expect(got.type).toBe('track')
    expect(h.tokenCalls()).toHaveLength(1)
    expect(h.apiCalls().map((c) => c.url)).toEqual([`${API}/tracks/${TRACK}`])
    expect(header(h.apiCalls()[0]!, 'Authorization')).toBe('Bearer tok-' + tokenSeq)
  })

  it('sends the client credentials as a Basic header and never in the URL', async () => {
    const h = harness(async () => json(await fixture('track')))
    await h.client.resolve('track', TRACK)
    const t = h.tokenCalls()[0]!
    expect(t.init.method).toBe('POST')
    expect(header(t, 'Authorization')).toBe(`Basic ${BASIC}`)
    expect(header(t, 'Content-Type')).toBe('application/x-www-form-urlencoded')
    expect(t.init.body).toBe('grant_type=client_credentials')
    for (const c of h.calls) {
      expect(c.url).not.toContain(SECRET)
      expect(c.url).not.toContain(BASIC)
    }
    expect(header(h.apiCalls()[0]!, 'Authorization')).not.toContain('Basic')
  })

  it('reuses the token across calls and fetches a new one 60 s before it expires', async () => {
    const h = harness(async () => json(await fixture('track')), () => tokenRes(3600))
    await h.client.resolve('track', TRACK)
    await h.client.resolve('track', TRACK)
    expect(h.tokenCalls()).toHaveLength(1)
    h.advance(3600_000 - 60_000 - 1)
    await h.client.resolve('track', TRACK)
    expect(h.tokenCalls()).toHaveLength(1)
    h.advance(1)
    await h.client.resolve('track', TRACK)
    expect(h.tokenCalls()).toHaveLength(2)
    const auths = h.apiCalls().map((c) => header(c, 'Authorization'))
    expect(auths[3]).not.toBe(auths[2])
  })

  it('shares one token request between concurrent first calls', async () => {
    const h = harness(async () => json(await fixture('track')))
    await Promise.all([h.client.resolve('track', TRACK), h.client.resolve('track', TRACK), h.client.resolve('track', TRACK)])
    expect(h.tokenCalls()).toHaveLength(1)
    expect(h.apiCalls()).toHaveLength(3)
  })

  it('pages an album: the embedded 50, then offset=50, and returns all 60 complete', async () => {
    const album = await fixture('album')
    const page2 = await fixture('album-tracks-page2')
    const h = harness((url) => (url.includes('/tracks?') ? json(page2) : json(album)))
    const got = await h.client.resolve('album', album.id)
    expect(h.apiCalls().map((c) => c.url)).toEqual([
      `${API}/albums/${album.id}`,
      `${API}/albums/${album.id}/tracks?limit=50&offset=50`,
    ])
    expect(got.type).toBe('album')
    expect((got as any).tracks).toHaveLength(60)
    expect((got as any).complete).toBe(true)
  })

  it('pages a playlist past the embedded first hundred, in offset order even when later pages answer first', async () => {
    const h = harness(async (url) => {
      if (url.endsWith('/playlists/p1')) return json(playlistBody(250, 100))
      if (url.includes('offset=100')) {
        await new Promise((r) => setTimeout(r, 30))
        return json({ items: entries(100, 100) })
      }
      return json({ items: entries(200, 50) })
    })
    const got = (await h.client.resolve('playlist', 'p1')) as any
    expect(h.apiCalls().map((c) => c.url)).toEqual([
      `${API}/playlists/p1`,
      `${API}/playlists/p1/items?limit=100&offset=100`,
      `${API}/playlists/p1/items?limit=100&offset=200`,
    ])
    expect(got.complete).toBe(true)
    expect(got.tracks.map((t: any) => t.id)).toEqual(Array.from({ length: 250 }, (_, i) => `id${i}`))
  })

  it('fetches no more than four pages at once', async () => {
    let inFlight = 0
    let peak = 0
    const h = harness(async (url) => {
      if (url.endsWith('/playlists/p1')) return json(playlistBody(1000, 100))
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 10))
      inFlight--
      const offset = Number(new URL(url).searchParams.get('offset'))
      return json({ items: entries(offset, 100) })
    })
    const got = (await h.client.resolve('playlist', 'p1')) as any
    expect(got.tracks).toHaveLength(1000)
    expect(peak).toBe(4)
    expect(h.apiCalls()).toHaveLength(10)
  })

  it('throws not_found on a 404 and carries the status', async () => {
    const h = harness(() => json({}, 404))
    const err = await failure(h.client.resolve('track', TRACK))
    expect(err.outcome).toBe('not_found')
    expect(err.status).toBe(404)
    expect(h.apiCalls()).toHaveLength(1)
  })

  it('retries once with a fresh token on a 401, and throws forbidden when the second is also 401', async () => {
    const seen: string[] = []
    const ok = harness(async (_u, init) => {
      seen.push((init.headers as any).Authorization)
      return seen.length === 1 ? json({}, 401) : json(await fixture('track'))
    })
    await ok.client.resolve('track', TRACK)
    expect(ok.tokenCalls()).toHaveLength(2)
    expect(ok.apiCalls()).toHaveLength(2)
    expect(seen[1]).not.toBe(seen[0])

    const bad = harness(() => json({}, 401))
    const err = await failure(bad.client.resolve('track', TRACK))
    expect(err.outcome).toBe('forbidden')
    expect(err.status).toBe(401)
    expect(bad.tokenCalls()).toHaveLength(2)
    expect(bad.apiCalls()).toHaveLength(2)
  })

  it('throws forbidden on a 403', async () => {
    const h = harness(() => json({}, 403))
    const err = await failure(h.client.resolve('playlist', 'p1'))
    expect(err.outcome).toBe('forbidden')
    expect(err.status).toBe(403)
    expect(h.apiCalls()).toHaveLength(1)
  })

  it('throws rate_limited on a 429 and then cooling_down without fetching until Retry-After has passed', async () => {
    const h = harness(() => json({}, 429, { 'Retry-After': '10' }))
    const err = await failure(h.client.resolve('track', TRACK))
    expect(err.outcome).toBe('rate_limited')
    expect(err.status).toBe(429)
    const before = h.calls.length
    h.advance(9_999)
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
    expect(h.calls.length).toBe(before)
    h.advance(1)
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('rate_limited')
    expect(h.calls.length).toBe(before + 1)
  })

  it('clamps a missing, junk or huge Retry-After to 30, 30 and 300 seconds', async () => {
    for (const [headers, seconds] of [
      [{}, 30],
      [{ 'Retry-After': 'soon' }, 30],
      [{ 'Retry-After': '99999' }, 300],
    ] as const) {
      const h = harness(() => json({}, 429, { ...headers }))
      await failure(h.client.resolve('track', TRACK))
      h.advance(seconds * 1000 - 1)
      expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
      h.advance(1)
      expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('rate_limited')
    }
  })

  it('throws forbidden when the token endpoint refuses the key, and does not ask again for 60 s', async () => {
    const h = harness(() => json({}), () => json({ error: 'invalid_client' }, 400))
    const err = await failure(h.client.resolve('track', TRACK))
    expect(err.outcome).toBe('forbidden')
    expect(err.status).toBe(400)
    expect(h.tokenCalls()).toHaveLength(1)
    expect(h.apiCalls()).toHaveLength(0)
    h.advance(59_999)
    expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
    expect(h.calls).toHaveLength(1)
    h.advance(1)
    await failure(h.client.resolve('track', TRACK))
    expect(h.tokenCalls()).toHaveLength(2)
  })

  it('throws incomplete when a page comes back short of the declared total', async () => {
    const h = harness(async (url) =>
      url.endsWith('/playlists/p1') ? json(playlistBody(250, 100)) : json({ items: entries(100, url.includes('offset=100') ? 100 : 10) }),
    )
    expect((await failure(h.client.resolve('playlist', 'p1'))).outcome).toBe('incomplete')
    expect(h.apiCalls()).toHaveLength(3)
  })

  it('throws incomplete without fetching pages when the listing needs more than API_MAX_PAGES', async () => {
    const total = API_MAX_PAGES * 100 + 1
    const h = harness(() => json(playlistBody(total, 100)))
    expect((await failure(h.client.resolve('playlist', 'p1'))).outcome).toBe('incomplete')
    expect(h.apiCalls()).toHaveLength(1)
    // exactly API_MAX_PAGES pages is still allowed
    const ok = harness((url) =>
      url.endsWith('/playlists/p1')
        ? json(playlistBody(API_MAX_PAGES * 100, 100))
        : json({ items: entries(Number(new URL(url).searchParams.get('offset')), 100) }),
    )
    expect(((await ok.client.resolve('playlist', 'p1')) as any).tracks).toHaveLength(API_MAX_PAGES * 100)
  })

  it('throws empty for a listing whose total is 0', async () => {
    const h = harness(() => json(playlistBody(0, 0)))
    expect((await failure(h.client.resolve('playlist', 'p1'))).outcome).toBe('empty')
    expect(h.apiCalls()).toHaveLength(1)
  })

  it('throws error for a 200 whose body is not the expected shape', async () => {
    for (const [kind, body] of [
      ['track', { hello: 'world' }],
      ['album', { id: 'x', name: 'y' }],
      ['playlist', []],
    ] as const) {
      const h = harness(() => json(body))
      expect((await failure(h.client.resolve(kind, 'x'))).outcome).toBe('error')
      expect(h.apiCalls()).toHaveLength(1)
    }
    const page = harness((url) => (url.endsWith('/playlists/p1') ? json(playlistBody(250, 100)) : json({ nope: 1 })))
    expect((await failure(page.client.resolve('playlist', 'p1'))).outcome).toBe('error')
  })

  it('throws error for a body that is not JSON, and for a fetch that rejects', async () => {
    const text = harness(() => new Response('<html>', { status: 200 }))
    expect((await failure(text.client.resolve('track', TRACK))).outcome).toBe('error')
    const down = harness(() => Promise.reject(new TypeError('connect ECONNREFUSED')))
    const err = await failure(down.client.resolve('track', TRACK))
    expect(err.outcome).toBe('error')
    expect(down.apiCalls()).toHaveLength(1)
    const five = harness(() => json({}, 503))
    const e5 = await failure(five.client.resolve('track', TRACK))
    expect([e5.outcome, e5.status]).toEqual(['error', 503])
  })

  it('throws timeout when a request outlives timeoutMs, even if fetch ignores the abort signal', async () => {
    const calls: Call[] = []
    const fake = (async (input: any, init: RequestInit = {}) => {
      calls.push({ url: String(input), init })
      return new Promise<Response>(() => {})
    }) as typeof fetch
    const client = createSpotifyApi({ clientId: 'test-id', clientSecret: SECRET, timeoutMs: 50 }, { fetch: fake })
    const t0 = Date.now()
    const err = await failure(client.resolve('track', TRACK))
    expect(err.outcome).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal)
  })

  it('never puts the secret or a token in an error message', async () => {
    const tokenValue = 'tok-LEAKCHECK'
    const leakyToken = () => json({ access_token: tokenValue, expires_in: 3600 })
    const scenarios: Array<() => Promise<unknown>> = [
      () => harness(() => json({}, 404), leakyToken).client.resolve('track', TRACK),
      () => harness(() => json({}, 401), leakyToken).client.resolve('track', TRACK),
      () => harness(() => json({}, 403), leakyToken).client.resolve('track', TRACK),
      () => harness(() => json({}, 429), leakyToken).client.resolve('track', TRACK),
      () => harness(() => json({}, 500), leakyToken).client.resolve('track', TRACK),
      () => harness(() => json({}), () => json({ error: SECRET }, 401)).client.resolve('track', TRACK),
      () => harness(() => json({}), () => json({ access_token: tokenValue })).client.resolve('track', TRACK),
      () => harness(() => json({}), () => json({}, 500)).client.resolve('track', TRACK),
      () => harness(() => json({ x: 1 }), leakyToken).client.resolve('track', TRACK),
      () => harness(() => new Response('nope'), leakyToken).client.resolve('track', TRACK),
      () => harness(() => Promise.reject(new Error(`boom ${SECRET} ${tokenValue} ${BASIC}`)), leakyToken).client.resolve('track', TRACK),
      () => harness(() => json(playlistBody(0, 0)), leakyToken).client.resolve('playlist', 'p1'),
      () => harness(() => json(playlistBody(API_MAX_PAGES * 100 + 1, 100)), leakyToken).client.resolve('playlist', 'p1'),
      () => {
        const h = harness(() => json({}, 429), leakyToken)
        return h.client.resolve('track', TRACK).catch(() => h.client.resolve('track', TRACK))
      },
      () => harness(() => Promise.reject(new Error(`boom ${tokenValue}`)), leakyToken).client.resolve('track', TRACK).catch(() => harness(() => json({}, 503), leakyToken).client.resolve('track', TRACK)),
      () => harness(() => json({}, 503), leakyToken).client.resolve('track', TRACK),
      () => {
        const h = harness(() => json({}, 503), leakyToken)
        return h.client.resolve('track', TRACK).catch(() => h.client.resolve('track', TRACK))
      },
      () => harness(() => json(playlistBody(2, 0)), leakyToken).client.resolve('playlist', 'p1'),
      () => harness(async () => json(await fixture('track')), leakyToken).client.resolve('track', 'otherId'),
      () => {
        const fake = (() => new Promise<Response>(() => {})) as typeof fetch
        return createSpotifyApi({ clientId: 'test-id', clientSecret: SECRET, timeoutMs: 20 }, { fetch: fake }).resolve('track', TRACK)
      },
    ]
    const outcomes = new Set<ApiOutcome>()
    for (const run of scenarios) {
      const err = await failure(run())
      outcomes.add(err.outcome)
      for (const text of [err.message, String(err), err.stack ?? '']) {
        for (const secret of [SECRET, BASIC, tokenValue]) expect(text).not.toContain(secret)
      }
    }
    expect([...outcomes].sort()).toEqual(
      ['cooling_down', 'empty', 'error', 'forbidden', 'incomplete', 'not_found', 'rate_limited', 'timeout'].sort(),
    )
  })
  it('throws empty, not a zero-track listing, when every entry is local or unresolvable', async () => {
    const local = Array.from({ length: 3 }, () => ({ is_local: true, item: null }))
    const h = harness(() => json({ ...playlistBody(3, 0), items: { items: local, total: 3 } }))
    expect((await failure(h.client.resolve('playlist', 'p1'))).outcome).toBe('empty')
    const nulls = Array.from({ length: 3 }, () => ({ is_local: false, item: null }))
    const n = harness(() => json({ ...playlistBody(3, 0), items: { items: nulls, total: 3 } }))
    expect((await failure(n.client.resolve('playlist', 'p1'))).outcome).toBe('empty')
  })

  describe('outage cool-down', () => {
    const cases: Array<[string, () => Handler]> = [
      ['a rejected fetch', () => () => Promise.reject(new TypeError('connect ECONNREFUSED'))],
      ['a 503', () => () => json({}, 503)],
    ]
    for (const [name, make] of cases) {
      it(`opens for ${OUTAGE_COOLDOWN_MS} ms after ${name}`, async () => {
        const h = harness(make())
        expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('error')
        const before = h.calls.length
        h.advance(OUTAGE_COOLDOWN_MS - 1)
        expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
        expect(h.calls.length).toBe(before)
        h.advance(1)
        await failure(h.client.resolve('track', TRACK))
        expect(h.calls.length).toBe(before + 1)
      })
    }

    it('opens after a timeout', async () => {
      let n = 0
      const fake = (async () => {
        n++
        return new Promise<Response>(() => {})
      }) as typeof fetch
      let clock = 1_000_000
      const client = createSpotifyApi({ clientId: 'test-id', clientSecret: SECRET, timeoutMs: 20 }, { fetch: fake, now: () => clock })
      expect((await failure(client.resolve('track', TRACK))).outcome).toBe('timeout')
      expect(n).toBe(1)
      clock += OUTAGE_COOLDOWN_MS - 1
      expect((await failure(client.resolve('track', TRACK))).outcome).toBe('cooling_down')
      expect(n).toBe(1)
      clock += 1
      expect((await failure(client.resolve('track', TRACK))).outcome).toBe('timeout')
      expect(n).toBe(2)
    })

    it('opens after the token endpoint answers 5xx', async () => {
      const h = harness(() => json({}), () => json({}, 502))
      await failure(h.client.resolve('track', TRACK))
      h.advance(OUTAGE_COOLDOWN_MS - 1)
      expect((await failure(h.client.resolve('track', TRACK))).outcome).toBe('cooling_down')
    })

    it('does not open after a 404 or a 200 with an unexpected or non-JSON body', async () => {
      const bodies: Array<() => Response> = [
        () => json({}, 404),
        () => json({ hello: 'world' }),
        () => new Response('<html>', { status: 200 }),
      ]
      for (const make of bodies) {
        const h = harness(() => make())
        await failure(h.client.resolve('track', TRACK))
        const before = h.calls.length
        expect((await failure(h.client.resolve('track', TRACK))).outcome).not.toBe('cooling_down')
        expect(h.calls.length).toBe(before + 1)
      }
    })
  })

  it('times out a page request that hangs, with no unhandled rejection', async () => {
    // The fake honours the signal the way real fetch does, so the aborted
    // sibling requests reject: any of them left unhandled would fail the run.
    const h = harness(
      (url, init) => {
        if (url.endsWith('/playlists/p1')) return json(playlistBody(1000, 100))
        return new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
      },
      undefined,
      50,
    )
    const t0 = Date.now()
    const err = await failure(h.client.resolve('playlist', 'p1'))
    expect(err.outcome).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(1000)
    await new Promise((r) => setTimeout(r, 20))
  })

  it('aborts the in-flight sibling requests when one page fails', async () => {
    const signals: AbortSignal[] = []
    const h = harness(async (url, init) => {
      if (url.endsWith('/playlists/p1')) return json(playlistBody(1000, 100))
      if (url.includes('offset=100')) return json({}, 500)
      signals.push(init.signal!)
      return new Promise<Response>(() => {}) // never answers; only the abort can end it
    })
    expect((await failure(h.client.resolve('playlist', 'p1'))).outcome).toBe('error')
    expect(signals.length).toBeGreaterThanOrEqual(2)
    for (const s of signals) expect(s.aborted).toBe(true)
  })

  it('starts paging where the embedded page ended, not at the page size', async () => {
    const album = await fixture('album')
    const body = { ...album, tracks: { ...album.tracks, items: album.tracks.items.slice(0, 20), total: 60 } }
    const page = await fixture('album-tracks-page2')
    const h = harness((url) => (url.includes('/tracks?') ? json({ items: [...album.tracks.items.slice(20, 50), ...page.items.slice(0, 10)] }) : json(body)))
    const got = (await h.client.resolve('album', album.id)) as any
    expect(h.apiCalls().map((c) => c.url)).toEqual([
      `${API}/albums/${album.id}`,
      `${API}/albums/${album.id}/tracks?limit=50&offset=20`,
    ])
    expect(got.tracks).toHaveLength(60)
    expect(got.complete).toBe(true)
  })

  it('throws error when the API answers with a different entity than the one asked for', async () => {
    const h = harness(async () => json(await fixture('track')))
    expect((await failure(h.client.resolve('track', 'someOtherId'))).outcome).toBe('error')
    const p = harness(() => json(playlistBody(1, 1)))
    expect((await failure(p.client.resolve('playlist', 'p2'))).outcome).toBe('error')
  })
})
