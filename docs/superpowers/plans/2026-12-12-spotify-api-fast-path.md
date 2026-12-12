# Spotify Web API Fast Path Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a cache miss, sleevenote resolves through the Spotify Web API when a key is configured and the API can answer whole, and falls back to the browser otherwise.

**Architecture:** A pure mapping module turns Web API JSON into the existing `Track` / `Album` / `Playlist` shapes. A client module owns the token, paging, timeout and cool-down and throws one typed error on any failure. `server.ts` tries the client inside the existing `produce()` and runs `extract` when it throws or is absent.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), Node >= 22 global `fetch`, Fastify 5, prom-client-style metrics in `src/metrics.ts`, vitest. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-12-spotify-api-fast-path-design.md`

## Global Constraints

- No change to routes, JSON shapes, status codes or the cache format. `tests/examples.test.ts` must keep passing untouched.
- With no key configured, behaviour is byte-for-byte today's and `fetch` is never called.
- Only the browser decides `not_found`. An API 404 is a fallback reason.
- The API path never returns a listing with `complete: false` and never returns an empty listing; both fall back.
- The client secret and access tokens never appear in a log line, metric label, error message or thrown error.
- No new npm dependencies. Follow the file's existing comment style: comments say why, not what.
- Commands: `npx tsc --noEmit` and `npx vitest run <file>`. The full offline suite is `npm test`.
- Commit messages end with exactly this trailer and no other `Co-Authored-By` line:
  `Co-Authored-By: Claude & Lothrop (cycle.five@proton.me)`
- Fixtures in `tests/fixtures/api/` are real responses recorded 2026-12-12 (already on disk, uncommitted; Task 2 commits them). Do not re-record or edit them.

## Review Focus

1. A 200 whose body is not the expected shape (no `name`, no artists, `items` not an array) → the attempt fails with outcome `error` and the browser runs; no crash, no half-built entity served. (Task 2 mapping returns `null`; Task 3 turns `null` into the error.)
2. A playlist that changes while being paged (a page returns fewer entries than `total` implies) → outcome `incomplete`, browser runs. (Task 3.)
3. Bad or revoked credentials (token endpoint answers 400/401) → every miss falls back quickly, and the token endpoint is not hit again for 60 s. (Task 3.)
4. A 429 with a missing, non-numeric or enormous `Retry-After` → cool-down clamps to 1..300 s, default 30 s. (Task 3.)
5. A hung connection → the attempt ends at `timeoutMs`, and the browser gets what is left of `produceBudgetMs`, not a fresh budget. (Tasks 3 and 4.)

---

### Task 1: Configuration

**Files:**
- Modify: `src/config.ts`
- Test: `tests/config.test.ts`

**Interfaces:**
- Produces: on `Config`, `spotifyApi: { clientId: string; clientSecret: string; timeoutMs: number } | null`. Exported constant `DEFAULT_SPOTIFY_API_TIMEOUT_MS = 15_000`.

- [ ] **Step 1: Write failing tests** in `tests/config.test.ts`:

```ts
it('leaves the API fast path off when no key is set', () => {
  expect(loadConfig({}).spotifyApi).toBeNull()
})
it('turns the API fast path on when both halves of the key are set', () => {
  expect(loadConfig({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'sec' }).spotifyApi)
    .toEqual({ clientId: 'id', clientSecret: 'sec', timeoutMs: 15_000 })
})
it('refuses half a key rather than reading it as off', () => {
  expect(() => loadConfig({ SPOTIFY_CLIENT_ID: 'id' })).toThrow(/SPOTIFY_CLIENT_SECRET/)
  expect(() => loadConfig({ SPOTIFY_CLIENT_SECRET: 'sec' })).toThrow(/SPOTIFY_CLIENT_ID/)
})
it('treats an empty string as unset', () => {
  expect(loadConfig({ SPOTIFY_CLIENT_ID: '', SPOTIFY_CLIENT_SECRET: '' }).spotifyApi).toBeNull()
})
it('reads SPOTIFY_API_TIMEOUT_MS', () => {
  const cfg = loadConfig({ SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'sec', SPOTIFY_API_TIMEOUT_MS: '4000' })
  expect(cfg.spotifyApi?.timeoutMs).toBe(4000)
})
it('refuses an API timeout that leaves the browser no room in the budget', () => {
  expect(() => loadConfig({
    SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'sec',
    SPOTIFY_API_TIMEOUT_MS: '140000', PRODUCE_BUDGET_MS: '150000',
  })).toThrow(/SPOTIFY_API_TIMEOUT_MS/)
})
```

The empty-string rule exists because a compose file passes `${VAR:-}` through as `''`. The last rule: `timeoutMs + poolWaitCapMs` must be below `produceBudgetMs`, because Task 4 hands the browser `produceBudgetMs` minus the time the API attempt used, and `extract` needs more than the pool wait cap to do anything. The thrown message must not contain the secret's value.

- [ ] **Step 2:** Run `npx vitest run tests/config.test.ts`; expect the new tests to fail.
- [ ] **Step 3:** Implement in `loadConfig`.
- [ ] **Step 4:** Run `npx vitest run tests/config.test.ts && npx tsc --noEmit`; expect PASS. (`tsc` will flag any test helper that builds a `Config` literal by hand; add `spotifyApi: null` there.)
- [ ] **Step 5:** Commit `feat(config): an optional Spotify API key`.

---

### Task 2: Mapping Web API JSON to the wire shapes

**Files:**
- Create: `src/spotify-api-map.ts`
- Create: `tests/spotify-api-map.test.ts`
- Commit (already on disk): `tests/fixtures/api/{track,album,album-tracks-page2,playlist-mixed,playlist-mixed-items}.json`

**Interfaces:**
- Consumes: `Track`, `Album`, `Playlist`, `Artist` from `src/types.ts`.
- Produces (all pure, all take `unknown` and never throw on a wrong shape):

```ts
export function trackFromApi(raw: unknown): Track | null
/** `album` is the GET /albums/{id} body; `trackItems` is every simplified track across all pages, in order. */
export function albumFromApi(album: unknown, trackItems: unknown[], total: number): Album | null
/** `playlist` is the GET /playlists/{id} body; `entries` is every playlist entry across all pages, in order. */
export function playlistFromApi(playlist: unknown, entries: unknown[], total: number): Playlist | null
/** The embedded first page: `{ items, total }` from `album.tracks` or `playlist.items` (falling back to `playlist.tracks`), or null. */
export function embeddedPage(container: unknown, kind: 'album' | 'playlist'): { items: unknown[]; total: number } | null
```

Rules the tests pin:

- `url` is built, never read from `external_urls`: `https://open.spotify.com/track/{id}`, `/album/{id}`, `/playlist/{id}`, `/episode/{id}`.
- `artists` → `{ name, id }` (id `null` when absent). A track with no name or no named artist is `null` (same rule as `normalizeTrack`).
- A track's `album` → `{ name, id, image }` with `image` = `images[0].url` or `null`; `album` is `null` when the track carries none.
- `albumFromApi`: every track carries `album: null`, exactly as the browser path's album listing does (fan-out enriches on caching). `declaredItems = total`; an item that fails `trackFromApi` counts in `unresolvedItems`; `complete = tracks.length + unresolvedItems === total`.
- `playlistFromApi`: each entry's payload is `entry.item`, falling back to `entry.track`. `owner` = `owner.display_name` or `null`; `image` = `images[0].url` or `null`.
  - `entry.is_local === true`, a null payload, or a payload with no `id` → `unresolvedItems`.
  - payload `type === 'episode'` → a `Track` with `url` `/episode/{id}`, and the show as both sole artist and album. In this API's episode payload the show is in `album` (`album.type === 'show'`): name = `album.name`, id = `album.id`, image = `album.images[0].url`. **Do not read the show's name from `artists[0].name`: the API returns it `null` there** (see the fixture). No show name → unresolved.
  - any other `type` than `'track'` → unresolved.

