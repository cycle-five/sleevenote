import { describe, it, expect } from 'vitest'
import { buildServer } from '../src/server.js'
import { MemoryStore, cacheKey } from '../src/cache.js'
import { loadConfig } from '../src/config.js'
import {
  NotFoundError,
  ExtractionSilentError,
  ExtractionEmptyError,
  ListingEmptyError,
  ExtractionIncompleteError,
  ExtractionTimeoutError,
} from '../src/extract.js'
import { extractionEmpty, scrapeFailures, scrapeDuration, apiAttempts, directAttempts } from '../src/metrics.js'
import { DirectAttemptError, type DirectOutcome } from '../src/direct.js'
import { ApiAttemptError, type ApiOutcome } from '../src/spotify-api.js'
import { StoreError } from '../src/store.js'
import { PoolOverloadedError, BrowserUnavailableError } from '../src/browser.js'

type CounterLike = {
  get: () => Promise<{ values: { value: number; labels: Partial<Record<string, string | number>> }[] }>
}

// The registry's counters are module-level and shared across every test in
// this file (metrics.ts's one intentional exception to "no module-level
// mutable state" -- see its own doc comment), so these read a value rather
// than asserting an absolute count: a test compares a counter's value before
// and after its own action, which holds regardless of what earlier tests
// already added to the same counter.
async function counterValue(counter: CounterLike, labels?: Record<string, string>): Promise<number> {
  const m = await counter.get()
  if (!labels) return m.values[0]?.value ?? 0
  const entry = m.values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))
  return entry?.value ?? 0
}

async function counterTotal(counter: CounterLike): Promise<number> {
  const m = await counter.get()
  return m.values.reduce((sum, v) => sum + v.value, 0)
}

// Silent: buildServer now builds a real pino unless a logger is injected,
// and an `info`-level suite floods stdout with a line per request.
const cfg = loadConfig({ LOG_LEVEL: 'silent' })
const fakePool = {
  acquire: async () => { throw new Error('unused') },
  liveContexts: () => 1,
  stats: () => ({
    free: 0,
    leased: 2,
    waiting: 3,
    generations: { serving: 1, draining: 1 },
    browserAgeSeconds: 42,
    browserMemoryBytes: 1234,
  }),
  close: async () => {},
}

function server(extract: any, store = new MemoryStore()) {
  return buildServer({ cfg, store, pool: fakePool as any, extract })
}

// Fan-out is deliberately not awaited into the response path, so it can still
// be running when inject() resolves. Anything asserting on what it did (or on
// what it threw) has to give it a turn first.
function settle(): Promise<void> {
  return new Promise((r) => setTimeout(r, 10))
}

const TRACK = { id: 'abc', type: 'track', name: 'Hideaway', artists: [{ name: 'Kiesza', id: null }], album: null, durationMs: null, url: 'https://open.spotify.com/track/abc' }

function aTrack() {
  return TRACK
}

function makePlaylistTrack(i: number) {
  return { id: `t${i}`, type: 'track', name: `Track ${i}`, artists: [{ name: 'Someone', id: null }], album: null, durationMs: null, url: `https://open.spotify.com/track/t${i}` }
}

// declaredItems: 50, complete: false -- exactly the shape a truncated scroll
// leaves behind (Task 1/2): the listing came back, it just didn't see
// everything Spotify declared.
function shortPlaylist() {
  return {
    id: 'abc',
    type: 'playlist',
    name: 'A Playlist',
    owner: 'someone',
    image: null,
    url: 'https://open.spotify.com/playlist/abc',
    tracks: Array.from({ length: 25 }, (_, i) => makePlaylistTrack(i)),
    unresolvedItems: 0,
    declaredItems: 50,
    complete: false,
  }
}

function fullPlaylist() {
  return {
    id: 'abc',
    type: 'playlist',
    name: 'A Playlist',
    owner: 'someone',
    image: null,
    url: 'https://open.spotify.com/playlist/abc',
    tracks: Array.from({ length: 50 }, (_, i) => makePlaylistTrack(i)),
    unresolvedItems: 0,
    declaredItems: 50,
    complete: true,
  }
}

// Album tracks list with `album: null` (see fanout.ts) -- that is the point:
// fan-out is what attaches the parent, so this fixture deliberately leaves it
// unset rather than pre-filling what the code under test is meant to produce.
function albumTrack(i: number, name: string) {
  return {
    id: `t${i}`,
    type: 'track',
    name,
    artists: [{ name: 'Someone', id: null }],
    album: null,
    durationMs: null,
    url: `https://open.spotify.com/track/t${i}`,
  }
}

function albumWithTwoTracks() {
  return {
    id: 'al1',
    type: 'album',
    name: 'An Album',
    artists: [{ name: 'Someone', id: null }],
    image: null,
    url: 'https://open.spotify.com/album/al1',
    tracks: [albumTrack(1, 'King Creole'), albumTrack(2, 'Trouble')],
    unresolvedItems: 0,
    declaredItems: 2,
    complete: true,
  }
}

describe('GET /health', () => {
  it('returns the exact origin string when Redis and the pool are up', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('sleevenote ok')
  })

  // A status-only check is worthless: an intermediary error page is also a 200.
  it('fails when the store is unreachable', async () => {
    const broken = new MemoryStore()
    broken.ping = async () => false
    const app = server(async () => TRACK, broken)
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(503)
    expect(res.body).not.toBe('sleevenote ok')
  })
})

