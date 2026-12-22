import { describe, it, expect, beforeEach } from 'vitest'
import { DEFAULT_HASHES, hashFor, notePathfinderRequest, requestBody, resetLearnedHashes } from '../src/pathfinder-ops.js'

const HASH = 'a'.repeat(64)
const body = (operationName: unknown, sha256Hash: unknown) => ({
  variables: {},
  operationName,
  extensions: { persistedQuery: { version: 1, sha256Hash } },
})

beforeEach(() => resetLearnedHashes())

describe('pathfinder operations', () => {
  it('learns the hash a request carried, and it wins over an override and the default', () => {
    expect(hashFor('getTrack')).toBe(DEFAULT_HASHES['getTrack'])
    expect(hashFor('getTrack', { getTrack: 'b'.repeat(64) })).toBe('b'.repeat(64))
    expect(notePathfinderRequest(body('getTrack', HASH))).toBe(true)
    expect(hashFor('getTrack', { getTrack: 'b'.repeat(64) })).toBe(HASH)
  })

  it('learns operations it does not issue too, harmlessly', () => {
    expect(notePathfinderRequest(body('fetchExtractedColors', HASH))).toBe(true)
    expect(hashFor('fetchExtractedColors')).toBe(HASH)
  })

  it.each([
    ['null', null],
    ['a string', 'getTrack'],
    ['no operation name', body(undefined, HASH)],
    ['no extensions', { operationName: 'getTrack' }],
    ['a hash that is not sha256 hex', body('getTrack', 'not-a-hash')],
    ['an uppercase hash', body('getTrack', 'A'.repeat(64))],
  ])('ignores a body with %s, and never throws', (_label, b) => {
    expect(notePathfinderRequest(b)).toBe(false)
    expect(hashFor('getTrack')).toBe(DEFAULT_HASHES['getTrack'])
  })

  it('builds the web player body, with the window merged into the variables', () => {
    expect(requestBody('playlist', 'pid', { offset: 100, limit: 100 })).toEqual({
      variables: { uri: 'spotify:playlist:pid', offset: 100, limit: 100, enableWatchFeedEntrypoint: false },
      operationName: 'fetchPlaylist',
      extensions: { persistedQuery: { version: 1, sha256Hash: DEFAULT_HASHES['fetchPlaylist'] } },
    })
    expect(requestBody('track', 'tid', null)?.variables).toEqual({ uri: 'spotify:track:tid' })
  })
})
