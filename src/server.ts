import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify'
import { StoreError, type CacheStore } from './store.js'
import { PoolOverloadedError, BrowserUnavailableError, type Pool } from './browser.js'
import type { Config } from './config.js'
import type { Track, Album, Playlist } from './types.js'
import { cacheKey, withCache, type FailureCodec } from './cache.js'
import { tracksToCache } from './fanout.js'
import { ApiAttemptError, type SpotifyApi } from './spotify-api.js'
import { DirectAttemptError, type DirectClient } from './direct.js'
import {
  ExtractionError,
  NotFoundError,
  ExtractionSilentError,
  ExtractionEmptyError,
  ListingEmptyError,
  ExtractionIncompleteError,
  ExtractionTimeoutError,
} from './extract.js'
import {
  cacheHits,
  scrapeDuration,
  apiAttempts,
  apiDuration,
  directAttempts,
  directDuration,
  scrapeFailures,
  extractionEmpty,
  partialListings,
  poolContexts,
  poolWaiting,
  browserGenerations,
  browserAge,
  browserMemory,
  registry,
} from './metrics.js'

export type ExtractFn = (
  kind: 'track' | 'album' | 'playlist',
  id: string,
  pool: Pool,
  cfg: Config,
) => Promise<Track | Album | Playlist>

export type ServerDeps = {
  cfg: Config
  store: CacheStore
  pool: Pool
  extract: ExtractFn
  /** Absent means the API fast path is off and the browser answers everything. */
  api?: SpotifyApi
  /** Absent means the direct (no-browser) path is off. */
  direct?: DirectClient
  now?: () => number
  /** Overrides `cfg.logLevel`. Tests pass a recorder; production passes nothing. */
  logger?: FastifyBaseLogger
}

const ENTITY_KINDS = ['track', 'album', 'playlist'] as const
type EntityKind = (typeof ENTITY_KINDS)[number]

// Deliberately looser than Spotify's actual base62 shape -- "no path or
// key-namespace metacharacters, and not unbounded" -- so a legitimate id
// format is never falsely rejected. This is what stops an id from reaching a
// Redis key name (`:` forges a key, e.g. `abc:lock` collides with track
// `abc`'s own lock) or `page.goto` (`..` escapes the entity page).
const ENTITY_ID_PATTERN = /^[A-Za-z0-9]{1,64}$/

// The wire form of a produce() failure, relayed to callers waiting on the
// same key. The `kind` values correspond one-to-one with the `instanceof`
// chain in the route's catch block; adding one here without its arm there
// (or vice versa) is the failure mode to watch for.
type RelayedFailure =
  | { kind: 'not_found'; message: string }
  | { kind: 'extraction_silent'; message: string }
  | { kind: 'extraction_empty'; message: string }
  | { kind: 'listing_empty'; message: string }
  | { kind: 'extraction_incomplete'; message: string }
  | { kind: 'timeout'; message: string }
  | { kind: 'store'; message: string }
  | { kind: 'overloaded'; message: string }
  | { kind: 'browser_unavailable'; message: string }
  | { kind: 'other'; message: string }

function classifyFailure(err: unknown): RelayedFailure {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof NotFoundError) return { kind: 'not_found', message }
  if (err instanceof ExtractionSilentError) return { kind: 'extraction_silent', message }
  if (err instanceof ExtractionEmptyError) return { kind: 'extraction_empty', message }
  if (err instanceof ListingEmptyError) return { kind: 'listing_empty', message }
  if (err instanceof ExtractionIncompleteError) return { kind: 'extraction_incomplete', message }
  if (err instanceof ExtractionTimeoutError) return { kind: 'timeout', message }
  if (err instanceof StoreError) return { kind: 'store', message }
  if (err instanceof PoolOverloadedError) return { kind: 'overloaded', message }
  if (err instanceof BrowserUnavailableError) return { kind: 'browser_unavailable', message }
  return { kind: 'other', message }
}

function reviveFailure(f: RelayedFailure): unknown {
  switch (f.kind) {
    case 'not_found':
      return new NotFoundError(f.message)
    case 'extraction_silent':
      return new ExtractionSilentError(f.message)
    case 'extraction_empty':
      return new ExtractionEmptyError(f.message)
    case 'listing_empty':
      return new ListingEmptyError(f.message)
    case 'extraction_incomplete':
      return new ExtractionIncompleteError(f.message)
    case 'timeout':
      return new ExtractionTimeoutError(f.message)
    case 'store':
      return new StoreError(f.message)
    case 'overloaded':
      return new PoolOverloadedError(f.message)
    case 'browser_unavailable':
      return new BrowserUnavailableError(f.message)
    case 'other':
      return new Error(f.message)
  }
}

