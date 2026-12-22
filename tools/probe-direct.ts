// Live probe for the direct path. Touches the real internet; run it by hand:
//
//   npx tsx tools/probe-direct.ts                 # the capture corpus' ids
//   npx tsx tools/probe-direct.ts track:<id> ...  # ids of your own
//   PROBE_BROWSER=1 npx tsx tools/probe-direct.ts # also time the browser, and diff
//
// For each id it prints what the direct path made of it -- served, or the
// outcome it would have handed the browser -- and how long that took. Never
// prints the anonymous token.
import { createDirect, loadWreqFetch, DirectAttemptError } from '../src/direct.js'
import { loadConfig } from '../src/config.js'
import type { DirectKind } from '../src/pathfinder-ops.js'

const DEFAULT_TARGETS = [
  'track:0c6xIDDpzE81m2q797ordA',
  'album:5s5svl5DzlSmEvkjuL8Upw',
  'playlist:37i9dQZF1DXcBWIGoYBM5M', // editorial, 50
  'playlist:37i9dQZF1DX4o1oenSJRJd', // editorial, 150
  'playlist:3tlExkExp1aaYcU91Qhp79', // user, mixed items
]

function summary(v: any): string {
  if (v.type === 'track') return `"${v.name}" by ${v.artists.map((a: any) => a.name).join(', ')}`
  return `"${v.name}" ${v.tracks.length}+${v.unresolvedItems}/${v.declaredItems ?? '?'} complete=${v.complete}`
}

async function main(): Promise<void> {
  const cfg = loadConfig({ ...process.env, DIRECT_FETCH: 'on', LOG_LEVEL: 'silent' })
  const http = await loadWreqFetch(cfg.direct!.browserProfile)
  if (http === null) throw new Error('wreq-js is not installed (npm i wreq-js)')
  const direct = createDirect(cfg.direct!, { fetch: http })
  const targets = (process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_TARGETS).map((t) => {
    const [kind, id] = t.split(':') as [DirectKind, string]
    return { kind, id }
  })

  let browser: { pool: any; extract: any } | null = null
  if (process.env.PROBE_BROWSER === '1') {
    const { createPool } = await import('../src/browser.js')
    const { extract } = await import('../src/extract.js')
    browser = { pool: await createPool(loadConfig({ POOL_SIZE: '1', LOG_LEVEL: 'silent' })), extract }
  }

  for (const { kind, id } of targets) {
    const t0 = performance.now()
    let viaDirect: any = null
    try {
      viaDirect = await direct.resolve(kind, id)
      console.log(`${kind} ${id} direct served in ${Math.round(performance.now() - t0)}ms: ${summary(viaDirect)}`)
    } catch (err) {
      const why = err instanceof DirectAttemptError ? `${err.outcome} (${err.message})` : String(err)
      console.log(`${kind} ${id} direct FAILED in ${Math.round(performance.now() - t0)}ms: ${why}`)
    }
    if (browser) {
      const t1 = performance.now()
      try {
        const viaBrowser = await browser.extract(kind, id, browser.pool, loadConfig({ POOL_SIZE: '1' }))
        const same = viaDirect !== null && JSON.stringify(viaDirect) === JSON.stringify(viaBrowser)
        console.log(`${kind} ${id} browser served in ${Math.round(performance.now() - t1)}ms: ${summary(viaBrowser)}; identical to direct: ${same}`)
      } catch (err) {
        console.log(`${kind} ${id} browser FAILED in ${Math.round(performance.now() - t1)}ms: ${String(err)}`)
      }
    }
  }
  if (browser) await browser.pool.close()
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
