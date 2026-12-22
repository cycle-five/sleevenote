import { loadConfig } from './config.js'
import { RedisStore } from './store.js'
import { createPool, type PoolOptions } from './browser.js'
import { extract } from './extract.js'
import { buildServer } from './server.js'
import { createSpotifyApi } from './spotify-api.js'
import { createDirect, loadWreqFetch, type DirectClient } from './direct.js'
import { buildInfo, browserLaunches, browserLaunchFailures } from './metrics.js'
import { readVersion } from './version.js'

export type ShutdownDeps = {
  app: { close: () => Promise<void> }
  pool: { close: () => Promise<void> }
  store: { close: () => Promise<void> }
}

/**
 * The order is load-bearing. `pool.close()` is a hard shutdown that
 * force-closes contexts with outstanding leases, so drain HTTP first, then
 * close the pool those requests were using, then the store nothing needs.
 * Closing the pool first kills requests mid-extraction.
 *
 * Exported so the ordering itself is testable with fakes recording call order.
 */
export async function shutdownSequence(deps: ShutdownDeps): Promise<void> {
  await deps.app.close()
  await deps.pool.close()
  await deps.store.close()
}

/**
 * How the pool reports to the process. It counts launches, and when the pool
 * gives up on the browser it exits non-zero, so the container restart policy
 * gives the service a clean start: a process answering 503 forever is an
 * outage nobody is told about. `exit` is injected so this is testable.
 */
export function poolOptionsFor(exit: (code: number) => void): PoolOptions {
  return {
    observer: {
      launched: ({ reason }) => browserLaunches.inc({ reason }),
      launchFailed: () => browserLaunchFailures.inc(),
    },
    onFatal: (err) => {
      // First line only, as extract.ts logs: Playwright folds a multi-line
      // call log into `message`.
      const firstLine = err.message.split('\n')[0] ?? err.message
      console.error(`[sleevenote] the pool gave up on the browser -- exiting so the container restarts: ${firstLine}`)
      exit(1)
    },
  }
}

async function main(): Promise<void> {
  const version = readVersion()
  buildInfo.set({ version }, 1)

  const cfg = loadConfig(process.env)
  const store = new RedisStore(cfg.redisUrl)
  const pool = await createPool(cfg, poolOptionsFor((code) => process.exit(code)))
  const api = cfg.spotifyApi === null ? undefined : createSpotifyApi(cfg.spotifyApi)
  // The direct path needs wreq-js's native binding. It is an optional
  // dependency, so a platform without one starts browser-only rather than not
  // at all -- and says so.
  let direct: DirectClient | undefined
  let directNote = 'direct path off: DIRECT_FETCH=off'
  if (cfg.direct !== null) {
    const http = await loadWreqFetch(cfg.direct.browserProfile)
    if (http === null) {
      directNote = 'direct path off: wreq-js or its native binding is not installed'
    } else {
      direct = createDirect(cfg.direct, { fetch: http })
      directNote = `direct path on: tried before the browser, as ${cfg.direct.browserProfile}`
    }
  }
  const app = buildServer({ cfg, store, pool, extract, api, direct })

  await app.listen({ port: cfg.port, host: '0.0.0.0' })
  app.log.info(`sleevenote ${version} listening on :${cfg.port}`)
  // Whether, never with what: the id and secret stay out of every line.
  app.log.info(
    api === undefined
      ? 'Spotify API fast path off: no client id configured, the browser answers everything'
      : 'Spotify API fast path on: the API is tried before the browser',
  )
  app.log.info(directNote)

  let shuttingDown = false
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    app.log.info(`${signal} received, draining in-flight requests`)
    try {
      await shutdownSequence({ app, pool, store })
      app.log.info('shutdown complete')
      process.exit(0)
    } catch (err) {
      app.log.error(err, 'error during shutdown')
      process.exit(1)
    }
  }

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM')
  })
  process.on('SIGINT', () => {
    void shutdown('SIGINT')
  })
}

// Only run when this module IS the entry point. Without the guard, importing
// `shutdownSequence` for a test would also connect to Redis and launch a
// browser.
const isEntryPoint = import.meta.url === `file://${process.argv[1]}`
if (isEntryPoint) {
  main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
