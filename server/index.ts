import { timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { AlbumDetail, AlbumSummary, Comparison, PlanState, PublicState, Release, Rules, ServerEvent } from '../shared/types.ts'
import { hasFpcalc } from './acoustid.ts'
import { applyPlan, listRuns, recoverInterruptedRuns, undoRun } from './applier.ts'
import { config, DEFAULT_RULES, mergeRules, rulesProblem, save } from './config.ts'
import { type AlbumRow, albumFiles, countByStatus, db, getAlbum, listAlbums, listSummaries, putAlbum } from './db.ts'
import { bus, currentJob, emit, HttpError, isBusy, startJob, startPipeline } from './events.ts'
import { chooseFolder } from './folder-dialog.ts'
import { addCandidate, chooseRelease, fingerprintAlbum, matchAlbum, matchAll, rememberDecision, resolveSingles, undoDecisions } from './matcher.ts'
import { getEditions, getGenres, parseReleaseId } from './musicbrainz.ts'
import { buildPlan, destFor, type ExecPlan, settleOrganized } from './planner.ts'
import { scanLibrary } from './scanner.ts'
import { checkLibraryFolder } from './safepath.ts'

const PORT = Number(process.env.PORT ?? 4747)
const DEV = process.env.SLIMTUNES_DEV === '1'
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, ...(DEV ? ['127.0.0.1:5173', 'localhost:5173'] : [])])

const app = new Hono()

// --- security: loopback only, same-origin only, token required ---
app.use('/api/*', async (c, next) => {
  const host = c.req.header('host') ?? ''
  if (!ALLOWED_HOSTS.has(host)) return c.text('Forbidden host', 403) // blocks DNS rebinding
  const origin = c.req.header('origin')
  if (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) return c.text('Forbidden origin', 403) // blocks CSRF
  const given = Buffer.from(c.req.header('x-slimtunes-token') ?? c.req.query('t') ?? '')
  const want = Buffer.from(config.token)
  if (given.length !== want.length || !timingSafeEqual(given, want)) return c.text('Unauthorized', 401)
  await next()
})

app.onError((err, c) => {
  const status = err instanceof HttpError ? err.status : 500
  if (status === 500) console.error(err)
  return c.json({ error: err.message }, status as 400)
})

function libraryRoot(): string {
  const root = config.settings.libraryRoot
  if (!root) throw new HttpError(400, 'Pick a library folder first')
  return root
}

/** An album in the current library (rows left over from a previously chosen folder don't count). */
function albumHome(id: string): { album: AlbumRow; root: string } {
  const root = libraryRoot()
  const row = db.prepare('SELECT root FROM albums WHERE id = ?').get(id) as { root: string } | undefined
  const album = row?.root === root && getAlbum(id)
  if (!album) throw new HttpError(404, 'Album not found')
  return { album, root }
}

function summary(a: AlbumRow): AlbumSummary {
  const fileCount = (db.prepare('SELECT COUNT(*) AS n FROM tracks WHERE album_id = ?').get(a.id) as { n: number }).n
  return { id: a.id, title: a.title, artist: a.artist, folder: a.folder, fileCount, status: a.status, confidence: a.confidence, chosen: a.chosen, issues: a.issues }
}

const hasStatus = (root: string, ...statuses: AlbumRow['status'][]) =>
  !!db.prepare(`SELECT 1 FROM albums WHERE root = ? AND status IN (${statuses.map(() => '?').join(',')}) LIMIT 1`).get(root, ...statuses)

/** Album folder (relative to the library) a release would be filed under with the current rules. */
function destFolderFor(release: Release | null): string | null {
  const first = release?.tracks[0]
  if (!release || !first) return null
  const dir = path.dirname(destFor(release, first, config.rules))
  return config.rules.multiDisc === 'subfolder' && release.discCount > 1 ? path.dirname(dir) : dir
}

async function publicState(): Promise<PublicState> {
  const root = config.settings.libraryRoot
  const byStatus = root ? countByStatus(root) : {}
  const albums = Object.values(byStatus).reduce((n, c) => n + c, 0)
  const tracks = root ? (db.prepare('SELECT COUNT(*) AS n FROM tracks WHERE root = ?').get(root) as { n: number }).n : 0
  return {
    libraryRoot: root,
    hasAcoustidKey: !!config.settings.acoustidKey,
    fpcalc: await hasFpcalc(),
    rules: config.rules,
    stats: { tracks, albums, byStatus },
    job: currentJob(),
  }
}