function failureCodecFor(cfg: Config): FailureCodec {
  return {
    ttlSeconds: cfg.failureRelayTtl,
    encode: (err: unknown) => JSON.stringify(classifyFailure(err)),
    decode: (raw: string) => reviveFailure(JSON.parse(raw) as RelayedFailure),
  }
}

// A separate namespace from the positive entry, not a flag alongside it, so
// `withCache`'s `readEntry` can never misread a negative marker as an
// `Entry<T>`. Its TTL is plain physical expiry -- a negative result needs no
// stale-on-error fallback, only to stop us re-scraping a just-confirmed
// absence.
function negativeKey(kind: EntityKind, id: string): string {
  return `${cacheKey(kind, id)}:absent`
}

// The same failure reaches this file two ways -- thrown, or as
// `CacheResult.staleError` alongside a 200 from stale-on-error -- and both
// must record the same counters, or the canary goes dark for exactly the
// entities that have a prior cache entry. NotFoundError records nothing: a
// 404 is normal traffic, not scraper breakage.
function recordFailureMetrics(err: unknown): void {
  if (err instanceof NotFoundError) return
  if (err instanceof StoreError) {
    // Counted as itself so a Redis outage cannot masquerade as "extraction
    // stopped matching Spotify's page", nor fall into 'unknown'.
    scrapeFailures.inc({ reason: 'store' })
    return
  }
  if (err instanceof ExtractionSilentError) {
    // The other canary, and the more important one: this is what a wholesale
    // redesign looks like. It used to be a NotFoundError, and the line above
    // returns without counting those -- so total extraction failure recorded
    // ZERO failures while answering 404 to everything.
    scrapeFailures.inc({ reason: 'extraction_silent' })
    return
  }
  if (err instanceof ExtractionEmptyError) {
    // The canary: what makes a Spotify redesign loud rather than silent.
    extractionEmpty.inc()
    scrapeFailures.inc({ reason: 'extraction_empty' })
    return
  }
  if (err instanceof ListingEmptyError) {
    // Counted, never canaried. An empty daylist is a routine fact about one
    // id; ringing the redesign alarm for it is how the alarm stops meaning
    // anything.
    scrapeFailures.inc({ reason: 'listing_empty' })
    return
  }
  if (err instanceof ExtractionIncompleteError) {
    scrapeFailures.inc({ reason: 'extraction_incomplete' })
    return
  }
  if (err instanceof ExtractionTimeoutError) {
    scrapeFailures.inc({ reason: 'timeout' })
    return
  }
  if (err instanceof PoolOverloadedError) {
    scrapeFailures.inc({ reason: 'overloaded' })
    return
  }
  if (err instanceof BrowserUnavailableError) {
    scrapeFailures.inc({ reason: 'browser_unavailable' })
    return
  }
  scrapeFailures.inc({ reason: 'unknown' })
}

/**
 * Every dependency is an argument: no Redis, browser or network is reachable
 * from this module, so the whole HTTP surface is testable with fakes.
 * `src/index.ts` is the only place that constructs real ones.
 */
