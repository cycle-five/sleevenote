// Maps Spotify Web API responses to the wire shapes the browser path already
// produces. Pure and total: every function takes `unknown` and answers null
// rather than throw, so a changed API shape falls back to the browser instead
// of failing the request.
import type { Artist, Track, Album, Playlist } from './types.js'

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}
function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}
function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function asArray(v: unknown): unknown[] | null {
  return Array.isArray(v) ? v : null
}

function firstImage(rec: Record<string, unknown>): string | null {
  const first = asRecord(asArray(rec['images'])?.[0])
  return first ? asString(first['url']) : null
}

// Built, never read from `external_urls`: that field is absent or odd on some
// payloads (an episode's album link says /album/), and the browser path builds
// these too.
const url = (kind: 'track' | 'album' | 'playlist' | 'episode', id: string) => `https://open.spotify.com/${kind}/${id}`

function artistsFrom(v: unknown): Artist[] {
  const out: Artist[] = []
  for (const a of asArray(v) ?? []) {
    const rec = asRecord(a)
    const name = rec ? asString(rec['name']) : null
    if (rec && name) out.push({ name, id: asString(rec['id']) })
  }
  return out
}

type AlbumRef = NonNullable<Track['album']>

function albumRef(v: unknown): AlbumRef | null {
  const rec = asRecord(v)
  const name = rec ? asString(rec['name']) : null
  if (!rec || !name) return null
  return { name, id: asString(rec['id']), image: firstImage(rec) }
}

export function trackFromApi(raw: unknown): Track | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = asString(rec['id'])
  const name = asString(rec['name'])
  if (!id || !name) return null
  const artists = artistsFrom(rec['artists'])
  if (artists.length === 0) return null
  return {
    id,
    type: 'track',
    name,
    artists,
    album: albumRef(rec['album']),
    durationMs: asNumber(rec['duration_ms']),
    url: url('track', id),
  }
}

function episodeFromApi(rec: Record<string, unknown>): Track | null {
  const id = asString(rec['id'])
  const name = asString(rec['name'])
  // The API fills `artists[0].name` with null for a show; the show is `album`.
  const show = albumRef(rec['album'])
  if (!id || !name || !show) return null
  return {
    id,
    type: 'track',
    name,
    artists: [{ name: show.name, id: show.id }],
    album: show,
    durationMs: asNumber(rec['duration_ms']),
    url: url('episode', id),
  }
}

export function embeddedPage(container: unknown, kind: 'album' | 'playlist'): { items: unknown[]; total: number } | null {
  const rec = asRecord(container)
  if (!rec) return null
  const page = asRecord(kind === 'album' ? rec['tracks'] : (rec['items'] ?? rec['tracks']))
  if (!page) return null
  const items = asArray(page['items'])
  const total = asNumber(page['total'])
  return items && total !== null ? { items, total } : null
}

export function albumFromApi(album: unknown, trackItems: unknown[], total: number): Album | null {
  const rec = asRecord(album)
  if (!rec) return null
  const id = asString(rec['id'])
  const name = asString(rec['name'])
  if (!id || !name) return null

  // Simplified tracks carry no `album`, and stay null: an album lists its
  // tracks that way on the browser path too, and fan-out enriches them.
  const tracks: Track[] = []
  let unresolvedItems = 0
  for (const item of trackItems) {
    const track = trackFromApi(item)
    if (track) tracks.push(track)
    else unresolvedItems++
  }
  return {
    id,
    type: 'album',
    name,
    artists: artistsFrom(rec['artists']),
    image: firstImage(rec),
    url: url('album', id),
    tracks,
    unresolvedItems,
    declaredItems: total,
    complete: tracks.length + unresolvedItems === total,
  }
}

export function playlistFromApi(playlist: unknown, entries: unknown[], total: number): Playlist | null {
  const rec = asRecord(playlist)
  if (!rec) return null
  const id = asString(rec['id'])
  const name = asString(rec['name'])
  if (!id || !name) return null

  const owner = asRecord(rec['owner'])
  const tracks: Track[] = []
  let unresolvedItems = 0
  for (const entry of entries) {
    const e = asRecord(entry)
    const payload = e && e['is_local'] !== true ? asRecord(e['item'] ?? e['track']) : null
    let track: Track | null = null
    if (payload && asString(payload['id'])) {
      const type = payload['type']
      if (type === 'track') track = trackFromApi(payload)
      else if (type === 'episode') track = episodeFromApi(payload)
    }
    if (track) tracks.push(track)
    else unresolvedItems++
  }
  return {
    id,
    type: 'playlist',
    name,
    owner: owner ? asString(owner['display_name']) : null,
    image: firstImage(rec),
    url: url('playlist', id),
    tracks,
    unresolvedItems,
    declaredItems: total,
    complete: tracks.length + unresolvedItems === total,
  }
}