- [ ] **Step 1: Write failing tests** in `tests/spotify-api-map.test.ts`. Load fixtures with `readFile` + `JSON.parse` as `tests/examples.test.ts` does. Required cases:

```ts
it('maps a track to exactly the documented wire example', async () => {
  expect(trackFromApi(await fixture('api/track'))).toEqual(await example('track'))
})
it('maps an album and its second page to exactly the documented wire example', async () => {
  const album = await fixture('api/album')
  const page2 = await fixture('api/album-tracks-page2')
  const first = embeddedPage(album, 'album')!
  expect(first.total).toBe(60)
  expect(first.items).toHaveLength(50)
  expect(albumFromApi(album, [...first.items, ...page2.items], 60)).toEqual(await example('album'))
})
it('maps a playlist holding a song, a podcast episode and two local files', async () => {
  const playlist = await fixture('api/playlist-mixed')
  const first = embeddedPage(playlist, 'playlist')!
  const got = playlistFromApi(playlist, first.items, first.total)!
  const want = await example('playlist')
  // The episode's cover is a different rendition of the same image on the
  // two paths, so compare everything but that one URL.
  expect(got.tracks[1]!.album!.image).toMatch(/^https:\/\/i\.scdn\.co\/image\//)
  got.tracks[1]!.album!.image = want.tracks[1].album.image
  expect(got).toEqual(want)
})
```

