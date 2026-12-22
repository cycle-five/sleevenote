import { describe, it, expect } from 'vitest'
import { loadConfig } from '../src/config.js'

describe('loadConfig: the browser manager', () => {
  it('defaults every knob', () => {
    expect(loadConfig({})).toMatchObject({
      browserMaxAgeMs: 21_600_000,
      browserMaxLeases: 1000,
      browserMaxMemoryMb: 2048,
      browserCheckIntervalMs: 60_000,
      browserCloseTimeoutMs: 10_000,
      browserMaxRelaunchFailures: 5,
      poolWaitCapMs: 20_000,
    })
  })

  it('reads every knob from the environment', () => {
    expect(
      loadConfig({
        BROWSER_MAX_AGE_MS: '1000',
        BROWSER_MAX_LEASES: '3',
        BROWSER_MAX_MEMORY_MB: '100',
        BROWSER_CHECK_INTERVAL_MS: '50',
        BROWSER_CLOSE_TIMEOUT_MS: '200',
        BROWSER_MAX_RELAUNCH_FAILURES: '2',
        POOL_WAIT_CAP_MS: '300',
      }),
    ).toMatchObject({
      browserMaxAgeMs: 1000,
      browserMaxLeases: 3,
      browserMaxMemoryMb: 100,
      browserCheckIntervalMs: 50,
      browserCloseTimeoutMs: 200,
      browserMaxRelaunchFailures: 2,
      poolWaitCapMs: 300,
    })
  })

  it('accepts 0 for BROWSER_MAX_MEMORY_MB, which turns the memory trigger off', () => {
    expect(loadConfig({ BROWSER_MAX_MEMORY_MB: '0' }).browserMaxMemoryMb).toBe(0)
  })

  // Four existing suites shorten the budget without ever setting the cap. A
  // fixed 20s default plus a hard check would break every one of them -- and
  // any operator who did the same.
  it('derives the wait cap from a short budget rather than failing on a knob nobody set', () => {
    expect(loadConfig({ PRODUCE_BUDGET_MS: '5000' }).poolWaitCapMs).toBe(2500)
    expect(loadConfig({ PRODUCE_BUDGET_MS: '1' }).poolWaitCapMs).toBe(1)
  })

  it('refuses an explicit wait cap at or above the budget, which could never fire', () => {
    expect(() => loadConfig({ PRODUCE_BUDGET_MS: '5000', POOL_WAIT_CAP_MS: '5000' })).toThrow(/POOL_WAIT_CAP_MS/)
  })
})

describe('loadConfig: the Spotify API fast path', () => {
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
  it('never puts the secret in the message about half a key', () => {
    expect(() => loadConfig({ SPOTIFY_CLIENT_SECRET: 'hunter2-secret' })).not.toThrow(/hunter2-secret/)
  })
  // A compose file passes `${VAR:-}` through as ''.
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
})

describe('loadConfig: the direct path', () => {
  it('is on by default, with a ten second ceiling and no pinned hashes', () => {
    expect(loadConfig({}).direct).toEqual({ timeoutMs: 10_000, browserProfile: 'chrome_142', hashOverrides: {} })
  })
  it('turns off with DIRECT_FETCH=off, in any case', () => {
    expect(loadConfig({ DIRECT_FETCH: 'off' }).direct).toBeNull()
    expect(loadConfig({ DIRECT_FETCH: 'OFF' }).direct).toBeNull()
  })
  it('refuses a switch value it does not know rather than guessing', () => {
    expect(() => loadConfig({ DIRECT_FETCH: 'yes' })).toThrow(/DIRECT_FETCH/)
  })
  it('reads the timeout, the browser profile and pinned hashes', () => {
    const cfg = loadConfig({
      DIRECT_TIMEOUT_MS: '3000',
      DIRECT_BROWSER_PROFILE: 'firefox_139',
      DIRECT_HASH_GET_TRACK: 'c'.repeat(64),
    })
    expect(cfg.direct).toEqual({ timeoutMs: 3000, browserProfile: 'firefox_139', hashOverrides: { getTrack: 'c'.repeat(64) } })
  })
  it('refuses a pinned hash that is not a sha256', () => {
    expect(() => loadConfig({ DIRECT_HASH_FETCH_PLAYLIST: 'nope' })).toThrow(/DIRECT_HASH_FETCH_PLAYLIST/)
  })
  it('shrinks its default timeout with a short budget instead of refusing to start', () => {
    const cfg = loadConfig({ PRODUCE_BUDGET_MS: '5000' })
    expect(cfg.direct!.timeoutMs).toBeLessThan(5000 - cfg.poolWaitCapMs)
  })
  it('refuses an explicit timeout that, with the API attempt, leaves the browser no room', () => {
    expect(() => loadConfig({
      SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'sec',
      SPOTIFY_API_TIMEOUT_MS: '60000', DIRECT_TIMEOUT_MS: '60000', PRODUCE_BUDGET_MS: '130000',
    })).toThrow(/DIRECT_TIMEOUT_MS/)
  })
})
