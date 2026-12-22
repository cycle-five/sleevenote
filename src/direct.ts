// The direct path: resolve an entity over plain HTTP, with no browser, by
// doing what the web player does -- an anonymous token, then the same
// pathfinder queries -- through an HTTP client that presents a real browser's
// TLS and HTTP/2 fingerprint (wreq, via wreq-js). Every failure is a
// DirectAttemptError whose `outcome` says why, so the caller falls back to the
// browser and counts the reason. See docs/design-notes.md ("The direct path").
//
// Nothing here ever puts a token in an error or a log line.
import { albumTotalCount, normalizeAlbum, normalizePlaylist, normalizeTrack, playlistTotalCount, PATHFINDER_URL } from './normalize.js'
import { MAX_PAGES, pageOffsets } from './extract.js'
import { OPERATIONS, hashFor, requestBody, type DirectKind } from './pathfinder-ops.js'
import type { Album, Playlist, Recorded, Track } from './types.js'

export type DirectOutcome =
  | 'served'
  | 'not_found'
  | 'forbidden'
  | 'rate_limited'
  | 'cooling_down'
  | 'timeout'
  | 'incomplete'
  | 'empty'
  | 'stale_hash'
  | 'blocked'
  | 'error'

/** Every failure of a direct attempt. `outcome` is never 'served'. */
export class DirectAttemptError extends Error {
  readonly outcome: Exclude<DirectOutcome, 'served'>
  readonly status: number | null
  constructor(outcome: Exclude<DirectOutcome, 'served'>, message: string, status: number | null = null) {
    super(message)
    this.name = 'DirectAttemptError'
    this.outcome = outcome
    this.status = status
  }
}

export type DirectClient = {
  resolve(kind: DirectKind, id: string): Promise<Track | Album | Playlist>
}