describe('GET /v1/track/:id', () => {
  it('returns the normalized track', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ name: 'Hideaway', type: 'track' })
  })

  it('maps NotFoundError to 404', async () => {
    const app = server(async () => { throw new NotFoundError('nope') })
    expect((await app.inject({ method: 'GET', url: '/v1/track/abc' })).statusCode).toBe(404)
  })

  it('maps ExtractionEmptyError to 502, not 404', async () => {
    const app = server(async () => { throw new ExtractionEmptyError('nothing') })
    expect((await app.inject({ method: 'GET', url: '/v1/playlist/abc' })).statusCode).toBe(502)
  })

  it('maps ListingEmptyError to 502 with its own code, not extraction_empty', async () => {
    const app = server(async () => { throw new ListingEmptyError('Spotify served no items') })
    const res = await app.inject({ method: 'GET', url: '/v1/playlist/abc' })
    expect(res.statusCode).toBe(502)
    // The code is the whole point: a caller has to be able to tell "this
    // listing is empty" from "our extraction broke" to say the right thing.
    expect(JSON.parse(res.body).error).toBe('listing_empty')
  })

  it('does NOT trip the redesign canary for a listing Spotify served empty', async () => {
    const app = server(async () => { throw new ListingEmptyError('Spotify served no items') })
    const before = {
      empty: await counterValue(extractionEmpty),
      listing: await counterValue(scrapeFailures, { reason: 'listing_empty' }),
    }
    await app.inject({ method: 'GET', url: '/v1/playlist/abc' })
    const after = {
      empty: await counterValue(extractionEmpty),
      listing: await counterValue(scrapeFailures, { reason: 'listing_empty' }),
    }
    // An empty daylist used to raise the same alarm as a wholesale Spotify
    // redesign, which is how the canary earns a reputation for crying wolf.
    expect(after.empty).toBe(before.empty)
    expect(after.listing).toBe(before.listing + 1)
  })

  it('serves stale with a header when a later scrape fails', async () => {
    const store = new MemoryStore()
    let fail = false
    const app = server(async () => { if (fail) throw new Error('boom'); return TRACK }, store)

    await app.inject({ method: 'GET', url: '/v1/track/abc' })
    fail = true
    // Age the entry past its TTL by rewriting storedAt.
    const raw = JSON.parse((await store.get('v1:track:abc'))!)
    raw.storedAt = 0
    await store.set('v1:track:abc', JSON.stringify(raw), 9999)

    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-cache']).toBe('stale')
  })
})

describe('GET /metrics', () => {
  it('exposes the extraction-empty canary', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('sleevenote_extraction_empty_total')
  })

  // A starved pool -- every context leased, callers queueing -- looked
  // exactly like a healthy one from outside on 2026-09-19. These are read
  // from the pool at scrape time, so they cannot drift from it.
  it("exposes the pool's state as it is at scrape time", async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.body).toMatch(/sleevenote_pool_contexts\{state="free"\} 0/)
    expect(res.body).toMatch(/sleevenote_pool_contexts\{state="leased"\} 2/)
    expect(res.body).toMatch(/sleevenote_pool_waiting 3/)
  })

  it('exposes the browser generations, age and memory', async () => {
    const res = await server(async () => TRACK).inject({ method: 'GET', url: '/metrics' })
    expect(res.body).toMatch(/sleevenote_browser_generations\{state="serving"\} 1/)
    expect(res.body).toMatch(/sleevenote_browser_generations\{state="draining"\} 1/)
    expect(res.body).toMatch(/sleevenote_browser_age_seconds\{state="serving"\} 42/)
    expect(res.body).toMatch(/sleevenote_browser_memory_bytes\{state="serving"\} 1234/)
    expect(res.body).toContain('sleevenote_browser_launches_total')
    expect(res.body).toContain('sleevenote_browser_launch_failures_total')
  })

  // Absent, not zero: a zero would read as a brand-new browser, or one using
  // no memory at all. Self-contained rather than relying on an earlier test
  // in the file to have left a sample behind: it first proves the gauges CAN
  // carry a value (scraping the default fakePool, same as the test above),
  // then proves a scrape with no browser serving clears it. Without the first
  // half, this test passed vacuously when run alone (`-t 'omits'`) -- an
  // unset gauge has no samples either, so "absent" was true for the wrong
  // reason.
  it('omits the age and memory samples while no browser is serving', async () => {
    const serving = await server(async () => TRACK).inject({ method: 'GET', url: '/metrics' })
    expect(serving.body).toMatch(/sleevenote_browser_age_seconds\{/)
    expect(serving.body).toMatch(/sleevenote_browser_memory_bytes\{/)

    const idle = {
      ...fakePool,
      stats: () => ({
        free: 0, leased: 0, waiting: 0,
        generations: { serving: 0, draining: 0 },
        browserAgeSeconds: null, browserMemoryBytes: null,
      }),
    }
    const app = buildServer({ cfg, store: new MemoryStore(), pool: idle as any, extract: async () => TRACK as any })
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.body).not.toMatch(/sleevenote_browser_age_seconds\{/)
    expect(res.body).not.toMatch(/sleevenote_browser_memory_bytes\{/)
  })
})

describe('ExtractionTimeoutError', () => {
  // Fix round 1: this used to be untestable except by a fake clock or a
  // multi-minute real browser run, because the 504 mapping matched a bare
  // Error's message by regex. extract.ts now throws a dedicated class from
  // its produceBudgetMs backstop, and buildServer's injected `extract`
  // makes exercising the HTTP mapping this direct -- no timers involved.
  it('maps to 504, not 502', async () => {
    const app = server(async () => {
      throw new ExtractionTimeoutError('extraction exceeded produceBudgetMs (150000ms)')
    })
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(504)
  })
})

describe('ExtractionIncompleteError', () => {
  // Zero and partial results are different diagnoses of the same failure
  // class as ExtractionEmptyError -- both mean extraction stopped matching
  // Spotify's page, not that the entity is missing -- so this maps to 502
  // like its sibling, but it must NEVER populate the cache. Caching it would
  // mean a genuinely partial scrape gets served as if it were complete for
  // up to the entity's full TTL (hours to a month), which is worse than
  // returning the error every time.
  it('maps to 502 and never populates the cache', async () => {
    const store = new MemoryStore()
    const app = server(async () => {
      throw new ExtractionIncompleteError('playlist saw 2 of 3 declared tracks')
    }, store)

    const res = await app.inject({ method: 'GET', url: '/v1/playlist/abc' })

    expect(res.statusCode).toBe(502)
    expect(await store.get('v1:playlist:abc')).toBeNull()
  })
})

describe('?partial=allow', () => {
  // The default: a short listing 502s exactly as a fully-failed extraction
  // would, per docs/design-notes.md -- a truncated playlist looks identical
  // to a complete one, so silently serving it as a 200 recreates the failure
  // this whole design exists to catch. Policy belongs to the caller.
  it('502s a short listing by default', async () => {
    const app = server(async () => shortPlaylist())
    const res = await app.inject({ url: '/v1/playlist/abc' })
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('extraction_incomplete')
  })

  it('serves a short listing to a caller that asked for one', async () => {
    const app = server(async () => shortPlaylist())
    const res = await app.inject({ url: '/v1/playlist/abc?partial=allow' })
    expect(res.statusCode).toBe(200)
    expect(res.json().complete).toBe(false)
    expect(res.json().declaredItems).toBe(50)
    expect(res.json().tracks).toHaveLength(25)
  })

  // The listing is cached either way -- withCache's write happens before the
  // strict/partial decision is made -- so a strict caller arriving after a
  // partial-accepting one must not be handed that cached partial. It has to
  // treat it as a miss and re-produce.
  it('re-produces rather than serving a cached partial to a strict caller', async () => {
    const store = new MemoryStore()
    let calls = 0
    const extract = async () => {
      calls++
      return calls === 1 ? shortPlaylist() : fullPlaylist()
    }
    const app = server(extract, store)
    await app.inject({ url: '/v1/playlist/abc?partial=allow' }) // caches the partial
    const res = await app.inject({ url: '/v1/playlist/abc' }) // strict
    expect(calls).toBe(2)
    expect(res.statusCode).toBe(200)
    expect(res.json().complete).toBe(true)
  })

  // A track has no listing, so `complete` never appears on one. A client
  // that sets the flag uniformly across every route should not have to
  // special-case the one kind it does nothing on.
  it('ignores the flag on a track, which has no listing', async () => {
    const app = server(async () => aTrack())
    const res = await app.inject({ url: '/v1/track/abc?partial=allow' })
    expect(res.statusCode).toBe(200)
  })
})

describe('negative caching', () => {
  it('short-circuits a repeat request for a confirmed-absent id without calling extract again', async () => {
    const store = new MemoryStore()
    let calls = 0
    const app = server(async () => {
      calls++
      throw new NotFoundError('no track found for id gone')
    }, store)

    const first = await app.inject({ method: 'GET', url: '/v1/track/gone' })
    expect(first.statusCode).toBe(404)
    expect(calls).toBe(1)

    // Second request for the same id: extract must not run again -- the
    // negative-cache marker written after the first 404 should short-circuit
    // it for cfg.ttl.negative seconds.
    const second = await app.inject({ method: 'GET', url: '/v1/track/gone' })
    expect(second.statusCode).toBe(404)
    expect(calls).toBe(1)
  })

  it('does not negative-cache a different id under the same entity type', async () => {
    const store = new MemoryStore()
    const app = server(async (_kind: string, id: string) => {
      if (id === 'gone') throw new NotFoundError('nope')
      return { ...TRACK, id }
    }, store)

    await app.inject({ method: 'GET', url: '/v1/track/gone' })
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })

    expect(res.statusCode).toBe(200)
  })
})

