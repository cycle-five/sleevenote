// Client for the Spotify Web API (client-credentials). It answers a listing
// quickly where the browser is slow; every failure is an ApiAttemptError whose
// `outcome` says why, so the caller can fall back to the browser and count the
// reason. Nothing here ever puts the secret or a token in an error.
import type { Track, Album, Playlist } from './types.js'
import { trackFromApi, embeddedPage, albumFromApi, playlistFromApi } from './spotify-api-map.js'

export type ApiOutcome =
  | 'served'
  | 'not_found'
  | 'forbidden'
  | 'rate_limited'
  | 'cooling_down'
  | 'timeout'
  | 'incomplete'
  | 'empty'
  | 'error'

/** Every failure of an API attempt. `outcome` is never 'served'. */
export class ApiAttemptError extends Error {
  readonly outcome: Exclude<ApiOutcome, 'served'>
  readonly status: number | null
  constructor(outcome: Exclude<ApiOutcome, 'served'>, message: string, status: number | null = null) {
    super(message)
    this.name = 'ApiAttemptError'
    this.outcome = outcome
    this.status = status
  }
}

export type SpotifyApi = {
  resolve(kind: 'track' | 'album' | 'playlist', id: string): Promise<Track | Album | Playlist>
}

export const API_MAX_PAGES = 40
export const PLAYLIST_PAGE_SIZE = 100 // measured maximum
export const ALBUM_PAGE_SIZE = 50 // measured maximum; 51 is a 400

const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const API_BASE = 'https://api.spotify.com/v1'
const TOKEN_MARGIN_MS = 60_000
const TOKEN_COOLDOWN_MS = 60_000
const DEFAULT_RETRY_AFTER_S = 30
const MAX_PAGES_IN_FLIGHT = 4

type Token = { value: string; expiresAt: number }

function retryAfterSeconds(header: string | null): number {
  const n = header !== null && header.trim() !== '' ? Number(header) : NaN
  return Number.isFinite(n) ? Math.min(300, Math.max(1, n)) : DEFAULT_RETRY_AFTER_S
}

