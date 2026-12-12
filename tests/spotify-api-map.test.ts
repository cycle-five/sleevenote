import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { trackFromApi, albumFromApi, playlistFromApi, embeddedPage } from '../src/spotify-api-map.js'

async function fixture(name: string): Promise<any> {
  return JSON.parse(await readFile(`tests/fixtures/${name}.json`, 'utf8'))
}
async function example(name: string): Promise<any> {
  return JSON.parse(await readFile(`docs/examples/${name}.json`, 'utf8'))
}

const apiTrack = (id: string, name = `t${id}`) => ({
  type: 'track',
  id,
  name,
  duration_ms: 1000,
  artists: [{ name: 'A', id: 'a1' }],
  album: { name: 'Al', id: 'al1', images: [{ url: 'https://i.scdn.co/image/x' }] },
})
const pl = (n: number) => ({ id: 'p1', name: 'P', owner: { display_name: 'O' }, images: [], items: { items: [], total: n } })

describe('spotify-api-map', () => {
  it('maps a track to exactly the documented wire example', async () => {
    expect(trackFromApi(await fixture('api/track'))).toEqual(await example('track'))
  })

  it('maps an album and its second page to exactly the documented wire example', async () => {
    const album = await fixture('api/album')
    const page2 = await fixture('api/album-tracks-page2')
    const first = embeddedPage(album, 'album')!
    expect(first.total).toBe(60)
    expect(first.items).toHaveLength(50)
    const got = albumFromApi(album, [...first.items, ...page2.items], 60)!
    const want = await example('album')
    // The browser path leaves a listed album track's own `album` null; the API
    // path fills it from the album, so compare everything but that field.
    for (const t of got.tracks) {
      expect(t.album).toEqual({ name: album.name, id: album.id, image: album.images[0].url })
      t.album = null
    }
    expect(got).toEqual(want)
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

  it('reads the standalone items page the same as the embedded one', async () => {
    const playlist = await fixture('api/playlist-mixed')
    const page = await fixture('api/playlist-mixed-items')
    const embedded = embeddedPage(playlist, 'playlist')!
    const a = playlistFromApi(playlist, embedded.items, embedded.total)!
    const b = playlistFromApi(playlist, page.items, page.total)!
    expect(b.tracks).toEqual(a.tracks)
  })

  it('accepts `track` as the payload key when `item` is absent', () => {
    const got = playlistFromApi(pl(1), [{ is_local: false, track: apiTrack('t1') }], 1)!
    expect(got.tracks.map((t) => t.id)).toEqual(['t1'])
    expect(got.unresolvedItems).toBe(0)
  })

  it('counts a null item as unresolved', () => {
    const got = playlistFromApi(pl(2), [{ item: null }, { item: apiTrack('t1') }], 2)!
    expect(got.unresolvedItems).toBe(1)
    expect(got.tracks).toHaveLength(1)
    expect(got.complete).toBe(true)
  })

  it('counts an item of an unknown type as unresolved', () => {
    const got = playlistFromApi(pl(1), [{ item: { ...apiTrack('t1'), type: 'chapter' } }], 1)!
    expect(got.unresolvedItems).toBe(1)
    expect(got.tracks).toHaveLength(0)
  })

  it('counts a local file, and an episode with no show name, as unresolved', () => {
    const episode = { type: 'episode', id: 'e1', name: 'E', duration_ms: 5, album: { type: 'show', id: 's1', name: null, images: [] } }
    const got = playlistFromApi(pl(2), [{ is_local: true, item: apiTrack('t1') }, { item: episode }], 2)!
    expect(got.unresolvedItems).toBe(2)
    expect(got.tracks).toHaveLength(0)
  })

  it('marks a listing short of its total as not complete', () => {
    const got = playlistFromApi(pl(3), [{ item: apiTrack('t1') }, { item: apiTrack('t2') }], 3)!
    expect(got.complete).toBe(false)
    expect(got.declaredItems).toBe(3)
  })

  it('returns null for a track with no name, and for one with no named artist', () => {
    expect(trackFromApi({ ...apiTrack('t1'), name: '' })).toBeNull()
    expect(trackFromApi({ ...apiTrack('t1'), artists: [] })).toBeNull()
    expect(trackFromApi({ ...apiTrack('t1'), artists: [{ name: null, id: 'x' }] })).toBeNull()
  })

  it('returns null, without throwing, for null, a string, an array and {}', () => {
    for (const bad of [null, 'x', [], {}]) {
      expect(trackFromApi(bad)).toBeNull()
      expect(albumFromApi(bad, [], 0)).toBeNull()
      expect(playlistFromApi(bad, [], 0)).toBeNull()
      expect(embeddedPage(bad, 'album')).toBeNull()
      expect(embeddedPage(bad, 'playlist')).toBeNull()
    }
  })

  it('embeddedPage returns null when items is not an array or total is not a number', () => {
    expect(embeddedPage({ tracks: { items: 'x', total: 1 } }, 'album')).toBeNull()
    expect(embeddedPage({ tracks: { items: [], total: '1' } }, 'album')).toBeNull()
    expect(embeddedPage({ items: { items: [], total: 'x' } }, 'playlist')).toBeNull()
  })

  it('embeddedPage falls back to playlist.tracks', () => {
    expect(embeddedPage({ tracks: { items: [1], total: 1 } }, 'playlist')).toEqual({ items: [1], total: 1 })
  })
})