describe('stale-on-error masking (fix round 2)', () => {
  // withCache's stale-on-error fallback (cache.ts) used to swallow a
  // produce() failure entirely whenever a prior cache entry existed to fall
  // back on -- so for any entity with a positive cache entry, a real
  // ExtractionEmptyError/ExtractionIncompleteError/NotFoundError never
  // reached this file's catch block at all: no 404/502, and critically, no
  // extractionEmpty.inc() or scrapeFailures.inc(). Given a 30-day track TTL
  // with 2x physical retention, the canary this whole design leans on could
  // read zero for up to 60 days of a real Spotify-redesign breakage on
  // already-cached entities. A test that only checks 200 + the stale header
  // (like the pre-existing "serves stale with a header" test above) cannot
  // catch this -- it passed before this fix and still passes after, since
  // the *response* never changed. Only reading the counters proves it.
  it('increments extractionEmpty and scrapeFailures when a stale value masks an ExtractionEmptyError', async () => {
    const store = new MemoryStore()
    let fail = false
    const app = server(async () => {
      if (fail) throw new ExtractionEmptyError('nothing')
      return TRACK
    }, store)

    await app.inject({ method: 'GET', url: '/v1/track/abc' })
    fail = true
    const raw = JSON.parse((await store.get('v1:track:abc'))!)
    raw.storedAt = 0
    await store.set('v1:track:abc', JSON.stringify(raw), 9999)

    const before = {
      empty: await counterValue(extractionEmpty),
      failures: await counterValue(scrapeFailures, { reason: 'extraction_empty' }),
    }

    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })

    const after = {
      empty: await counterValue(extractionEmpty),
      failures: await counterValue(scrapeFailures, { reason: 'extraction_empty' }),
    }

    // The response is unchanged by this fix -- still usable data, still
    // labelled stale -- that's the whole point of stale-on-error.
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-cache']).toBe('stale')
    // But the failure that caused the fallback is no longer invisible.
    expect(after.empty).toBe(before.empty + 1)
    expect(after.failures).toBe(before.failures + 1)
  })

  it('does not touch scrapeFailures for a masked NotFoundError, matching the un-masked 404 path', async () => {
    const store = new MemoryStore()
    let fail = false
    const app = server(async () => {
      if (fail) throw new NotFoundError('nope')
      return TRACK
    }, store)

    await app.inject({ method: 'GET', url: '/v1/track/abc' })
    fail = true
    const raw = JSON.parse((await store.get('v1:track:abc'))!)
    raw.storedAt = 0
    await store.set('v1:track:abc', JSON.stringify(raw), 9999)

    const before = { failures: await counterTotal(scrapeFailures), empty: await counterValue(extractionEmpty) }
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    const after = { failures: await counterTotal(scrapeFailures), empty: await counterValue(extractionEmpty) }

    expect(res.statusCode).toBe(200)
    expect(res.headers['x-cache']).toBe('stale')
    expect(after.failures).toBe(before.failures)
    expect(after.empty).toBe(before.empty)
  })
})

