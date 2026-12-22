// The pathfinder operations the direct path issues, and where their
// persisted-query hashes come from. See docs/design-notes.md ("The direct
// path's hashes are learned, not owned").
//
// A persisted query is addressed by the sha256 of its text, which Spotify
// rotates when it redeploys the web player. A hash that has rotated answers
// `PersistedQueryNotFound`, and the direct path gives way to the browser. The
// browser is also what keeps the hashes current: every pathfinder request it
// sees passes through `notePathfinderRequest`, so the operations the web
// player issues today replace the defaults below the first time a page
// loads. The defaults only have to be right until then.

export type DirectKind = 'track' | 'album' | 'playlist'

export type Operation = {
  name: string
  /** Variables for the first window. Listings add `offset` and `limit`. */
  variables: (id: string) => Record<string, unknown>
  /** The window size asked for; null for a track, which has no listing. */
  limit: number | null
}

// Variables as the web player sends them. The limits are the web player's
// own first windows, so a window Spotify has honoured before.
export const OPERATIONS: Record<DirectKind, Operation> = {
  track: {
    name: 'getTrack',
    variables: (id) => ({ uri: `spotify:track:${id}` }),
    limit: null,
  },
  album: {
    name: 'getAlbum',
    variables: (id) => ({ uri: `spotify:album:${id}`, locale: '', offset: 0, limit: 50 }),
    limit: 50,
  },
  playlist: {
    name: 'fetchPlaylist',
    variables: (id) => ({ uri: `spotify:playlist:${id}`, offset: 0, limit: 100, enableWatchFeedEntrypoint: false }),
    limit: 100,
  },
}

// Seed values, last seen working in June 2026 (SpotifyScraper v3.9.2's
// table). Expected to go stale; the registry below is what keeps them fresh.
export const DEFAULT_HASHES: Readonly<Record<string, string>> = {
  getTrack: '612585ae06ba435ad26369870deaae23b5c8800a256cd8a57e08eddc25a37294',
  getAlbum: 'b9bfabef66ed756e5e13f68a942deb60bd4125ec1f1be8cc42769dc0259b4b10',
  fetchPlaylist: 'a65e12194ed5fc443a1cdebed5fabe33ca5b07b987185d63c72483867ad13cb4',
}

const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * Hashes learned at runtime, by operation name. Process-local on purpose: a
 * replica that has not loaded a page yet uses the defaults, and a wrong hash
 * costs one fast failure before the browser answers and teaches it.
 */
const learned = new Map<string, string>()

/** The hash to send for `name`: learned, else overridden, else the default. */
export function hashFor(name: string, overrides: Readonly<Record<string, string>> = {}): string | null {
  return learned.get(name) ?? overrides[name] ?? DEFAULT_HASHES[name] ?? null
}

/**
 * Remember the operation a pathfinder request carried. Takes an unvalidated
 * request body and never throws: it runs inside a Playwright request handler,
 * where a throw would be swallowed at best. Returns whether it learned
 * anything, for tests.
 */
export function notePathfinderRequest(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false
  const rec = body as Record<string, unknown>
  const name = rec['operationName']
  if (typeof name !== 'string' || name === '') return false
  const ext = rec['extensions']
  if (ext === null || typeof ext !== 'object') return false
  const pq = (ext as Record<string, unknown>)['persistedQuery']
  if (pq === null || typeof pq !== 'object') return false
  const hash = (pq as Record<string, unknown>)['sha256Hash']
  if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) return false
  learned.set(name, hash)
  return true
}

/** Forget what was learned. For tests. */
export function resetLearnedHashes(): void {
  learned.clear()
}

/** The POST body for one window of `kind`'s operation, or null when no hash is known. */
export function requestBody(
  kind: DirectKind,
  id: string,
  window: { offset: number; limit: number } | null,
  overrides: Readonly<Record<string, string>> = {},
): Record<string, unknown> | null {
  const op = OPERATIONS[kind]
  const hash = hashFor(op.name, overrides)
  if (hash === null) return null
  const variables = { ...op.variables(id), ...(window ?? {}) }
  return {
    variables,
    operationName: op.name,
    extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
  }
}