`example(name)` reads `docs/examples/{name}.json`; `fixture(name)` reads `tests/fixtures/{name}.json`. If the album comparison fails only on a field where the API legitimately differs from the browser (report which), narrow that one assertion the way the playlist test does and say so in your report; do not edit `docs/examples/`.

Plus, with hand-built inputs:

```ts
it('reads the standalone items page the same as the embedded one')            // playlist-mixed-items.json → same tracks
it('accepts `track` as the payload key when `item` is absent')
it('counts a null item as unresolved')
it('counts an item of an unknown type as unresolved')
it('marks a listing short of its total as not complete')                       // 2 entries, total 3 → complete false, declaredItems 3
it('returns null for a track with no name, and for one with no named artist')
it('returns null, without throwing, for null, a string, an array and {}')      // all four functions
it('embeddedPage returns null when items is not an array or total is not a number')
```

- [ ] **Step 2:** Run `npx vitest run tests/spotify-api-map.test.ts`; expect FAIL (module missing).
- [ ] **Step 3:** Implement `src/spotify-api-map.ts`. `src/normalize.ts` has `asRecord` / `asString` / `asArray` helpers in the style to follow; write local equivalents rather than exporting those.
- [ ] **Step 4:** Run `npx vitest run tests/spotify-api-map.test.ts tests/examples.test.ts && npx tsc --noEmit`; expect PASS.
- [ ] **Step 5:** Commit the module, its test and `tests/fixtures/api/`: `feat: map Spotify Web API responses to the wire shapes`.

---

### Task 3: The API client

**Files:**
- Create: `src/spotify-api.ts`
- Create: `tests/spotify-api.test.ts`

**Interfaces:**
- Consumes: Task 2's four functions.
- Produces:

```ts
export type ApiOutcome =
  | 'served' | 'not_found' | 'forbidden' | 'rate_limited' | 'cooling_down'
  | 'timeout' | 'incomplete' | 'empty' | 'error'

/** Every failure of an API attempt. `outcome` is never 'served'. */
export class ApiAttemptError extends Error {
  readonly outcome: Exclude<ApiOutcome, 'served'>
  readonly status: number | null   // the HTTP status that caused it, when one did
}

export type SpotifyApi = {
  resolve(kind: 'track' | 'album' | 'playlist', id: string): Promise<Track | Album | Playlist>
}

export function createSpotifyApi(
  opts: { clientId: string; clientSecret: string; timeoutMs: number },
  deps?: { fetch?: typeof fetch; now?: () => number },   // now() in ms; defaults: global fetch, Date.now
): SpotifyApi

export const API_MAX_PAGES = 40
export const PLAYLIST_PAGE_SIZE = 100   // measured maximum
export const ALBUM_PAGE_SIZE = 50       // measured maximum; 51 is a 400
```