describe('produceBudgetMs threading', () => {
  // withCache's own `produceBudgetMs` parameter is OPTIONAL, defaulting to a
  // module constant that happens to equal loadConfig's default (150_000ms).
  // If buildServer ever stopped passing cfg.produceBudgetMs explicitly and
  // relied on that default instead, an operator who set PRODUCE_BUDGET_MS
  // would get an extractor honouring the env value while the cache's
  // single-flight lock TTL stayed pinned to the default -- silently
  // reintroducing the exact bug fixed in Task 3 (the lock expiring mid-produce,
  // letting a second caller start a redundant, concurrent Chromium load).
  // Proving this by inspection isn't enough, since the *default* case can't
  // tell "threaded" apart from "defaulted" -- they agree. So this uses a
  // non-default budget and observes the one place that value becomes
  // externally visible: the TTL withCache passes to store.lock().
  it('threads cfg.produceBudgetMs into withCache rather than relying on its default', async () => {
    const customCfg = loadConfig({ PRODUCE_BUDGET_MS: '5000', LOG_LEVEL: 'silent' })
    const store = new MemoryStore()
    const lockTtls: number[] = []
    const originalLock = store.lock.bind(store)
    store.lock = async (key: string, ttlSeconds: number) => {
      lockTtls.push(ttlSeconds)
      return originalLock(key, ttlSeconds)
    }

    const app = buildServer({ cfg: customCfg, store, pool: fakePool as any, extract: async () => TRACK as any })
    const res = await app.inject({ method: 'GET', url: '/v1/track/threaded' })

    expect(res.statusCode).toBe(200)
    expect(lockTtls).toEqual([Math.ceil(5000 / 1000)])
    // If the server had silently defaulted instead of threading cfg through,
    // this would have been 150 (DEFAULT_PRODUCE_BUDGET_MS / 1000) here.
    expect(lockTtls[0]).not.toBe(150)
  })
})

describe('store failure on the negative-cache read (fix wave, finding 1)', () => {
  // Before this fix, `store.get(negativeKey(...))` ran BEFORE handleEntity's
  // try opened, so a throwing store escaped all of this file's error
  // mapping entirely and fell through to Fastify's own default handler: a
  // bare 500 with the raw store error as the body, and none of
  // scrapeFailures ever seeing it -- for what is, in production, the
  // likeliest failure there is (Redis unreachable). Mutation-checked: revert
  // either half of the fix (the read staying outside the try, or the
  // missing 'store' branch on recordFailureMetrics) and this fails.
  it('maps to 502 (not a bare 500) and is counted as reason: store, not unknown', async () => {
    const store = new MemoryStore()
    store.get = async () => {
      throw new StoreError('RedisStore.get failed: ECONNREFUSED redis')
    }
    const app = server(async () => TRACK, store)

    const before = {
      store: await counterValue(scrapeFailures, { reason: 'store' }),
      total: await counterTotal(scrapeFailures),
    }
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    const after = {
      store: await counterValue(scrapeFailures, { reason: 'store' }),
      total: await counterTotal(scrapeFailures),
    }

    expect(res.statusCode).toBe(502)
    expect(after.store).toBe(before.store + 1)
    expect(after.total).toBe(before.total + 1)
  })
})

describe('cache-write failure is not masked as a scrape failure (fix wave, finding 2)', () => {
  // The twin of finding 1, on the write side: produceAndCache's try used to
  // wrap produce() AND the following store.set(). When a stale entry
  // existed to fall back on, a store.set() failure (Redis down at the
  // moment of an otherwise-successful scrape) took the SAME graceful
  // stale-on-error path built for a genuine extraction failure -- masked
  // into a plain 200 stale response, with the write failure only ever
  // visible in a metric, not in what the caller got back. Mutation-checked:
  // revert cache.ts's try-split (restore produceAndCache's original combined
  // try) and this resolves 200 with a masked stale value instead of
  // surfacing the write failure.
  it('a store.set failure with a prior entry to fall back on still surfaces as an error, not a masked stale 200', async () => {
    const store = new MemoryStore()
    const app = server(async () => TRACK, store)

    // Prime a cache entry, then age it past freshness so the next request
    // re-produces rather than serving the fresh hit untouched.
    await app.inject({ method: 'GET', url: '/v1/track/abc' })
    const raw = JSON.parse((await store.get('v1:track:abc'))!)
    raw.storedAt = 0
    await store.set('v1:track:abc', JSON.stringify(raw), 9999)

    store.set = async () => {
      throw new StoreError('RedisStore.set failed: ECONNREFUSED redis')
    }

    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })

    expect(res.statusCode).toBe(502)
  })
})

describe('entity id validation (fix wave, finding 3)', () => {
  // Verified against the real behaviour this replaces: GET
  // /v1/track/abc%3Alock used to write Redis key `v1:track:abc:lock` --
  // byte-identical to track `abc`'s own single-flight lock key, at a 60-day
  // physical TTL (STALE_GRACE_MULTIPLIER x a 30-day track TTL). Rejecting
  // before the store is ever touched is the point, not just the status code.
  it('rejects an id containing a colon with 400, before touching the store', async () => {
    const store = new MemoryStore()
    let getCalls = 0
    const originalGet = store.get.bind(store)
    store.get = async (key: string) => {
      getCalls++
      return originalGet(key)
    }
    const app = server(async () => TRACK, store)

    const res = await app.inject({ method: 'GET', url: '/v1/track/abc%3Alock' })

    expect(res.statusCode).toBe(400)
    expect(getCalls).toBe(0)
  })

  // The `../` shape reported against the live service: dots are simply not
  // in ENTITY_ID_PATTERN, so this never reaches page.goto regardless of how
  // many path segments it would have spanned.
  it('rejects an id containing dots (the `../` traversal shape)', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: '/v1/track/a..b' })
    expect(res.statusCode).toBe(400)
  })

  it('rejects an id longer than 64 characters', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: `/v1/track/${'a'.repeat(65)}` })
    expect(res.statusCode).toBe(400)
  })

  it('accepts a plain alphanumeric id', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
  })
})