export function createSpotifyApi(
  opts: { clientId: string; clientSecret: string; timeoutMs: number },
  deps: { fetch?: typeof fetch; now?: () => number } = {},
): SpotifyApi {
  const doFetch = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString('base64')

  let token: Token | null = null
  let tokenInflight: Promise<Token> | null = null
  let coolUntil = 0

  const openCooldown = (ms: number) => {
    coolUntil = Math.max(coolUntil, now() + ms)
  }

  // A fetch that fails on the network, or on the deadline, becomes an
  // ApiAttemptError here so nothing downstream sees a raw error (whose message
  // could echo a URL or header).
  async function send(url: string, init: RequestInit, signal: AbortSignal, what: string): Promise<Response> {
    if (signal.aborted) throw new ApiAttemptError('timeout', `${what}: deadline passed`)
    try {
      return await doFetch(url, { ...init, signal })
    } catch {
      if (signal.aborted) throw new ApiAttemptError('timeout', `${what}: deadline passed`)
      throw new ApiAttemptError('error', `${what}: request failed`)
    }
  }

  async function requestToken(signal: AbortSignal): Promise<Token> {
    const what = 'POST /api/token'
    const res = await send(
      TOKEN_URL,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      },
      signal,
      what,
    )
    if (res.status !== 200) {
      openCooldown(TOKEN_COOLDOWN_MS)
      const refused = res.status === 400 || res.status === 401 || res.status === 403
      throw new ApiAttemptError(refused ? 'forbidden' : 'error', `${what}: status ${res.status}`, res.status)
    }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = null
    }
    const rec = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
    const value = rec['access_token']
    const expiresIn = rec['expires_in']
    if (typeof value !== 'string' || value === '' || typeof expiresIn !== 'number' || !Number.isFinite(expiresIn)) {
      openCooldown(TOKEN_COOLDOWN_MS)
      throw new ApiAttemptError('error', `${what}: malformed token response`, 200)
    }
    return { value, expiresAt: now() + expiresIn * 1000 }
  }

  async function getToken(signal: AbortSignal): Promise<Token> {
    for (;;) {
      if (token && now() < token.expiresAt - TOKEN_MARGIN_MS) return token
      // Callers share one request, so it runs on the first caller's deadline.
      // If that deadline killed it and ours is still open, ask again.
      tokenInflight ??= requestToken(signal)
        .then((t) => {
          token = t
          return t
        })
        .finally(() => {
          tokenInflight = null
        })
      try {
        return await tokenInflight
      } catch (err) {
        if (err instanceof ApiAttemptError && err.outcome === 'timeout' && !signal.aborted) continue
        throw err
      }
    }
  }

  async function getJson(path: string, signal: AbortSignal): Promise<unknown> {
    const what = `GET ${path.split('?')[0]}`
    let retried = false
    for (;;) {
      const used = await getToken(signal)
      const res = await send(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${used.value}` } }, signal, what)
      if (res.status === 401) {
        if (token === used) token = null
        if (!retried) {
          retried = true
          continue
        }
        throw new ApiAttemptError('forbidden', `${what}: status 401`, 401)
      }
      if (res.status === 200) {
        try {
          return await res.json()
        } catch {
          throw new ApiAttemptError('error', `${what}: body is not JSON`, 200)
        }
      }
      if (res.status === 404) throw new ApiAttemptError('not_found', `${what}: status 404`, 404)
      if (res.status === 403) throw new ApiAttemptError('forbidden', `${what}: status 403`, 403)
      if (res.status === 429) {
        openCooldown(retryAfterSeconds(res.headers.get('retry-after')) * 1000)
        throw new ApiAttemptError('rate_limited', `${what}: status 429`, 429)
      }
      throw new ApiAttemptError('error', `${what}: status ${res.status}`, res.status)
    }
  }

  // Pages after the embedded one, at most MAX_PAGES_IN_FLIGHT at a time, put
  // back in offset order whichever answers first.
  async function fetchRest(
    base: string,
    pageSize: number,
    total: number,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const offsets: number[] = []
    for (let o = pageSize; o < total; o += pageSize) offsets.push(o)
    const pages: unknown[][] = new Array(offsets.length)
    let next = 0
    let failed = false
    const worker = async () => {
      while (!failed) {
        const i = next++
        if (i >= offsets.length) return
        try {
          const body = (await getJson(`${base}?limit=${pageSize}&offset=${offsets[i]}`, signal)) as { items?: unknown } | null
          const items = body && Array.isArray(body.items) ? body.items : null
          if (!items) throw new ApiAttemptError('error', `GET ${base}: page has no items`, 200)
          pages[i] = items
        } catch (err) {
          failed = true
          throw err
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(MAX_PAGES_IN_FLIGHT, offsets.length) }, worker))
    return pages.flat()
  }

  async function listing(
    kind: 'album' | 'playlist',
    id: string,
    signal: AbortSignal,
  ): Promise<Album | Playlist> {
    const seg = encodeURIComponent(id)
    const pageSize = kind === 'album' ? ALBUM_PAGE_SIZE : PLAYLIST_PAGE_SIZE
    const base = kind === 'album' ? `/albums/${seg}` : `/playlists/${seg}`
    const container = await getJson(base, signal)
    const first = embeddedPage(container, kind)
    if (!first) throw new ApiAttemptError('error', `GET ${base}: unexpected shape`, 200)
    if (first.total === 0) throw new ApiAttemptError('empty', `GET ${base}: no items`, 200)
    if (Math.ceil(first.total / pageSize) > API_MAX_PAGES) {
      throw new ApiAttemptError('incomplete', `GET ${base}: ${first.total} items need more than ${API_MAX_PAGES} pages`)
    }
    const rest = await fetchRest(kind === 'album' ? `${base}/tracks` : `${base}/items`, pageSize, first.total, signal)
    const items = [...first.items, ...rest]
    const mapped =
      kind === 'album' ? albumFromApi(container, items, first.total) : playlistFromApi(container, items, first.total)
    if (!mapped) throw new ApiAttemptError('error', `GET ${base}: unexpected shape`, 200)
    if (!mapped.complete) throw new ApiAttemptError('incomplete', `GET ${base}: fewer items than declared`)
    return mapped
  }

  async function work(kind: 'track' | 'album' | 'playlist', id: string, signal: AbortSignal) {
    if (kind === 'track') {
      const path = `/tracks/${encodeURIComponent(id)}`
      const track = trackFromApi(await getJson(path, signal))
      if (!track) throw new ApiAttemptError('error', `GET ${path}: unexpected shape`, 200)
      return track
    }
    return listing(kind, id, signal)
  }

  return {
    async resolve(kind, id) {
      if (now() < coolUntil) throw new ApiAttemptError('cooling_down', 'cooling down after an earlier refusal')
      const signal = AbortSignal.timeout(opts.timeoutMs)
      // A fetch that ignores the signal must not hold the call past the
      // deadline, so the work races a promise that settles when it fires.
      let onAbort!: () => void
      const deadline = new Promise<never>((_, reject) => {
        onAbort = () => reject(new ApiAttemptError('timeout', `no answer within ${opts.timeoutMs} ms`))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        return await Promise.race([work(kind, id, signal), deadline])
      } finally {
        signal.removeEventListener('abort', onAbort)
        deadline.catch(() => {})
      }
    },
  }
}