Behaviour:

- **Token.** `POST https://accounts.spotify.com/api/token`, body `grant_type=client_credentials`, header `Authorization: Basic base64(clientId:clientSecret)`, `Content-Type: application/x-www-form-urlencoded`. Reused until 60 s before `expires_in`. Concurrent `resolve` calls with no token share one request. A non-200 or malformed token response → `ApiAttemptError('forbidden')` for a 400/401/403, `'error'` otherwise, and opens a 60 s cool-down.
- **Requests.** `GET https://api.spotify.com/v1/...` with `Authorization: Bearer`. Track: `/tracks/{id}`. Album: `/albums/{id}`, then `/albums/{id}/tracks?limit=50&offset=N` for N = 50, 100, … below `total`. Playlist: `/playlists/{id}`, then `/playlists/{id}/items?limit=100&offset=N` for N = 100, 200, … below `total`. The first page is the embedded one (`embeddedPage`). Remaining pages are fetched at most 4 at a time and assembled in offset order.
- **Status mapping.** 404 → `not_found`. 401 → discard the token, fetch a new one and retry that request once; a second 401 → `forbidden`. 403 → `forbidden`. 429 → `rate_limited`, and open a cool-down of `Retry-After` seconds clamped to 1..300 (30 when missing or not a number). Any other non-200, a network error, or JSON that fails to parse → `error`.
- **Cool-down.** While one is open, `resolve` throws `cooling_down` without calling `fetch`.
- **Completeness.** `embeddedPage` null, or a mapping function returning null → `error`. `total === 0` → `empty`. More than `API_MAX_PAGES` pages needed → `incomplete`, decided before fetching any further page. Result with `complete === false` → `incomplete`.
- **Timeout.** One `AbortSignal.timeout(opts.timeoutMs)` covers the whole `resolve` call (token and every page) and is passed to every `fetch`. When it fires → `timeout`. The promise must settle at the timeout even if a fake `fetch` ignores the signal.
- **Secrets.** No `ApiAttemptError.message` contains the client secret, the Basic header value or an access token. Messages name the endpoint path and status only.

- [ ] **Step 1: Write failing tests** in `tests/spotify-api.test.ts` with a scripted fake `fetch` (a function recording `{ url, init }` and answering from a route table with `new Response(JSON.stringify(body), { status, headers })`) and a settable `now`. Use the Task 2 fixtures for bodies. Required tests, each asserting on what was requested as well as what came back:

```ts
it('resolves a track with one token request and one API request')
it('sends the client credentials as a Basic header and never in the URL')
it('reuses the token across calls and fetches a new one 60 s before it expires')
it('shares one token request between concurrent first calls')
it('pages an album: the embedded 50, then offset=50, and returns all 60 complete')
it('pages a playlist past the embedded first hundred, in offset order even when later pages answer first')  // total 250 built by hand
it('fetches no more than four pages at once')
it('throws not_found on a 404 and carries the status')
it('retries once with a fresh token on a 401, and throws forbidden when the second is also 401')
it('throws forbidden on a 403')                       // the old /tracks path's answer
it('throws rate_limited on a 429 and then cooling_down without fetching until Retry-After has passed')
it('clamps a missing, junk or huge Retry-After to 30, 30 and 300 seconds')
it('throws forbidden when the token endpoint refuses the key, and does not ask again for 60 s')
it('throws incomplete when a page comes back short of the declared total')
it('throws incomplete without fetching pages when the listing needs more than API_MAX_PAGES')
it('throws empty for a listing whose total is 0')
it('throws error for a 200 whose body is not the expected shape')
it('throws error for a body that is not JSON, and for a fetch that rejects')
it('throws timeout when a request outlives timeoutMs, even if fetch ignores the abort signal')   // timeoutMs: 50, real timers
it('never puts the secret or a token in an error message')   // run every failing scenario above, assert on message and String(err)
```