// End-to-end proof of what the failure codec is for. A waiter is already past
// the negative-cache check by the time the lock holder writes it, so the only
// thing that can tell a waiter "this id does not exist" is the relayed error
// -- and it has to survive the round trip through the store with its *type*
// intact. Flatten it to a plain Error anywhere along the way and the waiter
// gets a generic 502 for an entity the holder answered 404, which is exactly
// the "same request, two answers, depending on who won the lock" the codec
// exists to prevent.
describe('concurrent callers on a failing entity', () => {
  const fastCfg = loadConfig({ PRODUCE_BUDGET_MS: '2000', LOG_LEVEL: 'silent' })
  function fastServer(extract: any, store = new MemoryStore()) {
    return buildServer({ cfg: fastCfg, store, pool: fakePool as any, extract })
  }

  it('answers every waiter 404 -- not 502 -- and extracts only once', async () => {
    let calls = 0
    const app = fastServer(async () => {
      calls++
      await new Promise((r) => setTimeout(r, 50))
      throw new NotFoundError('no such track')
    })

    const [a, b, c] = await Promise.all([
      app.inject({ method: 'GET', url: '/v1/track/aaa' }),
      app.inject({ method: 'GET', url: '/v1/track/aaa' }),
      app.inject({ method: 'GET', url: '/v1/track/aaa' }),
    ])

    expect(calls).toBe(1)
    for (const res of [a, b, c]) {
      expect(res.statusCode).toBe(404)
      expect(res.json().error).toBe('not_found')
    }
  })

  it('preserves the 504 timeout distinction for waiters too', async () => {
    let calls = 0
    const app = fastServer(async () => {
      calls++
      await new Promise((r) => setTimeout(r, 50))
      throw new ExtractionTimeoutError('budget exhausted')
    })

    const [a, b] = await Promise.all([
      app.inject({ method: 'GET', url: '/v1/album/bbb' }),
      app.inject({ method: 'GET', url: '/v1/album/bbb' }),
    ])

    expect(calls).toBe(1)
    for (const res of [a, b]) {
      expect(res.statusCode).toBe(504)
      expect(res.json().error).toBe('timeout')
    }
  })

  it('preserves overloaded and browser_unavailable for waiters too', async () => {
    const cases = [
      { id: 'shedalbum', code: 'overloaded', make: () => new PoolOverloadedError('busy') },
      { id: 'lostalbum', code: 'browser_unavailable', make: () => new BrowserUnavailableError('gone') },
    ]
    for (const { id, code, make } of cases) {
      let calls = 0
      const app = fastServer(async () => {
        calls++
        await new Promise((r) => setTimeout(r, 50))
        throw make()
      })
      const [a, b] = await Promise.all([
        app.inject({ method: 'GET', url: `/v1/album/${id}` }),
        app.inject({ method: 'GET', url: `/v1/album/${id}` }),
      ])
      expect(calls).toBe(1)
      for (const res of [a, b]) {
        expect(res.statusCode).toBe(503)
        expect(res.json().error).toBe(code)
      }
    }
  })
})

describe('a silent extraction is our failure, not the entity being absent', () => {
  it('answers 502 extraction_silent rather than 404', async () => {
    const app = server(async () => {
      throw new ExtractionSilentError('nothing matched')
    })
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('extraction_silent')
  })

  // The sharpest edge of the old behaviour: a transient scrape failure was
  // negative-cached as "previously confirmed absent", so one flake took a live
  // entity offline for TTL_NEGATIVE even after extraction recovered.
  it('is not negative-cached, so the next request re-extracts', async () => {
    const store = new MemoryStore()
    let calls = 0
    const app = server(async () => {
      calls += 1
      if (calls === 1) throw new ExtractionSilentError('nothing matched')
      return TRACK
    }, store)

    expect((await app.inject({ method: 'GET', url: '/v1/track/abc' })).statusCode).toBe(502)
    const second = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(second.statusCode).toBe(200)
    expect(calls).toBe(2)
  })

  it('is counted as a failure, unlike not-found', async () => {
    const before = await counterValue(scrapeFailures, { reason: 'extraction_silent' })
    const app = server(async () => {
      throw new ExtractionSilentError('nothing matched')
    })
    await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(await counterValue(scrapeFailures, { reason: 'extraction_silent' })).toBe(before + 1)
  })

  // The relay hands a holder's failure to the cohort already waiting. A kind
  // missing from the codec silently degrades to 'other' -- a 502 with the
  // wrong error string, and no way to tell from the outside.
  it('survives the failure relay with its identity intact', async () => {
    const store = new MemoryStore()
    const app = server(async () => {
      await new Promise((r) => setTimeout(r, 200))
      throw new ExtractionSilentError('nothing matched')
    }, store)

    const [a, b] = await Promise.all([
      app.inject({ method: 'GET', url: '/v1/track/relayed' }),
      app.inject({ method: 'GET', url: '/v1/track/relayed' }),
    ])
    for (const res of [a, b]) {
      expect(res.statusCode).toBe(502)
      expect(res.json().error).toBe('extraction_silent')
    }
  })
})