export function buildServer(deps: ServerDeps): FastifyInstance {
  const { cfg, store, pool } = deps
  const now = deps.now ?? ((): number => Math.floor(Date.now() / 1000))
  // `disableRequestLogging` suppresses Fastify's own incoming/completed pair
  // in favour of the single line in the onResponse hook below: one request,
  // one line, carrying the fields worth grepping for.
  // Fastify 5 keeps these apart: `logger` takes options and builds pino,
  // `loggerInstance` takes an already-built one. Passing an instance as
  // `logger` is rejected at construction.
  // Fastify's own incoming/completed pair is suppressed in favour of the
  // single line in the onResponse hook below: one request, one line, carrying
  // the fields worth grepping for. (The top-level `disableRequestLogging`
  // shorthand does the same thing but is deprecated for Fastify 6.)
  const logController = new LogController({ disableRequestLogging: true })
  const fastify = deps.logger
    ? Fastify({ loggerInstance: deps.logger, logController })
    : Fastify({ logger: { level: cfg.logLevel }, logController })

  fastify.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        url: request.url,
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
        cache: reply.getHeader('X-Cache'),
        source: reply.getHeader('X-Source'),
      },
      'request completed',
    )
  })

  async function timedExtract(
    kind: EntityKind,
    id: string,
    runCfg: Config = cfg,
  ): Promise<Track | Album | Playlist> {
    const endTimer = scrapeDuration.startTimer()
    try {
      return await deps.extract(kind, id, pool, runCfg)
    } finally {
      endTimer()
    }
  }

  // The fast paths in order -- the API, then the direct path -- and the
  // browser for whatever neither could answer. Only the browser's share of the
  // budget shrinks: withCache still holds its lock for the whole of
  // cfg.produceBudgetMs, so the fast attempts plus the browser must fit inside
  // it. Only the browser may say not_found (a fast path's 404 is just a reason
  // to ask the browser), so nothing here ever throws on a fast path's word.
  type Source = 'api' | 'direct' | 'browser'
  type FastPath = {
    source: Exclude<Source, 'browser'>
    resolve: (kind: EntityKind, id: string) => Promise<Track | Album | Playlist>
    attempts: typeof apiAttempts
    duration: typeof apiDuration
    // Which error class carries an outcome; anything else is a bug in the client.
    outcomeOf: (err: unknown) => { outcome: string; status: number | null } | null
  }
  const fastPaths: FastPath[] = []
  if (deps.api !== undefined) {
    const api = deps.api
    fastPaths.push({
      source: 'api',
      resolve: (kind, id) => api.resolve(kind, id),
      attempts: apiAttempts,
      duration: apiDuration,
      outcomeOf: (err) => (err instanceof ApiAttemptError ? err : null),
    })
  }
  if (deps.direct !== undefined) {
    const direct = deps.direct
    fastPaths.push({
      source: 'direct',
      resolve: (kind, id) => direct.resolve(kind, id),
      attempts: directAttempts,
      duration: directDuration,
      outcomeOf: (err) => (err instanceof DirectAttemptError ? err : null),
    })
  }

  async function produceFor(
    kind: EntityKind,
    id: string,
    request: FastifyRequest,
  ): Promise<{ value: Track | Album | Playlist; source: Source }> {
    if (fastPaths.length === 0) return { value: await timedExtract(kind, id), source: 'browser' }

    const started = Date.now()
    for (const path of fastPaths) {
      const endTimer = path.duration.startTimer()
      let failure: { outcome: string; status: number | null }
      try {
        const value = await path.resolve(kind, id)
        endTimer({ outcome: 'served' })
        path.attempts.inc({ type: kind, outcome: 'served' })
        return { value, source: path.source }
      } catch (err) {
        // `failed` includes cooling_down, which returns instantly, so the
        // lowest bucket is not a latency signal.
        endTimer({ outcome: 'failed' })
        // Anything else is a bug in the client; it must not fail a request the
        // browser can still answer.
        const known = path.outcomeOf(err)
        failure = known ?? { outcome: 'error', status: null }
        if (known === null) {
          // Name only: an unknown bug is the one throw whose message, stack and
          // cause we cannot vouch for, and the logs are not a place for a secret.
          request.log.warn(
            { kind, id, errName: err instanceof Error ? err.name : typeof err },
            `${path.source} client threw something that is not its attempt error`,
          )
        }
      }
      path.attempts.inc({ type: kind, outcome: failure.outcome })
      request.log.info(
        { kind, id, outcome: failure.outcome, status: failure.status },
        `${path.source} attempt failed, falling back to the ${path === fastPaths[fastPaths.length - 1] ? 'browser' : 'next fast path'}`,
      )
    }
    const left = cfg.produceBudgetMs - (Date.now() - started)
    return { value: await timedExtract(kind, id, { ...cfg, produceBudgetMs: left }), source: 'browser' }
  }

  // Best effort: a listing that arrived is the answer whether or not its
  // tracks got cached. One failed write must not abandon the rest, and none
  // of them may reach the caller -- see the call site's comment.
  async function fanOutTracks(entity: Album | Playlist): Promise<void> {
    const storedAt = now()
    // Inside the try, not in the `for...of` head. This call is invoked with
    // `void`, so anything it throws becomes an unhandled rejection, and
    // src/index.ts installs no handler for those -- Node terminates the
    // process. `tracksToCache` reads `entity.tracks` and each `track.url`,
    // and the value reaching it is only cast, never validated (readEntry
    // tolerates corrupt JSON, not wrong-shaped JSON), so a listing without a
    // `tracks` array is a crash and not a skipped optimisation.
    let tracks: Track[]
    try {
      tracks = tracksToCache(entity)
    } catch (err) {
      // warn, not debug: a listing this malformed is a shape change or a
      // poisoned entry, not the ordinary "one write didn't land" below.
      fastify.log.warn({ err }, 'fan-out skipped: listing had no usable track list')
      return
    }
    for (const track of tracks) {
      try {
        await store.set(cacheKey('track', track.id), JSON.stringify({ value: track, storedAt }), cfg.ttl.track)
      } catch (err) {
        fastify.log.debug({ id: track.id, err }, 'fan-out write failed')
      }
    }
  }

  async function handleEntity(
    kind: EntityKind,
    id: string,
    partialAllowed: boolean,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> {
    // Rejected before touching Redis or the pool.
    if (!ENTITY_ID_PATTERN.test(id)) {
      reply.code(400)
      return { error: 'invalid_id', id, message: 'id must match ^[A-Za-z0-9]{1,64}$' }
    }

    try {
      // Inside the try deliberately: this lookup is exactly as
      // store-dependent as withCache's, and outside it a Redis outage escaped
      // all error mapping into Fastify's default 500.
      const negative = await store.get(negativeKey(kind, id))
      if (negative !== null) {
        // Not a new failure -- the throttle working -- so no counters move.
        reply.header('X-Cache', 'negative')
        reply.code(404)
        return { error: 'not_found', id, message: 'previously confirmed absent' }
      }

      // `produceBudgetMs` MUST be threaded explicitly. It is optional and
      // defaults to a constant that merely happens to match loadConfig's
      // default, so omitting it breaks single-flight under any non-default
      // PRODUCE_BUDGET_MS. Guarded by a test of the same name.
      // A track has no listing, so `complete` never appears on one -- a
      // predicate applied to tracks would refuse every cached track forever.
      const strictListing = kind !== 'track' && !partialAllowed
      // Set only once produce has succeeded, and applied only to a `miss`: a
      // stale entry served after a failed produce was not produced by either
      // source, and a hit or a waiter produced nothing at all.
      let source: 'api' | 'direct' | 'browser' | undefined
      const result = await withCache({
        store,
        key: cacheKey(kind, id),
        ttlSeconds: cfg.ttl[kind],
        now: now(),
        produce: async () => {
          const produced = await produceFor(kind, id, request)
          source = produced.source
          return produced.value
        },
        produceBudgetMs: cfg.produceBudgetMs,
        failureCodec: failureCodecFor(cfg),
        acceptsCached: strictListing
          ? (v: unknown) => (v as { complete?: boolean }).complete !== false
          : undefined,
      })
      // Stale-on-error serves a value while discarding the failure that
      // caused the fallback. Record it without changing the response.
      if (result.staleError !== undefined) {
        recordFailureMetrics(result.staleError)
      }
      reply.header('X-Cache', result.hit)
      if (result.hit === 'miss' && source !== undefined) reply.header('X-Source', source)
      cacheHits.inc({ type: kind, result: result.hit })

      const value = result.value as { complete?: boolean; declaredItems?: number | null; tracks?: unknown[] }

      // Best effort, and deliberately not awaited into the response path's
      // error handling: a listing that arrived is the answer whether or not
      // its tracks got cached. Fanning out ahead of the completeness check
      // below, not after it, is deliberate: whether the caller opted into a
      // partial listing governs what the caller receives, not what we
      // learned from the scrape. A short listing is cached even when a
      // strict caller gets a 502 for it, precisely so a later opt-in caller
      // doesn't re-pay for the scrape -- fan-out is that same argument
      // applied to the tracks the listing already contains, which is why it
      // must not skip on the 502 path either.
      //
      // Gated on `hit === 'miss'`, which is exactly "we just produced and
      // wrote this": produceAndCache returns 'miss' only after produce()
      // resolved, and returns 'fresh'/'stale' with a staleError on the
      // fallback path. Without the gate every cache HIT re-issued one Redis
      // SET per track -- 50 of them, sequentially, for the whole 4-hour
      // playlist TTL -- writing back what it had just read. The strict-caller
      // 502 path below still fans out, because that path produced too.
      if (kind !== 'track' && result.hit === 'miss') {
        void fanOutTracks(value as unknown as Album | Playlist)
      }

      if (value.complete === false) {
        partialListings.inc({ type: kind, served: partialAllowed ? 'yes' : 'no' })
        if (!partialAllowed) {
          // The listing is cached either way: an opt-in caller behind us
          // gets it without paying for the scrape again.
          reply.code(502)
          const seen = value.tracks?.length ?? 0
          return {
            error: 'extraction_incomplete',
            id,
            message:
              `${kind} ${id} saw ${seen} of ${value.declaredItems} declared tracks ` +
              `-- retry with ?partial=allow to take what was recovered`,
          }
        }
      }
      return result.value
    } catch (err) {
      // Keeping these four apart is the point. Collapsing any pair into one
      // status code is the failure mode this service exists to fix.
      recordFailureMetrics(err)
      // The evidence line, and the reason this exists: `recorded: 0` means the
      // capture saw no JSON at all, which is our failure -- not proof the
      // entity is absent. Without it the two are indistinguishable after the
      // fact, which is exactly how a live playlist came back "not found".
      //
      // Every throw inside runExtraction carries evidence, so a line WITHOUT
      // it is a failure relayed to a waiter from the holder that produced it
      // (reviveFailure rebuilds from the wire form, which does not carry the
      // capture) -- or a timeout, which never had one. Read the holder's own
      // line for the evidence; it shares nothing but the key.
      if (err instanceof ExtractionError) {
        request.log.warn(
          { kind, id, error: err.name, message: err.message, evidence: err.evidence },
          'extraction failed',
        )
      }
      if (err instanceof NotFoundError) {
        // So a repeat request for a nonexistent id doesn't re-extract.
        await store.set(negativeKey(kind, id), '1', cfg.ttl.negative)
        reply.code(404)
        return { error: 'not_found', id, message: err.message }
      }
      if (err instanceof ExtractionSilentError) {
        // Never negative-cached, unlike the 404 this used to be: a transient
        // failure must not take a live entity offline for TTL_NEGATIVE.
        reply.code(502)
        return { error: 'extraction_silent', id, message: err.message }
      }
      if (err instanceof ExtractionEmptyError) {
        reply.code(502)
        return { error: 'extraction_empty', id, message: err.message }
      }
      if (err instanceof ListingEmptyError) {
        // Never negative-cached: a listing empty today can have items
        // tomorrow, and a 30-day negative entry would outlive the fact.
        // 502 is kept so no caller's status handling changes; the code is
        // what carries the new distinction.
        reply.code(502)
        return { error: 'listing_empty', id, message: err.message }
      }
      if (err instanceof ExtractionIncompleteError) {
        // Never cached: produceAndCache only writes after produce() resolves.
        reply.code(502)
        return { error: 'extraction_incomplete', id, message: err.message }
      }
      if (err instanceof ExtractionTimeoutError) {
        reply.code(504)
        return { error: 'timeout', id, message: err.message }
      }
      if (err instanceof PoolOverloadedError) {
        // Transient and cheap to retry: nothing was attempted.
        reply.code(503)
        reply.header('Retry-After', '5')
        return { error: 'overloaded', id, message: err.message }
      }
      if (err instanceof BrowserUnavailableError) {
        // Transient: the browser is being relaunched. Says nothing about
        // Spotify's page, so it must not read as an extraction failure.
        reply.code(503)
        reply.header('Retry-After', '5')
        return { error: 'browser_unavailable', id, message: err.message }
      }
      reply.code(502)
      return { error: 'internal', id, message: err instanceof Error ? err.message : String(err) }
    }
  }

  for (const kind of ENTITY_KINDS) {
    fastify.get<{ Params: { id: string }; Querystring: { partial?: string } }>(
      `/v1/${kind}/:id`,
      async (req, reply) => handleEntity(kind, req.params.id, req.query.partial === 'allow', req, reply),
    )
  }

  // A status-only check is worthless -- an intermediary error page is also a
  // 200. Assert the two things that make the service able to work at all.
  fastify.get('/health', async (_req, reply) => {
    const [storeOk, poolOk] = await Promise.all([store.ping(), pool.liveContexts() >= 1])
    reply.type('text/plain')
    if (storeOk && poolOk) {
      reply.code(200)
      return 'sleevenote ok'
    }
    reply.code(503)
    return 'sleevenote unhealthy'
  })

  fastify.get('/metrics', async (_req, reply) => {
    const stats = pool.stats()
    poolContexts.set({ state: 'free' }, stats.free)
    poolContexts.set({ state: 'leased' }, stats.leased)
    poolWaiting.set(stats.waiting)
    browserGenerations.set({ state: 'serving' }, stats.generations.serving)
    browserGenerations.set({ state: 'draining' }, stats.generations.draining)
    browserAge.reset()
    if (stats.browserAgeSeconds !== null) browserAge.set({ state: 'serving' }, stats.browserAgeSeconds)
    browserMemory.reset()
    if (stats.browserMemoryBytes !== null) browserMemory.set({ state: 'serving' }, stats.browserMemoryBytes)
    reply.header('Content-Type', registry.contentType)
    return registry.metrics()
  })

  return fastify
}
