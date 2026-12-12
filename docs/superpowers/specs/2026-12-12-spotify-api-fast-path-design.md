# Spotify Web API fast path

Date: 2026-12-12. Approved by the owner in conversation the same day.

## Why

A cold resolve through the browser takes 8–15 s and, on a bad day, the whole
150 s budget. A Spotify client-credentials key is available again. Measured
on 2026-12-12 with that key:

| Call | Result |
|---|---|
| `GET /v1/tracks/{id}` | 200 in ~0.4 s |
| `GET /v1/albums/{id}` and `/albums/{id}/tracks` | 200; tracks page 50 at a time |
| `GET /v1/playlists/{id}` and `/playlists/{id}/items` | 200 for a user playlist (16 of 16) |
| `GET /v1/playlists/{id}/tracks` (the old path) | 403 |
| `/playlists/{id}/items` for a Spotify-owned editorial playlist | 404 (its metadata loads) |

So the API answers tracks, albums and user playlists in well under a second,
and cannot answer editorial playlists. Spotify's February 2026 changelog also
says playlist items are returned only for the user's own playlists; the key
returns another user's playlist today, and that may be tightened.

## Goals

- On a cache miss, try the Web API first and serve its answer when it is
  whole.
- Fall back to the browser on any API failure, so a tightened or revoked key
  degrades to exactly today's behaviour.
- Stay a keyless service by default: with no key configured nothing changes.
- Make it visible which path served a request and why the API was skipped.

## Non-goals

- No change to the HTTP contract, the JSON shapes, or the cache format.
  cracktunes is not touched.
- No user-authorised (OAuth) flows, no recommendation-style endpoints.
- No API-only mode. The browser stays the authority.

## Anti-goals

- The API path must never turn a resolvable link into a failure. Only the
  browser decides `not_found` (and writes the negative cache); an API 404 is
  a reason to fall back, nothing more.
- The API path must never serve a short listing. A listing it cannot page to
  the end falls back to the browser, which owns partial listings.
- The client secret and tokens never appear in a log line, a metric label or
  an error message.

## Approaches

1. **API first inside sleevenote, browser as fallback (chosen).** One Spotify
   seam for every consumer; the four failure kinds keep their meaning.
2. **Call the API from cracktunes.** Adds a second Spotify path and a second
   set of failure handling to the bot. Rejected.
3. **Race the API against the browser.** Spends a browser context on every
   request to save nothing when the API answers in 0.4 s. Rejected.

## Design

**Configuration.** `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`, both
optional. Both set: the fast path is on. Neither set: off. Exactly one set:
`loadConfig` throws, because a half-configured key is an operator mistake
that should not look like "off". `SPOTIFY_API_TIMEOUT_MS` (default 15 000)
bounds one whole API attempt, token fetch and every page included.

**Module.** A new `src/spotify-api.ts` holding a client built from the config
and an injectable `fetch`:

- Token: `POST https://accounts.spotify.com/api/token` with
  `grant_type=client_credentials`; kept in memory until shortly before
  `expires_in`; concurrent callers share one refresh; a 401 from the API
  discards the token and retries the call once.
- Track: `GET /v1/tracks/{id}`.
- Album: `GET /v1/albums/{id}`, then `/albums/{id}/tracks?limit=50&offset=…`
  until `total` is reached. Each track in the listing carries `album: null`, as
  the browser path's album listing does; fan-out fills it in when caching.
- Playlist: `GET /v1/playlists/{id}` for name, owner and image, then
  `/playlists/{id}/items?limit=…&offset=…` until `total` is reached. Each
  entry's payload is under `item` (the measured shape; `track` is accepted
  as a fallback key). A track maps to a `Track`. An episode maps the way the
  browser path maps one: url `/episode/{id}`, the show as sole artist and as
  album. A local file, a null item, or anything else counts in
  `unresolvedItems`.
- `declaredItems` is the API's `total`; `complete` is
  `tracks.length + unresolvedItems === total`, the same rule normalize.ts
  applies. If that is false, or a page fails, the attempt fails.
- An empty listing (total 0) falls back, so the browser keeps owning what
  an empty listing means.
- A page cap, like the browser path's `MAX_PAGES`, bounds a listing. A
  listing longer than the cap falls back.
- A 429 opens a cool-down for `Retry-After` seconds (bounded), during which
  the API is skipped without a request.

Output must match the browser path's shapes field for field: same `url`
construction, artists as `{ name, id }`, `album` as `{ name, id, image }`,
`durationMs`.

**Wiring.** The API attempt runs inside the same `produce()` the cache's
single-flight lock covers, ahead of `extract`, and its time counts against
`produceBudgetMs` so the lock's TTL still bounds the whole produce. Failure
of the attempt is caught there and logged at info with its reason; `extract`
then runs as today. The scrape-duration histogram keeps measuring the browser
only.

**Visibility.** A counter `sleevenote_api_attempts_total{type, outcome}`
with a small closed set of outcomes (served, not_found, forbidden,
rate_limited, cooling_down, timeout, incomplete, empty, error), and a duration
histogram for API attempts. The request log line gains the source that
produced a miss.

**Tests.** Offline, with a fake `fetch`: the mapping for each kind against
recorded API fixtures; paging; episodes and local files; token reuse, refresh
and the 401 retry; every failure falling back to `extract`; nothing
configured meaning `fetch` is never called; the secret absent from logs. A
live test, opt-in and skipped without credentials, compares the API result
with the browser result for one track, one album and one user playlist. CI
and the release gate get no Spotify secret.

**Docs.** README and `docs/design-notes.md` say the key is optional and what
it changes. The package description stays true: no key is required.

## Left to the builder

Names, the exact page sizes (verify the playlist items maximum live), the
token-expiry margin, the cool-down bounds, and how the API deadline is
threaded into `produce()`.

## Rollout

Minor release 0.7.0; the tag push publishes. Key added to the homelab env for
TuneTitan first, then production, each with an exact image pin.