// An album or playlist response already contains every track in it, fully
// resolved. Fan-out is what keeps a later /v1/track/:id for one of those
// tracks from paying for a whole browser scrape it doesn't need.
describe('fan-out', () => {
  it('caches each listed track under its own id', async () => {
    const store = new MemoryStore()
    const app = server(async () => albumWithTwoTracks(), store)
    await app.inject({ url: '/v1/album/al1' })
    const raw = await store.get(cacheKey('track', 't1'))
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!).value.name).toBe('King Creole')
  })

  it('does not fail the request when a fan-out write fails', async () => {
    // The listing is the answer. A cache write that did not happen is a
    // missed optimisation, not a failed lookup. Only the fan-out targets
    // (the track keys) are broken here -- an unscoped failure would also
    // break the album's own primary cache write and 502 the request for a
    // reason unrelated to fan-out, which is not what this test is about
    // (see the "store.set failure ... surfaces as an error" test above).
    const store = new MemoryStore()
    const originalSet = store.set.bind(store)
    store.set = async (key: string, value: string, ttlSeconds: number) => {
      if (key.startsWith(cacheKey('track', ''))) throw new StoreError('down')
      return originalSet(key, value, ttlSeconds)
    }
    const app = server(async () => albumWithTwoTracks(), store)
    const res = await app.inject({ url: '/v1/album/al1' })
    expect(res.statusCode).toBe(200)
  })

  // complete: false must not gate fan-out -- the tracks that did arrive in a
  // truncated listing are real entities, not provisional ones.
  it('fans out the tracks that did arrive from a partial listing', async () => {
    const store = new MemoryStore()
    const app = server(async () => shortPlaylist(), store)
    await app.inject({ url: '/v1/playlist/abc?partial=allow' })
    const raw = await store.get(cacheKey('track', 't0'))
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!).value.name).toBe('Track 0')
  })

  // Whether the caller opted into a partial listing governs what the caller
  // receives, not what we learned from the scrape -- a strict caller gets a
  // 502 for the same short listing that an opt-in caller would get a 200
  // for, and both cases already cache the listing itself for that reason.
  // Fan-out must not disagree with that by discarding the tracks just
  // because this particular request didn't opt in to seeing them.
  it('fans out even when a strict caller gets a 502 for a short listing', async () => {
    const store = new MemoryStore()
    const app = server(async () => shortPlaylist(), store)
    const res = await app.inject({ url: '/v1/playlist/abc' })
    expect(res.statusCode).toBe(502)
    const raw = await store.get(cacheKey('track', 't0'))
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!).value.name).toBe('Track 0')
  })

  // Fan-out is a consequence of having just PRODUCED a listing, not of having
  // answered a request for one. Ungated, a cache hit on a 50-track playlist
  // re-issued 50 sequential Redis SETs writing back what it had just read,
  // on every request for the whole 4-hour TTL. `hit === 'miss'` is exactly
  // "we just produced and wrote this": produceAndCache returns 'miss' only
  // after produce() resolved.
  it('fans out on a produce, not again on every cache hit', async () => {
    const store = new MemoryStore()
    let trackWrites = 0
    const originalSet = store.set.bind(store)
    store.set = async (key: string, value: string, ttlSeconds: number) => {
      if (key.startsWith(cacheKey('track', ''))) trackWrites++
      return originalSet(key, value, ttlSeconds)
    }
    const app = server(async () => albumWithTwoTracks(), store)

    const first = await app.inject({ url: '/v1/album/al1' })
    expect(first.headers['x-cache']).toBe('miss')
    await settle()
    expect(trackWrites).toBe(2)

    const second = await app.inject({ url: '/v1/album/al1' })
    expect(second.headers['x-cache']).toBe('fresh')
    await settle()
    expect(trackWrites).toBe(2)
  })

  // `tracksToCache(entity)` used to sit in the `for...of` head, OUTSIDE the
  // try. Fan-out is invoked with `void`, so anything thrown there is an
  // unhandled rejection, and src/index.ts installs no `unhandledRejection`
  // handler -- Node's default is to terminate the process. The value is only
  // cast, never validated (readEntry tolerates corrupt JSON, not
  // wrong-shaped JSON), so a listing with no `tracks` array is reachable and
  // took the whole service down. Vitest reports an unhandled rejection as a
  // run failure, which is what makes this a regression test and not a
  // tautology.
  it('does not crash the process on a listing with no track list', async () => {
    const store = new MemoryStore()
    const shapeless = { id: 'abc', type: 'playlist', name: 'A Playlist', declaredItems: null }
    const app = server(async () => shapeless, store)
    const res = await app.inject({ url: '/v1/playlist/abc' })
    expect(res.statusCode).toBe(200)
    // The rejection, if there is one, happens after the response resolves.
    await settle()
  })
})