/** Scan, then match whatever is new, as one hands-off pipeline. Throws 409 if something else is running. */
function scanPipeline(root: string) {
  void startPipeline('Scan', async (step) => {
    await step('scan', (p) => scanLibrary(root, p))
    if (hasStatus(root, 'pending')) await step('match', (p) => matchAll(root, config.rules, p))
    // Matches that are already in place shouldn't show as "ready to organize" until someone opens Organize.
    if (hasStatus(root, 'matched', 'accepted')) await step('plan', makePlan(root))
  })
}

// --- plan freshness: anything that could change a plan bumps the version; a plan built from an older version is stale ---
let version = 0
bus.on('event', (e: ServerEvent) => {
  if (e.type === 'album' || e.type === 'albums' || e.type === 'state') version++
  else if (e.type === 'job' && e.job && e.job.status !== 'running' && e.job.kind !== 'plan') version++
})

const api = new Hono()

api.get('/state', async (c) => c.json(await publicState()))

api.get('/events', (c) =>
  streamSSE(c, async (stream) => {
    const send = (e: ServerEvent) => void stream.writeSSE({ data: JSON.stringify(e) })
    bus.on('event', send)
    const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 20_000)
    stream.onAbort(() => {
      bus.off('event', send)
      clearInterval(ping)
    })
    send({ type: 'job', job: currentJob() })
    await new Promise(() => {}) // keep open until the client disconnects
  }),
)

// --- folder picker (browsers can't hand us real paths) ---
api.post('/fs/choose', async (c) => {
  try {
    return c.json({ path: await chooseFolder() })
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Could not open the folder picker')
  }
})

api.get('/fs', async (c) => {
  let p = path.resolve(c.req.query('path') || homedir())
  if (!(await stat(p).catch(() => null))?.isDirectory()) {
    // A disconnected drive or moved library must not strand the picker before
    // it can load Home and the available drives. Other invalid paths still fail.
    const saved = config.settings.libraryRoot
    if (!saved || path.resolve(saved) !== p) throw new HttpError(400, 'Not a folder')
    p = homedir()
  }
  const dirs = (await readdir(p, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b))
  const places: { name: string; path: string; kind: 'home' | 'music' | 'drive' }[] = [{ name: 'Home', path: homedir(), kind: 'home' }]
  const music = path.join(homedir(), 'Music')
  if (await stat(music).catch(() => null)) places.push({ name: 'Music', path: music, kind: 'music' })
  places.push(...(await listDrives()).map((d) => ({ ...d, kind: 'drive' as const })))
  return c.json({ path: p, parent: path.dirname(p) === p ? null : path.dirname(p), dirs, places, nativePicker: process.platform === 'darwin' })
})

/** External, USB and network drives mounted under /Volumes (skips the boot disk alias and system volumes). */
async function listDrives(): Promise<{ name: string; path: string }[]> {
  const entries = await readdir('/Volumes', { withFileTypes: true }).catch(() => [])
  const drives = entries
    .filter((d) => !d.isSymbolicLink() && !d.name.startsWith('.') && !['Recovery', 'Preboot', 'VM', 'Update'].includes(d.name))
    .map((d) => ({ name: d.name, path: path.join('/Volumes', d.name) }))
  // A sleeping or half-mounted drive can make stat slow; never let it hold up the event loop.
  const ok = await Promise.all(drives.map((d) => stat(d.path).then((s) => s.isDirectory(), () => false)))
  return drives.filter((_, i) => ok[i])
}

api.post('/library', async (c) => {
  // Switching folders mid-scan or mid-organize would leave that job writing rows for the old library.
  if (isBusy()) throw new HttpError(409, 'Wait for the current job to finish before changing the library folder')
  const { root } = await c.req.json<{ root: unknown }>().catch(() => ({ root: undefined }))
  const checked = await checkLibraryFolder(root)
  if ('error' in checked) throw new HttpError(400, checked.error)
  config.settings.libraryRoot = checked.path
  save()
  emit({ type: 'state' })
  return c.json({ ok: true })
})

api.put('/settings', async (c) => {
  const body = await c.req.json<{ acoustidKey?: string }>()
  if (body.acoustidKey !== undefined) config.settings.acoustidKey = body.acoustidKey.trim()
  save()
  emit({ type: 'state' })
  return c.json({ ok: true })
})

/** Parse and validate a rules body; 400 with a plain-English reason instead of saving something broken. */
async function rulesBody(c: { req: { json: <T>() => Promise<T> } }): Promise<Rules> {
  const body = await c.req.json<unknown>().catch(() => undefined)
  const problem = rulesProblem(body)
  if (problem) throw new HttpError(400, problem)
  return mergeRules(body as Partial<Rules>)
}

