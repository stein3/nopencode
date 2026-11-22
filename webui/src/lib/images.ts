// Image reads (read tool on a picture file): fetch bytes through the engine
// /file/content proxy and expose them as data URLs for <img> thumbnails.
//
// The cache absorbs the re-render burst, not the session: an entry is reusable
// while its fetch is in flight and for BURST_MS after it lands. Previews sit on
// files that get written over themselves, so a success cached for the whole
// session served the first screenshot forever (same reason lib/scad.ts keys the
// STL by source). Fetches are no-store — the proxy sends no validator, so the
// browser HTTP cache is a second place a stale file can come from.
//
// Engine response shapes (verified v1.18.18): raster images →
// {type:'binary', content:<base64>}; svg → {type:'text', content:<raw>};
// missing/unreadable files → 200 {type:'text', content:''}.

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
}

export function isImagePath(path: string): boolean {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return !!MIME[ext]
}

function load(path: string): Promise<string> {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  const mime = MIME[ext]
  if (!mime) return Promise.reject(new Error(`not an image: ${path}`))
  return fetch(`/oc/file/content?path=${encodeURIComponent(path)}`, { cache: 'no-store' })
    .then((r) => {
      if (!r.ok) throw new Error(`${r.status}`)
      return r.json()
    })
    .then((d: { type?: string; content?: string }) => {
      const c = d.content ?? ''
      if (!c) throw new Error('no content')
      if (d.type === 'binary') return `data:${mime};base64,${c}`
      return `data:${mime};utf8,${encodeURIComponent(c)}`
    })
}

interface Entry {
  p: Promise<string>
  settled: boolean
  /** burst clock: fetch time, then settle time */
  at: number
}

const cache = new Map<string, Entry>()
const CACHE_CAP = 60
const BURST_MS = 1500

export function imageDataUrl(path: string): Promise<string> {
  const hit = cache.get(path)
  if (hit && (!hit.settled || Date.now() - hit.at < BURST_MS)) return hit.p
  const e: Entry = { p: load(path), settled: false, at: Date.now() }
  // a failure must not wait out a window (the file may exist later)
  e.p.then(
    () => {
      e.settled = true
      e.at = Date.now()
    },
    () => {
      if (cache.get(path) === e) cache.delete(path)
    },
  )
  cache.set(path, e)
  while (cache.size > CACHE_CAP) {
    const oldest = cache.keys().next().value as string | undefined
    if (!oldest || oldest === path) break
    cache.delete(oldest)
  }
  return e.p
}