describe('shedding load and losing the browser', () => {
  it('maps PoolOverloadedError to 503 overloaded, with Retry-After', async () => {
    const res = await server(async () => { throw new PoolOverloadedError('busy') }).inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(503)
    expect(res.headers['retry-after']).toBe('5')
    expect(res.json()).toMatchObject({ error: 'overloaded', id: 'abc' })
  })

  it('maps BrowserUnavailableError to 503 browser_unavailable, with Retry-After', async () => {
    const res = await server(async () => { throw new BrowserUnavailableError('gone') }).inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(503)
    expect(res.headers['retry-after']).toBe('5')
    expect(res.json()).toMatchObject({ error: 'browser_unavailable', id: 'abc' })
  })

  it('counts each as its own failure reason', async () => {
    const before = await counterValue(scrapeFailures, { reason: 'overloaded' })
    await server(async () => { throw new PoolOverloadedError('busy') }).inject({ method: 'GET', url: '/v1/track/abc' })
    expect(await counterValue(scrapeFailures, { reason: 'overloaded' })).toBe(before + 1)
    const beforeU = await counterValue(scrapeFailures, { reason: 'browser_unavailable' })
    await server(async () => { throw new BrowserUnavailableError('gone') }).inject({ method: 'GET', url: '/v1/track/abc' })
    expect(await counterValue(scrapeFailures, { reason: 'browser_unavailable' })).toBe(beforeU + 1)
  })

  // produceAndCache's stale-serve fallback (cache.ts, ~123-136) never looks
  // at the error type -- it serves whatever entry is on hand for *any*
  // produce() throw. This was already green before PoolOverloadedError
  // existed; it stays as regression coverage that the fallback keeps working
  // now that a shed or lost-browser caller can be the one that throws, not
  // just an extraction failure. A key with a stale entry still gets served
  // rather than 503'd.
  it('serves stale rather than 503 when a shed key has a stale entry', async () => {
    const store = new MemoryStore()
    let shed = false
    const app = server(async () => { if (shed) throw new PoolOverloadedError('busy'); return TRACK }, store)
    await app.inject({ method: 'GET', url: '/v1/track/abc' })
    shed = true
    const raw = JSON.parse((await store.get('v1:track:abc'))!)
    raw.storedAt = 0
    await store.set('v1:track:abc', JSON.stringify(raw), 9999)
    const res = await app.inject({ method: 'GET', url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-cache']).toBe('stale')
  })
})

describe('the Spotify API before the browser', () => {
  const FAILURES: Exclude<ApiOutcome, 'served'>[] = [
    'not_found', 'forbidden', 'rate_limited', 'cooling_down', 'timeout', 'incomplete', 'empty', 'error',
  ]

  type Line = { level: string; obj: Record<string, unknown> | undefined; msg: string | undefined }
  function recorder() {
    const lines: Line[] = []
    const push = (level: string) => (obj: unknown, msg?: string): void => {
      if (typeof obj === 'string') lines.push({ level, obj: undefined, msg: obj })
      else lines.push({ level, obj: obj as Record<string, unknown>, msg })
    }
    const logger: any = {
      lines, level: 'info', info: push('info'), error: push('error'), warn: push('warn'),
      debug: push('debug'), trace: push('trace'), fatal: push('fatal'), silent: () => {}, child: () => logger,
    }
    return logger as { lines: Line[] }
  }

  function withApi(api: unknown, extract: any, opts: { store?: MemoryStore; cfg?: typeof cfg; logger?: unknown } = {}) {
    return buildServer({
      cfg: opts.cfg ?? cfg,
      store: opts.store ?? new MemoryStore(),
      pool: fakePool as any,
      extract,
      api: api as any,
      logger: opts.logger as any,
    })
  }

  const failing = (outcome: Exclude<ApiOutcome, 'served'>, status: number | null = null) => ({
    resolve: async () => {
      throw new ApiAttemptError(outcome, `api said ${outcome}`, status)
    },
  })

  it('serves a track from the API without calling extract, and says so in X-Source', async () => {
    let extracted = 0
    const app = withApi({ resolve: async () => TRACK }, async () => { extracted++; return TRACK })
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('api')
    expect(res.headers['x-cache']).toBe('miss')
    expect(res.json()).toMatchObject({ name: 'Hideaway' })
    expect(extracted).toBe(0)
  })

  it.each(FAILURES)('falls back to extract when the API attempt fails: %s', async (outcome) => {
    let extracted = 0
    const app = withApi(failing(outcome, 500), async () => { extracted++; return TRACK })
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('browser')
    expect(extracted).toBe(1)
  })

  it("answers 404 and writes the negative cache only on the browser's word", async () => {
    let apiCalls = 0
    let extracted = 0
    const api = { resolve: async () => { apiCalls++; throw new ApiAttemptError('not_found', 'api 404', 404) } }
    const app = withApi(api, async () => { extracted++; throw new NotFoundError('gone') })
    const first = await app.inject({ url: '/v1/track/gone1' })
    expect(first.statusCode).toBe(404)
    expect(extracted).toBe(1)
    const second = await app.inject({ url: '/v1/track/gone1' })
    expect(second.statusCode).toBe(404)
    expect(second.headers['x-cache']).toBe('negative')
    expect(apiCalls).toBe(1)
    expect(extracted).toBe(1)
  })

  it('still answers from the browser when the API throws something that is not an ApiAttemptError', async () => {
    const marker = 'MARKER-secret-token-xyz'
    const log = recorder()
    const api = { resolve: async () => { throw new TypeError(marker) } }
    const app = withApi(api, async () => TRACK, { logger: log })
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('browser')
    const warn = log.lines.filter((l) => l.level === 'warn')
    expect(warn).toHaveLength(1)
    expect(warn[0]!.obj).toMatchObject({ kind: 'track', id: 'abc', errName: 'TypeError' })
    expect(JSON.stringify(log.lines)).not.toContain(marker)
    const fb = log.lines.filter((l) => l.msg === 'api attempt failed, falling back to the browser')
    expect(fb[0]!.obj).toMatchObject({ outcome: 'error' })
  })

  it('hands the browser the budget the API attempt left', async () => {
    const budgetCfg = loadConfig({ PRODUCE_BUDGET_MS: '60000', LOG_LEVEL: 'silent' })
    const api = {
      resolve: async () => {
        await new Promise((r) => setTimeout(r, 50))
        throw new ApiAttemptError('timeout', 'slow')
      },
    }
    let seen: number | undefined
    const app = withApi(api, async (_k: string, _i: string, _p: unknown, c: typeof cfg) => { seen = c.produceBudgetMs; return TRACK }, { cfg: budgetCfg })
    await app.inject({ url: '/v1/track/abc' })
    expect(seen).toBeLessThan(60000)
    expect(seen).toBeGreaterThan(60000 - 5000)
  })

  it('never calls the API when none is configured', async () => {
    const app = server(async () => TRACK)
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('browser')
  })

  it('does not call the API on a cache hit, and sends no X-Source', async () => {
    let apiCalls = 0
    const store = new MemoryStore()
    const app = withApi({ resolve: async () => { apiCalls++; return TRACK } }, async () => TRACK, { store })
    await app.inject({ url: '/v1/track/abc' })
    const hit = await app.inject({ url: '/v1/track/abc' })
    expect(hit.headers['x-cache']).toBe('fresh')
    expect(hit.headers['x-source']).toBeUndefined()
    expect(apiCalls).toBe(1)
  })

  it('claims no source when a stale entry answers after the produce failed', async () => {
    const store = new MemoryStore()
    let t = 1_000
    const app = buildServer({
      cfg, store, pool: fakePool as any, now: () => t,
      extract: async () => { throw new ExtractionEmptyError('empty') },
      api: failing('error') as any,
    })
    await store.set(cacheKey('track', 'old'), JSON.stringify({ value: TRACK, storedAt: 0 }), 100_000_000)
    t = 1_000_000_000
    const res = await app.inject({ url: '/v1/track/old' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-cache']).toBe('stale')
    expect(res.headers['x-source']).toBeUndefined()
  })

  it('counts each attempt by type and outcome', async () => {
    const served0 = await counterValue(apiAttempts, { type: 'track', outcome: 'served' })
    const forbidden0 = await counterValue(apiAttempts, { type: 'album', outcome: 'forbidden' })
    await withApi({ resolve: async () => TRACK }, async () => TRACK).inject({ url: '/v1/track/abc' })
    await withApi(failing('forbidden', 403), async () => albumWithTwoTracks()).inject({ url: '/v1/album/al1' })
    expect(await counterValue(apiAttempts, { type: 'track', outcome: 'served' })).toBe(served0 + 1)
    expect(await counterValue(apiAttempts, { type: 'album', outcome: 'forbidden' })).toBe(forbidden0 + 1)
  })

  it('leaves the scrape histogram alone when the API serves', async () => {
    const count = async () => {
      const m = await (scrapeDuration as any).get()
      return m.values.find((v: any) => v.metricName === 'sleevenote_scrape_duration_seconds_count')?.value ?? 0
    }
    const before = await count()
    await withApi({ resolve: async () => TRACK }, async () => TRACK).inject({ url: '/v1/track/abc' })
    expect(await count()).toBe(before)
  })

  it("fans an API-served playlist's tracks out into the track cache", async () => {
    let apiCalls = 0
    let extracted = 0
    const app = withApi(
      { resolve: async () => { apiCalls++; return fullPlaylist() } },
      async () => { extracted++; return TRACK },
    )
    await app.inject({ url: '/v1/playlist/abc' })
    await settle()
    const res = await app.inject({ url: '/v1/track/t7' })
    expect(res.headers['x-cache']).toBe('fresh')
    expect(apiCalls).toBe(1)
    expect(extracted).toBe(0)
  })

  it('logs the fallback reason, and the source on the request line', async () => {
    const log = recorder()
    const app = withApi(failing('forbidden', 403), async () => TRACK, { logger: log })
    await app.inject({ url: '/v1/track/abc' })
    const fb = log.lines.filter((l) => l.msg === 'api attempt failed, falling back to the browser')
    expect(fb).toHaveLength(1)
    expect(fb[0]!.level).toBe('info')
    expect(fb[0]!.obj).toMatchObject({ kind: 'track', id: 'abc', outcome: 'forbidden', status: 403 })
    const done = log.lines.filter((l) => l.msg === 'request completed')
    expect(done[0]!.obj).toMatchObject({ source: 'browser' })
  })

  it('a strict caller still gets 502 for a browser partial after an API fallback', async () => {
    const app = withApi(failing('incomplete'), async () => shortPlaylist())
    const res = await app.inject({ url: '/v1/playlist/abc' })
    expect(res.statusCode).toBe(502)
    expect(res.json()).toMatchObject({ error: 'extraction_incomplete' })
  })
})

describe('the direct path before the browser', () => {
  const FAILURES: Exclude<DirectOutcome, 'served'>[] = [
    'not_found', 'forbidden', 'rate_limited', 'cooling_down', 'timeout', 'incomplete', 'empty', 'stale_hash', 'blocked', 'error',
  ]
  const failingDirect = (outcome: Exclude<DirectOutcome, 'served'>) => ({
    resolve: async () => {
      throw new DirectAttemptError(outcome, `direct said ${outcome}`)
    },
  })
  function withPaths(paths: { api?: unknown; direct?: unknown }, extract: any) {
    return buildServer({
      cfg,
      store: new MemoryStore(),
      pool: fakePool as any,
      extract,
      api: paths.api as any,
      direct: paths.direct as any,
    })
  }

  it('serves from the direct path without calling extract, and says so in X-Source', async () => {
    let extracted = 0
    const served0 = await counterValue(directAttempts, { type: 'track', outcome: 'served' })
    const app = withPaths({ direct: { resolve: async () => TRACK } }, async () => { extracted++; return TRACK })
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('direct')
    expect(extracted).toBe(0)
    expect(await counterValue(directAttempts, { type: 'track', outcome: 'served' })).toBe(served0 + 1)
  })

  it.each(FAILURES)('falls back to extract when the direct attempt fails: %s', async (outcome) => {
    let extracted = 0
    const before = await counterValue(directAttempts, { type: 'track', outcome })
    const app = withPaths({ direct: failingDirect(outcome) }, async () => { extracted++; return TRACK })
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('browser')
    expect(extracted).toBe(1)
    expect(await counterValue(directAttempts, { type: 'track', outcome })).toBe(before + 1)
  })

  it('tries the API first, then the direct path, then the browser', async () => {
    const order: string[] = []
    const app = withPaths(
      {
        api: { resolve: async () => { order.push('api'); throw new ApiAttemptError('forbidden', 'no') } },
        direct: { resolve: async () => { order.push('direct'); return TRACK } },
      },
      async () => { order.push('browser'); return TRACK },
    )
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.headers['x-source']).toBe('direct')
    expect(order).toEqual(['api', 'direct'])
  })

  it('answers 404 only on the browser\'s word, never the direct path\'s', async () => {
    let extracted = 0
    const app = withPaths({ direct: failingDirect('not_found') }, async () => { extracted++; throw new NotFoundError('gone') })
    const res = await app.inject({ url: '/v1/track/gone2' })
    expect(res.statusCode).toBe(404)
    expect(extracted).toBe(1)
  })

  it('still answers from the browser when the direct client throws something unexpected', async () => {
    const app = withPaths({ direct: { resolve: async () => { throw new TypeError('bug') } } }, async () => TRACK)
    const res = await app.inject({ url: '/v1/track/abc' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-source']).toBe('browser')
  })
})