api.put('/rules', async (c) => {
  config.rules = await rulesBody(c)
  save()
  emit({ type: 'state' })
  return c.json(config.rules)
})
api.post('/rules/reset', (c) => {
  config.rules = DEFAULT_RULES
  save()
  emit({ type: 'state' })
  return c.json(config.rules)
})

const EXAMPLE: Release = {
  id: 'example',
  title: 'Random Access Memories',
  artist: 'Daft Punk',
  artistIds: [],
  date: '2023-05-12',
  originalDate: '2013-05-17',
  country: 'XW',
  formats: ['Digital Media', 'Digital Media'],
  trackCount: 3,
  discCount: 2,
  releaseGroupId: null,
  primaryType: 'Album',
  secondaryTypes: [],
  status: 'Official',
  barcode: null,
  disambiguation: '10th anniversary edition',
  label: 'Columbia',
  tracks: [
    { id: '1', recordingId: '', disc: 1, position: 1, title: 'Give Life Back to Music', artist: 'Daft Punk', artistIds: [], length: 274 },
    { id: '2', recordingId: '', disc: 1, position: 8, title: 'Get Lucky', artist: 'Daft Punk feat. Pharrell Williams & Nile Rodgers', artistIds: [], length: 369 },
    { id: '3', recordingId: '', disc: 2, position: 2, title: 'GLBTM (Studio Outtakes)', artist: 'Daft Punk', artistIds: [], length: 300 },
  ],
}

api.post('/rules/preview', async (c) => {
  const rules = await rulesBody(c)
  const root = config.settings.libraryRoot
  const out: { from: string; to: string }[] = []
  if (root) {
    const ids = db
      .prepare("SELECT id FROM albums WHERE root = ? AND json_extract(data, '$.release') IS NOT NULL AND json_extract(data, '$.alignment') IS NOT NULL LIMIT 6")
      .all(root) as { id: string }[]
    for (const { id } of ids) {
      const a = getAlbum(id)
      if (!a?.release || !a.alignment || out.length >= 6) continue
      const files = albumFiles(a.id)
      for (const x of a.alignment.slice(0, 2)) {
        const t = a.release.tracks.find((t) => t.id === x.trackId)
        const f = files.find((f) => f.path === x.filePath)
        if (t && f) out.push({ from: f.rel, to: `${destFor(a.release, t, rules)}.${f.format}` })
      }
    }
  }
  if (!out.length) for (const t of EXAMPLE.tracks) out.push({ from: `Downloads/daft punk - ram/${t.position} ${t.title.toLowerCase()}.flac`, to: `${destFor(EXAMPLE, t, rules)}.flac` })
  return c.json(out)
})

// --- scan / match ---
api.post('/scan', (c) => {
  scanPipeline(libraryRoot())
  return c.json({ started: true })
})

api.post('/match', (c) => {
  const root = libraryRoot()
  startJob('match', (p) => matchAll(root, config.rules, p))
  return c.json({ started: true })
})

api.get('/albums', (c) => c.json(listSummaries(libraryRoot())))

api.get('/albums/:id', (c) => {
  const { album: a, root } = albumHome(c.req.param('id'))
  const dupes = a.chosen?.releaseGroupId
    ? listSummaries(root, "AND a.id != ? AND json_extract(a.summary, '$.chosen.releaseGroupId') = ?", a.id, a.chosen.releaseGroupId).map((o) => {
        const files = albumFiles(o.id)
        return { id: o.id, title: o.title, folder: o.folder, fileCount: files.length, lossless: files.every((f) => f.lossless) }
      })
    : []
  const detail: AlbumDetail = {
    ...summary(a),
    files: albumFiles(a.id),
    candidates: a.candidates,
    release: a.release,
    alignment: a.alignment,
    duplicateOf: dupes,
    duplicateFiles: a.duplicateFiles,
    singles: a.singles,
    destFolder: destFolderFor(a.release),
  }
  return c.json(detail)
})

/** Full release with alignment against this album's files (for comparing candidates in Review). */
api.get('/albums/:id/compare/:releaseId', async (c) => {
  const { root } = albumHome(c.req.param('id'))
  const r = await addCandidate(root, c.req.param('id'), c.req.param('releaseId'), 'edition', config.rules)
  return c.json({ ...r, destFolder: destFolderFor(r.release) } satisfies Comparison)
})

api.post('/albums/:id/choose', async (c) => {
  const { album, root } = albumHome(c.req.param('id'))
  const { releaseId } = await c.req.json<{ releaseId: string }>()
  const id = parseReleaseId(releaseId)
  if (!id) throw new HttpError(400, 'That doesn’t look like a MusicBrainz release link')
  putAlbum(root, rememberDecision(album))
  await chooseRelease(root, c.req.param('id'), id, config.rules)
  return c.json({ ok: true, undo: true })
})