- [ ] **Step 2:** Run `npx vitest run tests/spotify-api.test.ts`; expect FAIL (module missing).
- [ ] **Step 3:** Implement `src/spotify-api.ts`.
- [ ] **Step 4:** Run `npx vitest run tests/spotify-api.test.ts && npx tsc --noEmit`; expect PASS.
- [ ] **Step 5:** Commit `feat: a Spotify Web API client with paging, cool-down and one deadline`.

---

### Task 4: API first, browser second

**Files:**
- Modify: `src/server.ts` (`ServerDeps`, `timedExtract`'s call site in `handleEntity`, the `onResponse` log hook)
- Modify: `src/metrics.ts`
- Modify: `src/index.ts`
- Test: `tests/server.test.ts`, `tests/index.test.ts` (only if it needs the new dep)

**Interfaces:**
- Consumes: `SpotifyApi`, `ApiAttemptError`, `ApiOutcome`, `createSpotifyApi` from Task 3; `cfg.spotifyApi` from Task 1.
- Produces:
  - `ServerDeps.api?: SpotifyApi` (absent = fast path off).
  - `metrics.ts`: `apiAttempts` Counter `sleevenote_api_attempts_total` labels `type`, `outcome`; `apiDuration` Histogram `sleevenote_api_duration_seconds` label `outcome` (`served` or `failed`), buckets `[0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15]`.
  - Response header `X-Source: api | browser` on a response this request itself produced (a cache `miss`); absent on hits and on waiters.
  - The `request completed` log line gains `source` (the header's value, `undefined` when absent).

Behaviour, inside the function passed as `produce` to `withCache`:

1. If `deps.api` is absent: exactly today's `timedExtract(kind, id)`, and `X-Source: browser`.
2. Otherwise time `deps.api.resolve(kind, id)`. On success: count `outcome: 'served'`, set `X-Source: api`, return the value. `scrapeDuration` is not touched.
3. On `ApiAttemptError`: count its `outcome`, log at info `{ kind, id, outcome, status }` with message `api attempt failed, falling back to the browser`, then run the browser with what is left of the budget: `deps.extract(kind, id, pool, { ...cfg, produceBudgetMs: cfg.produceBudgetMs - elapsedMs })` under the `scrapeDuration` timer, and set `X-Source: browser`.
4. Any other throw from `resolve` (a bug) is treated the same as `outcome: 'error'`: it must not fail the request while the browser can still answer.

`withCache` keeps receiving the full `cfg.produceBudgetMs`; only the browser's share shrinks, so the single-flight lock still bounds the whole produce. Whatever the browser then returns or throws is handled exactly as today, including `NotFoundError` writing the negative cache.

`src/index.ts` `main()`: build the client only when `cfg.spotifyApi` is non-null and pass it as `api`; log one info line at startup saying whether the API fast path is on (never the id or secret).

- [ ] **Step 1: Write failing tests** in `tests/server.test.ts`, using its existing helpers (silent logger / log recorder, `MemoryStore`, fake `extract`, `counterValue`). A fake `api` is `{ resolve: async () => value }` or one that throws `new ApiAttemptError(...)` (check the constructor Task 3 shipped).

```ts
it('serves a track from the API without calling extract, and says so in X-Source')
it('falls back to extract when the API attempt fails, for each outcome')            // it.each over the eight failure outcomes; 200, X-Source: browser, extract called once
it('answers 404 and writes the negative cache only on the browser\'s word')         // api throws not_found, extract throws NotFoundError → 404; second request is X-Cache: negative and calls neither
it('still answers from the browser when the API throws something that is not an ApiAttemptError')
it('hands the browser the budget the API attempt left')                              // api takes ~50 ms then fails; captured cfg.produceBudgetMs < cfg.produceBudgetMs passed to buildServer, and > that minus 5000
it('never calls the API when none is configured')                                   // no api dep → X-Source: browser
it('does not call the API on a cache hit, and sends no X-Source')
it('counts each attempt by type and outcome')                                        // apiAttempts before/after for served and for forbidden
it('leaves the scrape histogram alone when the API serves')                          // scrapeDuration sample count unchanged
it('fans an API-served playlist\'s tracks out into the track cache')                 // then GET /v1/track/<one of them> is X-Cache: fresh with no api/extract call
it('logs the fallback reason, and the source on the request line')                   // recorder: one line with outcome+status, request line has source
it('a strict caller still gets 502 for a browser partial after an API fallback')     // api throws incomplete, extract returns complete:false, no ?partial=allow → 502
```

- [ ] **Step 2:** Run `npx vitest run tests/server.test.ts`; expect the new tests to fail.
- [ ] **Step 3:** Implement the metrics, the produce composition, the header and log field, and the `index.ts` wiring.
- [ ] **Step 4:** Run `npm test && npx tsc --noEmit`; expect the whole offline suite to PASS.
- [ ] **Step 5:** Commit `feat: try the Spotify Web API before the browser`.

---

### Task 5: Live parity check, docs, compose, version

**Files:**
- Create: `tests/live.api.test.ts`
- Modify: `package.json` (`"version": "0.7.0"`; add script `"test:live:api": "SLEEVENOTE_LIVE=1 vitest run tests/live.api.test.ts"`), `package-lock.json` (version fields only, via `npm install --package-lock-only`)
- Modify: `docker-compose.yml`, `README.md`, `docs/design-notes.md`

**Interfaces:**
- Consumes: `createSpotifyApi`, `loadConfig`, `createPool`, `extract`.

- [ ] **Step 1:** Write `tests/live.api.test.ts`. Gate: `describe.skipIf(!(process.env.SLEEVENOTE_LIVE === '1' && process.env.SPOTIFY_CLIENT_ID && process.env.SPOTIFY_CLIENT_SECRET))`. The existing `test:live` script and the release workflow run only `tests/live.smoke.test.ts`, so this file never runs in CI or the release gate; leave both workflows untouched. For track `2h8wlptrZOjSnZQKoNnLge`, album `5s5svl5DzlSmEvkjuL8Upw` and playlist `3tlExkExp1aaYcU91Qhp79`, resolve once through the API client and once through `extract` (pool of 1, closed in `afterAll`, timeouts generous as in `live.smoke.test.ts`) and assert:
  - track: `toEqual`.
  - album and playlist: same `name`, `declaredItems`, `unresolvedItems`, `complete`, and the same ordered list of `tracks.map(t => [t.id, t.name, t.durationMs, t.url, t.artists.map(a => a.id)])`.
  - one editorial playlist, `37i9dQZF1DXcBWIGoYBM5M`: the API attempt rejects with an `ApiAttemptError` (any outcome). This documents the case the browser exists for.
- [ ] **Step 2:** Run `npx vitest run tests/live.api.test.ts`; expect every test SKIPPED (no credentials in the environment). Do not go looking for credentials; the controller runs it live.
- [ ] **Step 3:** `docker-compose.yml`: add to the `sleevenote` service's `environment`, with a comment saying both are optional and that unset means browser only:

```yaml
      SPOTIFY_CLIENT_ID: ${SPOTIFY_CLIENT_ID:-}
      SPOTIFY_CLIENT_SECRET: ${SPOTIFY_CLIENT_SECRET:-}
```

- [ ] **Step 4:** Docs. `README.md`: in the configuration section add the three variables (`SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_API_TIMEOUT_MS` default 15000), and a short section "Optional: the Web API fast path" covering what it serves (tracks, albums, user playlists, in under a second), what it cannot (Spotify-owned editorial playlists; anything the key is refused), that every API failure falls back to the browser, the `X-Source` header, and the two new metrics. Keep the claim that no key is required. `docs/design-notes.md`: add a section recording the decisions and their reasons: only the browser decides not-found; the API never serves a short or empty listing; the browser's budget is what the API attempt left; the 2026-12-12 measurements from the spec, including that the February 2026 changelog says playlist items are for the user's own playlists and the key returned another user's anyway.
- [ ] **Step 5:** Bump the version, then run `npm test && npx tsc --noEmit`; expect PASS (`tests/version.test.ts` reads `package.json`).
- [ ] **Step 6:** Commit `feat: 0.7.0 -- optional Spotify Web API fast path; live parity check and docs`.