/** The part of a fetch Response the direct path reads. wreq-js's Response and the global one both fit. */
export type HttpResponse = {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

export type HttpInit = {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  signal: AbortSignal
}

/** An HTTP client. Production is wreq-js; tests pass a fake. */
export type HttpFetch = (url: string, init: HttpInit) => Promise<HttpResponse>

export const EMBED_BASE = 'https://open.spotify.com/embed'
const TOKEN_MARGIN_MS = 60_000
/** Pause after a timeout, a network failure or a 5xx. */
export const OUTAGE_COOLDOWN_MS = 30_000
/** Pause when Spotify refuses us outright (403, or a page with no token): a fingerprint or an address it has stopped accepting. */
export const REFUSED_COOLDOWN_MS = 5 * 60_000
const DEFAULT_RETRY_AFTER_S = 30
const MAX_PAGES_IN_FLIGHT = 4

function retryAfterSeconds(header: string | null): number {
  const n = header !== null && header.trim() !== '' ? Number(header) : NaN
  return Number.isFinite(n) ? Math.min(300, Math.max(1, n)) : DEFAULT_RETRY_AFTER_S
}

// --- the embed page ----------------------------------------------------------

const NEXT_DATA = /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/

function rec(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/** The decoded `__NEXT_DATA__` object of an embed page, or null. Never throws. */
export function nextDataFrom(html: string): Record<string, unknown> | null {
  const m = NEXT_DATA.exec(html)
  if (!m || m[1] === undefined) return null
  try {
    return rec(JSON.parse(m[1]))
  } catch {
    return null
  }
}

function pageProps(next: Record<string, unknown>): Record<string, unknown> | null {
  return rec(rec(next['props'])?.['pageProps'])
}

/** The embed page's anonymous session, `props.pageProps.state.settings.session`. */
export function sessionFrom(next: Record<string, unknown>): { token: string; expiresAt: number } | null {
  const session = rec(rec(rec(pageProps(next)?.['state'])?.['settings'])?.['session'])
  const token = session?.['accessToken']
  const expiresAt = session?.['accessTokenExpirationTimestampMs']
  if (typeof token !== 'string' || token === '') return null
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null
  return { token, expiresAt }
}

/** Whether the embed page says the entity is unavailable instead of carrying it. */
export function embedSaysUnavailable(next: Record<string, unknown>): boolean {
  const props = pageProps(next)
  return props !== null && ('status' in props || 'forbiddenReason' in props)
}

// --- pathfinder bodies -------------------------------------------------------

const UNION_KEY: Record<DirectKind, string> = { track: 'trackUnion', album: 'albumUnion', playlist: 'playlistV2' }

function hasPersistedQueryNotFound(body: Record<string, unknown>): boolean {
  const errors = body['errors']
  return Array.isArray(errors) && errors.some((e) => rec(e)?.['message'] === 'PersistedQueryNotFound')
}

/** Whether the entity union says, in Spotify's own words, that there is no such entity. */
function unionSaysNotFound(kind: DirectKind, body: Record<string, unknown>): boolean {
  const data = rec(body['data'])
  if (data === null) return false
  const union = data[UNION_KEY[kind]]
  if (union === null) return true
  const typename = rec(union)?.['__typename']
  return typename === 'NotFound' || typename === 'GenericError'
}

// --- the client --------------------------------------------------------------

export function createDirect(
  opts: { timeoutMs: number; hashOverrides?: Readonly<Record<string, string>> },
  deps: { fetch: HttpFetch; now?: () => number },
): DirectClient {
  const doFetch = deps.fetch
  const now = deps.now ?? Date.now
  const overrides = opts.hashOverrides ?? {}

  type Token = { value: string; expiresAt: number }
  let token: Token | null = null
  // The bootstrap in flight, and whose embed page it is reading.
  let tokenInflight: { key: string; promise: Promise<Token> } | null = null
  let coolUntil = 0
  // A hash that answered PersistedQueryNotFound, by operation. The attempt is
  // skipped without a request until a different hash is learned.
  const staleHashes = new Map<string, string>()

  const openCooldown = (ms: number) => {
    coolUntil = Math.max(coolUntil, now() + ms)
  }

  async function send(url: string, init: HttpInit, what: string): Promise<HttpResponse> {
    if (init.signal.aborted) throw new DirectAttemptError('timeout', `${what}: deadline passed`)
    try {
      return await doFetch(url, init)
    } catch {
      if (init.signal.aborted) throw new DirectAttemptError('timeout', `${what}: deadline passed`)
      openCooldown(OUTAGE_COOLDOWN_MS)
      throw new DirectAttemptError('error', `${what}: request failed`)
    }
  }

  async function readText(res: HttpResponse, signal: AbortSignal, what: string): Promise<string> {
    try {
      return await res.text()
    } catch {
      if (signal.aborted) throw new DirectAttemptError('timeout', `${what}: deadline passed`)
      throw new DirectAttemptError('error', `${what}: body did not arrive`, res.status)
    }
  }

  // The token comes off the embed page of whichever entity first needs one:
  // no fixed bootstrap id that can itself disappear.
  async function bootstrap(kind: DirectKind, id: string, signal: AbortSignal) {
    const what = `GET /embed/${kind}`
    const res = await send(`${EMBED_BASE}/${kind}/${encodeURIComponent(id)}`, { method: 'GET', signal }, what)
    if (res.status === 404) throw new DirectAttemptError('not_found', `${what}: status 404`, 404)
    if (res.status === 429) {
      openCooldown(retryAfterSeconds(res.headers.get('retry-after')) * 1000)
      throw new DirectAttemptError('rate_limited', `${what}: status 429`, 429)
    }
    if (res.status === 403) {
      openCooldown(REFUSED_COOLDOWN_MS)
      throw new DirectAttemptError('blocked', `${what}: status 403`, 403)
    }
    if (res.status >= 500) openCooldown(OUTAGE_COOLDOWN_MS)
    if (res.status !== 200) throw new DirectAttemptError('error', `${what}: status ${res.status}`, res.status)
    const next = nextDataFrom(await readText(res, signal, what))
    // A 200 with no __NEXT_DATA__ is a challenge, consent or block page, not
    // an embed page: the fingerprint or the address is being turned away.
    if (next === null) {
      openCooldown(REFUSED_COOLDOWN_MS)
      throw new DirectAttemptError('blocked', `${what}: no __NEXT_DATA__ in the page`, 200)
    }
    const session = sessionFrom(next)
    if (session === null) {
      if (embedSaysUnavailable(next)) throw new DirectAttemptError('not_found', `${what}: page says unavailable`, 200)
      openCooldown(REFUSED_COOLDOWN_MS)
      throw new DirectAttemptError('blocked', `${what}: no anonymous session in the page`, 200)
    }
    return { value: session.token, expiresAt: session.expiresAt }
  }

  async function getToken(kind: DirectKind, id: string, signal: AbortSignal): Promise<string> {
    const key = `${kind}:${id}`
    for (let attempt = 0; ; attempt++) {
      if (token && now() < token.expiresAt - TOKEN_MARGIN_MS) return token.value
      let flight = tokenInflight
      if (!flight) {
        const promise: Promise<Token> = bootstrap(kind, id, signal)
          .then((t) => {
            token = t
            return t
          })
          .finally(() => {
            if (tokenInflight?.promise === promise) tokenInflight = null
          })
        flight = { key, promise }
        tokenInflight = flight
        // A fetch that ignores the signal must not leave the next caller
        // waiting on a bootstrap nobody is still running.
        signal.addEventListener('abort', () => {
          if (tokenInflight?.promise === promise) tokenInflight = null
        }, { once: true })
      }
      try {
        return (await flight.promise).value
      } catch (err) {
        // Another caller's bootstrap died on its deadline, or read the page of
        // an entity that is gone: neither says anything about ours.
        const foreign = flight.key !== key
        const retry =
          err instanceof DirectAttemptError &&
          (err.outcome === 'timeout' || (foreign && err.outcome === 'not_found'))
        if (retry && !signal.aborted && attempt < 2) continue
        throw err
      }
    }
  }

  async function query(
    kind: DirectKind,
    id: string,
    window: { offset: number; limit: number } | null,
    signal: AbortSignal,
  ): Promise<Recorded> {
    const op = OPERATIONS[kind]
    const what = `POST pathfinder ${op.name}`
    const body = requestBody(kind, id, window, overrides)
    if (body === null) throw new DirectAttemptError('stale_hash', `${what}: no hash known`)
    let retried = false
    for (;;) {
      const used = await getToken(kind, id, signal)
      const res = await send(
        PATHFINDER_URL,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${used}`,
            'app-platform': 'WebPlayer',
            'content-type': 'application/json;charset=UTF-8',
            accept: 'application/json',
            origin: 'https://open.spotify.com',
            referer: 'https://open.spotify.com/',
          },
          body: JSON.stringify(body),
          signal,
        },
        what,
      )
      if (res.status === 401) {
        if (token?.value === used) token = null
        if (!retried) {
          retried = true
          continue
        }
        openCooldown(REFUSED_COOLDOWN_MS)
        throw new DirectAttemptError('forbidden', `${what}: status 401`, 401)
      }
      if (res.status === 429) {
        openCooldown(retryAfterSeconds(res.headers.get('retry-after')) * 1000)
        throw new DirectAttemptError('rate_limited', `${what}: status 429`, 429)
      }
      if (res.status === 403) {
        openCooldown(REFUSED_COOLDOWN_MS)
        throw new DirectAttemptError('forbidden', `${what}: status 403`, 403)
      }
      if (res.status >= 500) openCooldown(OUTAGE_COOLDOWN_MS)
      // The web player sees errors on a 200 too, so read the body before
      // judging any other status.
      let parsed: Record<string, unknown> | null = null
      try {
        parsed = rec(JSON.parse(await readText(res, signal, what)))
      } catch (err) {
        if (err instanceof DirectAttemptError) throw err
      }
      if (parsed !== null && hasPersistedQueryNotFound(parsed)) {
        staleHashes.set(op.name, String((body.extensions as { persistedQuery: { sha256Hash: string } }).persistedQuery.sha256Hash))
        throw new DirectAttemptError('stale_hash', `${what}: PersistedQueryNotFound`, res.status)
      }
      if (res.status !== 200) throw new DirectAttemptError('error', `${what}: status ${res.status}`, res.status)
      if (parsed === null) throw new DirectAttemptError('error', `${what}: body is not a JSON object`, 200)
      if (unionSaysNotFound(kind, parsed)) throw new DirectAttemptError('not_found', `${what}: Spotify says not found`, 200)
      return { url: PATHFINDER_URL, status: 200, body: parsed }
    }
  }

  // Windows after the first, at most MAX_PAGES_IN_FLIGHT at a time. Order
  // does not matter: normalize places items by their own offset.
  async function rest(kind: 'album' | 'playlist', id: string, offsets: number[], limit: number, signal: AbortSignal) {
    const out: Recorded[] = []
    let next = 0
    const worker = async () => {
      while (next < offsets.length) {
        const offset = offsets[next++]!
        out.push(await query(kind, id, { offset, limit }, signal))
      }
    }
    await Promise.all(Array.from({ length: Math.min(MAX_PAGES_IN_FLIGHT, offsets.length) }, worker))
    return out
  }

  async function work(kind: DirectKind, id: string, signal: AbortSignal): Promise<Track | Album | Playlist> {
    if (kind === 'track') {
      const first = await query('track', id, null, signal)
      const track = normalizeTrack([first], id)
      if (!track) throw new DirectAttemptError('error', 'getTrack: nothing matched the track shape', 200)
      return track
    }
    const limit = OPERATIONS[kind].limit!
    const recorded = [await query(kind, id, { offset: 0, limit }, signal)]
    const total = kind === 'album' ? albumTotalCount(recorded, id) : playlistTotalCount(recorded, id)
    if (total === 0) throw new DirectAttemptError('empty', `${kind}: declares no items`, 200)
    if (total !== null && Math.ceil(total / limit) - 1 > MAX_PAGES) {
      throw new DirectAttemptError('incomplete', `${kind}: ${total} items need more than ${MAX_PAGES} more windows`)
    }
    recorded.push(...(await rest(kind, id, pageOffsets(total, limit, 0), limit, signal)))
    const listing = kind === 'album' ? normalizeAlbum(recorded, id) : normalizePlaylist(recorded, id)
    if (!listing) throw new DirectAttemptError('error', `${kind}: nothing matched the ${kind} shape`, 200)
    // The browser's verdicts, not ours: an empty or short listing goes to the
    // browser, which alone decides listing_empty from extraction_empty, and a
    // short one is never cached as if it were whole.
    if (listing.tracks.length === 0) throw new DirectAttemptError('empty', `${kind}: no usable tracks`, 200)
    if (!listing.complete) throw new DirectAttemptError('incomplete', `${kind}: fewer items than declared`)
    return listing
  }

  return {
    async resolve(kind, id) {
      if (now() < coolUntil) throw new DirectAttemptError('cooling_down', 'cooling down after an earlier refusal')
      const opName = OPERATIONS[kind].name
      const stale = staleHashes.get(opName)
      if (stale !== undefined) {
        if (hashFor(opName, overrides) === stale) {
          throw new DirectAttemptError('stale_hash', `${opName}: hash known stale, waiting for the browser to learn a new one`)
        }
        staleHashes.delete(opName)
      }
      const controller = new AbortController()
      const { signal } = controller
      let timer!: ReturnType<typeof setTimeout>
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DirectAttemptError('timeout', `no answer within ${opts.timeoutMs} ms`))
          controller.abort()
        }, opts.timeoutMs)
      })
      try {
        return await Promise.race([work(kind, id, signal), deadline])
      } catch (err) {
        if (err instanceof DirectAttemptError && err.outcome === 'timeout') openCooldown(OUTAGE_COOLDOWN_MS)
        controller.abort()
        throw err
      } finally {
        clearTimeout(timer)
        deadline.catch(() => {})
      }
    },
  }
}

// --- wreq-js -----------------------------------------------------------------

type WreqModule = {
  fetch: (
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; browser?: string },
  ) => Promise<HttpResponse>
}

/**
 * wreq-js's fetch, bound to a browser profile, or null when the package or
 * its native binding is not installed. An optional dependency: a platform
 * with no prebuilt binding still runs, browser only.
 */
export async function loadWreqFetch(browser: string): Promise<HttpFetch | null> {
  // A variable specifier, so the type check does not require the package.
  const specifier = 'wreq-js'
  let mod: WreqModule
  try {
    mod = (await import(specifier)) as WreqModule
  } catch {
    return null
  }
  if (typeof mod.fetch !== 'function') return null
  return (url, init) => mod.fetch(url, { ...init, browser })
}