api.post('/albums/:id/search', async (c) => {
  const { root } = albumHome(c.req.param('id'))
  const q = await c.req.json<{ artist: string; album: string }>()
  await matchAlbum(root, c.req.param('id'), config.rules, { force: true, query: q })
  // A manual search always lands back in Review so the user confirms the pick.
  const a = getAlbum(c.req.param('id'))!
  a.status = a.candidates.length ? 'review' : 'unmatched'
  putAlbum(root, a)
  emit({ type: 'album', id: a.id })
  return c.json({ ok: true })
})

api.post('/albums/:id/fingerprint', (c) => {
  const { root } = albumHome(c.req.param('id'))
  if (!config.settings.acoustidKey) throw new HttpError(400, 'Add an AcoustID key in Settings first')
  const id = c.req.param('id')
  startJob('fingerprint', (p) => fingerprintAlbum(root, id, config.rules, p))
  return c.json({ started: true })
})

api.get('/albums/:id/editions', async (c) => {
  const { album: a } = albumHome(c.req.param('id'))
  const rg = a?.chosen?.releaseGroupId ?? a?.candidates[0]?.release.releaseGroupId
  if (!rg) return c.json([])
  return c.json(await getEditions(rg))
})

api.post('/albums/:id/action', async (c) => {
  const { album: a, root } = albumHome(c.req.param('id'))
  const { action } = await c.req.json<{ action: 'leave' | 'skip' | 'reset' | 'singles' | 'duplicate' | 'accept' }>()
  if (action === 'singles') {
    putAlbum(root, rememberDecision(a))
    await resolveSingles(root, a.id)
    return c.json({ ok: true, undo: true })
  }
  if (action === 'reset') a.undo = null
  else rememberDecision(a)
  if (action === 'accept') {
    if (!a.release) throw new HttpError(400, 'Pick a release first')
    a.status = 'accepted'
    a.issues = a.issues.filter((i) => i.kind !== 'low-confidence' && i.kind !== 'duplicate-album')
  } else if (action === 'reset') {
    a.status = 'pending'
    a.candidates = []
    a.chosen = a.release = a.alignment = null
    a.confidence = null
  } else {
    a.status = action === 'skip' ? 'skipped' : action
  }
  putAlbum(root, a)
  emit({ type: 'album', id: a.id })
  return c.json({ ok: true, undo: action !== 'reset' })
})

/** Mark every review album at or above a confidence as accepted. */
api.post('/albums/accept-all', async (c) => {
  const root = libraryRoot()
  const { min } = await c.req.json<{ min: number }>()
  const ids: string[] = []
  for (const a of listAlbums(root)) {
    if (a.status === 'review' && a.release && (a.confidence ?? 0) >= min && !a.issues.some((i) => i.kind === 'duplicate-album')) {
      rememberDecision(a).status = 'accepted'
      putAlbum(root, a)
      ids.push(a.id)
    }
  }
  emit({ type: 'albums' })
  return c.json({ accepted: ids.length, ids })
})

/** Undo Review decisions (one album or a bulk confirm): each album goes back exactly as it was. */
api.post('/albums/undo', async (c) => {
  // Scans, organize runs and undo runs rewrite album rows from what they read earlier, so they'd overwrite this.
  // Matching only touches pending albums, so you can keep reviewing (and undoing) while it runs.
  const job = currentJob()
  if (job?.status === 'running' && (job.kind === 'scan' || job.kind === 'apply' || job.kind === 'undo'))
    throw new HttpError(409, 'Wait for the current job to finish, then undo')
  const { ids } = await c.req.json<{ ids: string[] }>()
  if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) throw new HttpError(400, 'ids must be a list of album ids')
  return c.json({ undone: undoDecisions(libraryRoot(), ids) })
})

// --- plan / apply / history ---
let current: { plan: ExecPlan; version: number } | null = null

const planGenres = (rules: Rules) => (r: Release) => getGenres(r.releaseGroupId, r.artistIds[0], rules.genres.max)

/** Build the preview and keep it as the current plan. Also settles matched albums that are already in place. */
function makePlan(root: string) {
  const rules = config.rules
  const from = version // changes made while building still make this plan stale
  return async (p: (done: number, total: number, msg?: string) => void) => {
    p(0, 1, 'Working out where everything goes…')
    const plan = await buildPlan({ srcRoot: root, destRoot: root, rules, genres: planGenres(rules) })
    // Settling statuses doesn't change the plan, so a plan that was fresh stays fresh after the version bump.
    const fresh = version === from
    if (settleOrganized(plan)) emit({ type: 'albums' })
    current = { plan, version: fresh ? version : from }
    p(1, 1, 'Ready')
  }
}

api.post('/plan', (c) => {
  startJob('plan', makePlan(libraryRoot()))
  return c.json({ started: true })
})

api.get('/plan', (c) => {
  const entry = current
  let plan: PlanState['plan'] = null
  if (entry) {
    const { tagValues: _t, srcRoot: _s, ...pub } = entry.plan
    plan = pub
  }
  return c.json({ plan, stale: !!entry && entry.version !== version, version } satisfies PlanState)
})

/** Apply the current preview. `exclude` leaves some albums out (the plan is rebuilt for the rest). */
api.post('/apply', async (c) => {
  const { exclude = [] } = await c.req.json<{ exclude?: string[] }>().catch(() => ({ exclude: [] }))
  const entry = current
  if (!entry) throw new HttpError(400, 'Build a preview first')
  if (entry.version !== version) throw new HttpError(409, 'Something changed since this preview was built — it’s being rebuilt')
  if (Date.now() - entry.plan.createdAt > 60 * 60 * 1000) throw new HttpError(400, 'Preview is over an hour old — rebuild it')
  const rules = config.rules
  const skip = new Set(exclude)
  const keep = entry.plan.albums.map((a) => a.albumId).filter((id) => !skip.has(id))
  if (skip.size && !keep.length) throw new HttpError(400, 'Pick at least one album to organize')
  const { srcRoot, destRoot } = entry.plan
  startJob('apply', async (p) => {
    // Leaving albums out changes which folders end up empty, so plan the rest from scratch rather than filtering ops.
    const plan = skip.size ? await buildPlan({ srcRoot, destRoot, rules, albumIds: keep, genres: planGenres(rules) }) : entry.plan
    return applyPlan(plan, rules, 'manual', p)
  })
  current = null
  return c.json({ started: true })
})

api.get('/runs', (c) => c.json(listRuns()))
api.post('/runs/:id/undo', (c) => {
  const raw = c.req.param('id')
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'Bad run id')
  const id = Number(raw)
  const run = db.prepare('SELECT root FROM runs WHERE id = ?').get(id) as { root: string } | undefined
  // Only runs in the current library: undoing one from a previously chosen folder would move files the UI can't show.
  if (!run || run.root !== libraryRoot()) throw new HttpError(404, 'Run not found')
  startJob('undo', (p) => undoRun(id, p))
  return c.json({ started: true })
})

app.route('/api', api)

// --- built UI ---
const dist = path.resolve(import.meta.dirname, '../dist')
if (existsSync(dist)) {
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), dist) }))
  app.get('*', serveStatic({ path: path.relative(process.cwd(), path.join(dist, 'index.html')) }))
}

// A stray rejection would otherwise kill the process; launchd restarts it and the current run shows as interrupted.
process.on('unhandledRejection', (reason) => console.error('Unhandled rejection (kept running):', reason))
process.on('uncaughtExceptionMonitor', (err, origin) => console.error(`Fatal ${origin}:`, err))

const interrupted = recoverInterruptedRuns()

const openUrl = (url: string) =>
  import('node:child_process').then(({ spawn }) => spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref())

// The tokenized link goes to a terminal, never to the LaunchAgent's log file (anyone who can read it could sign in).
const showToken = !!process.stdout.isTTY || process.env.SLIMTUNES_OPEN === '1' || DEV

const server = serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, () => {
  const uiPort = DEV ? 5173 : PORT
  const url = `http://127.0.0.1:${uiPort}/?t=${config.token}`
  console.log(`\n  SlimTunes is running → ${showToken ? url : `http://127.0.0.1:${uiPort}/  (npm run service -- status prints the sign-in link)`}\n`)
  if (process.env.SLIMTUNES_OPEN === '1') void openUrl(url)
  // After a crash mid-apply, files moved but the database didn't catch up — rescan so the UI matches the disk.
  const root = config.settings.libraryRoot
  if (interrupted && root && existsSync(root)) scanPipeline(root)
})

// Already running (e.g. as a background service)? Just open it instead of failing.
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') throw err
  const url = `http://127.0.0.1:${PORT}/?t=${config.token}`
  console.log(`\n  SlimTunes is already running → ${showToken ? url : `http://127.0.0.1:${PORT}/`}\n`)
  if (process.env.SLIMTUNES_OPEN === '1') void openUrl(url).then(() => process.exit(0))
  else process.exit(0)
})
