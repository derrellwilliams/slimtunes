import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Plan, PlanAlbum, PlanOp, Release, ReleaseTrack, Rules, TrackFile } from '../shared/types.ts'
import { type AlbumRow, albumFiles, db, listAlbums, putAlbum } from './db.ts'
import { AUDIO_EXT, ext, inSpecialDir } from './scanner.ts'
import { emptyDirs, isJunk } from './cleanup.ts'
import { coverKnownMissing } from './coverart.ts'
import { renderTemplate, type TemplateValues } from './template.ts'
import { year } from './text.ts'
import type { TagValues } from './tagger.ts'

export const VARIOUS_ARTISTS_ID = '89ad4ac3-39f7-470e-963a-56509c546377'
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'])

/** Order- and format-insensitive genre set: ID3 may read back ["Ambient", "Post-Rock;Art Rock"]. */
export function genreKey(genres: string[] | undefined): string {
  return [...new Set((genres ?? []).flatMap((g) => g.split(/[;/\0]/)).map((g) => g.trim().toLowerCase()).filter(Boolean))].sort().join('|')
}

/** A whole album ripped to one file with a .cue sheet. SlimTunes can't split it, so it's filed as-is. */
export async function isSingleFileRip(files: TrackFile[], release: Release) {
  if (files.length !== 1 || release.tracks.length <= 2) return false
  // A lone track from a bigger album is not a rip: require the file to span most of the album, or a .cue next to it.
  const [f] = files
  const total = release.tracks.reduce((n, t) => n + (t.length ?? 0), 0)
  if (f.duration && total) return f.duration > total * 0.5
  try {
    return (await readdir(path.dirname(f.path))).some((n) => n.toLowerCase().endsWith('.cue'))
  } catch {
    return false
  }
}

export function isCompilation(r: Release) {
  return r.artistIds.includes(VARIOUS_ARTISTS_ID)
}

/** "A feat. B" -> { main: "A", featured: "B" } */
export function splitFeatured(credit: string): { main: string; featured: string | null } {
  const m = credit.match(/^(.*?)\s+(?:feat\.?|ft\.|featuring)\s+(.+)$/i)
  return m ? { main: m[1], featured: m[2] } : { main: credit, featured: null }
}

export function trackNames(track: ReleaseTrack, rules: Rules) {
  if (rules.featuredArtists === 'artist') return { artist: track.artist, title: track.title }
  const { main, featured } = splitFeatured(track.artist)
  const title = featured && !/\b(feat|ft)\b/i.test(track.title) ? `${track.title} (feat. ${featured})` : track.title
  return { artist: main, title }
}

export function templateValues(release: Release, track: ReleaseTrack, rules: Rules): TemplateValues {
  const { artist, title } = trackNames(track, rules)
  const original = year(release.originalDate)
  return {
    albumartist: release.artist,
    artist,
    album: release.title,
    year: (rules.release.preferOriginalYear && original) || year(release.date),
    originalyear: original || year(release.date),
    track: track.position,
    tracktotal: release.tracks.filter((t) => t.disc === track.disc).length,
    disc: track.disc,
    disctotal: release.discCount,
    title,
    type: release.primaryType ?? '',
    country: release.country ?? '',
    label: release.label ?? '',
    format: release.formats[0] ?? '',
  }
}

/** Relative destination (without extension) for one track of a release. */
export function destFor(release: Release, track: ReleaseTrack, rules: Rules): string {
  const values = templateValues(release, track, rules)
  const comp = isCompilation(release)
  let folder = renderTemplate(comp ? rules.compilationFolderTemplate : rules.folderTemplate, values)
  let file = renderTemplate(comp ? rules.compilationFileTemplate : rules.fileTemplate, values)
  if (release.discCount > 1) {
    if (rules.multiDisc === 'subfolder') folder += `/Disc ${track.disc}`
    else file = `${track.disc}-${file}`
  }
  return `${folder}/${file}`
}

export function tagValuesFor(release: Release, track: ReleaseTrack, rules: Rules, genres: string[]): TagValues {
  const { artist, title } = trackNames(track, rules)
  const y = Number((rules.release.preferOriginalYear && year(release.originalDate)) || year(release.date)) || undefined
  return {
    title,
    artist,
    albumArtist: release.artist,
    album: release.title,
    year: y,
    track: track.position,
    trackCount: release.tracks.filter((t) => t.disc === track.disc).length,
    disc: track.disc,
    discCount: release.discCount,
    genres: rules.genres.enabled ? genres : undefined,
    compilation: isCompilation(release),
    mbTrackId: track.recordingId,
    mbReleaseId: release.id,
    mbReleaseGroupId: release.releaseGroupId ?? undefined,
    mbArtistId: track.artistIds[0],
    mbReleaseArtistId: release.artistIds[0],
    mbReleaseCountry: release.country ?? undefined,
    mbReleaseStatus: release.status?.toLowerCase(),
    mbReleaseType: release.primaryType?.toLowerCase(),
  }
}

/**
 * Reserve unique destinations, case-insensitively (APFS/SMB are usually case-insensitive).
 * A path that exists on disk is free only if the file there is the one moving, or is planned to move away
 * *earlier* in the op list. Anything else (a file already in place, a file of an album outside this plan, a file
 * that moves later) keeps its spot and the newcomer gets "name (2).ext". moveFile never overwrites, so a wrong
 * guess here would stop the run mid-way.
 */
class Reserver {
  private taken = new Set<string>()
  private movedAway = new Set<string>()
  /** Lowercased names in each destination folder, read once (async) instead of an existsSync per file. */
  private dirs = new Map<string, Promise<Set<string>>>()
  private onDisk(p: string) {
    const dir = path.dirname(p)
    let names = this.dirs.get(dir)
    if (!names) {
      names = readdir(dir).then((n) => new Set(n.map((x) => x.toLowerCase())), () => new Set<string>())
      this.dirs.set(dir, names)
    }
    return names.then((n) => n.has(path.basename(p).toLowerCase()))
  }
  /** `p` stays where it is: nobody else may land on it. */
  hold(p: string) {
    this.taken.add(p.toLowerCase())
  }
  /** `p` is planned to move, so later ops may land on it. */
  vacate(p: string) {
    this.movedAway.add(p.toLowerCase())
  }
  async reserve(dest: string, source: string): Promise<string> {
    const extName = path.extname(dest)
    const stem = dest.slice(0, dest.length - extName.length)
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? dest : `${stem} (${n})${extName}`
      const key = candidate.toLowerCase()
      const occupied = key !== source.toLowerCase() && !this.movedAway.has(key) && (await this.onDisk(candidate))
      if (!this.taken.has(key) && !occupied) {
        this.taken.add(key)
        return candidate
      }
    }
  }
}

function changes(f: TrackFile, v: TagValues): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {}
  const cmp = (k: string, a: unknown, b: unknown) => {
    // writeTags leaves a field alone when it has no new value, so that isn't a change.
    if (b === undefined || b === null || b === 0) return
    const x = a === undefined || a === null ? '' : String(a)
    const y = String(b)
    if (x !== y) out[k] = [x, y]
  }
  cmp('title', f.tags.title, v.title)
  cmp('artist', f.tags.artist, v.artist)
  cmp('album artist', f.tags.albumartist, v.albumArtist)
  cmp('album', f.tags.album, v.album)
  cmp('track', f.tags.track, v.track)
  cmp('disc', f.tags.disc, v.disc)
  cmp('year', f.tags.year, v.year)
  return out
}

/** Non-audio files sitting next to the album's files. Shared folders (several albums) are never emptied wholesale. */
async function leftoversFor(srcRoot: string, files: TrackFile[]) {
  const dirs = [...new Set(files.map((f) => path.dirname(f.path)))]
  const out: { path: string; dir: string; shared: boolean; owners: string[] }[] = []
  const owner = db.prepare('SELECT DISTINCT album_id AS id FROM tracks WHERE root = ? AND path LIKE ? ESCAPE ? AND album_id IS NOT NULL')
  for (const dir of dirs) {
    const like = dir.replace(/[\\%_]/g, (c) => `\\${c}`) + path.sep + '%'
    const owners = (owner.all(srcRoot, like, '\\') as { id: string }[]).map((r) => r.id)
    const n = owners.length
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith('.') || isJunk(e.name) || AUDIO_EXT.has(ext(e.name))) continue
      out.push({ path: path.join(dir, e.name), dir, shared: n > 1, owners })
    }
  }
  return out
}

export interface BuildPlanOptions {
  srcRoot: string
  destRoot: string
  rules: Rules
  albumIds?: string[]
  genres: (release: Release) => Promise<string[]>
}

export interface ExecPlan extends Plan {
  tagValues: Record<string, TagValues> // source path -> values
  srcRoot: string
  destRoot: string
}

/**
 * Matched albums the plan has nothing to do for are already organized (e.g. a fresh scan of a library that was
 * sorted before, or rows recreated by a rescan). Mark them so, or they count as "ready" forever while Organize is empty.
 * The planner treats matched, accepted and applied alike, so this never changes the plan itself. Returns how many changed.
 */
export function settleOrganized(plan: ExecPlan): number {
  const planned = new Set(plan.albums.map((a) => a.albumId))
  let n = 0
  for (const a of listAlbums(plan.srcRoot)) {
    if ((a.status !== 'matched' && a.status !== 'accepted') || planned.has(a.id) || !a.alignment?.some((x) => x.trackId)) continue
    putAlbum(plan.srcRoot, { ...a, status: 'applied' })
    n++
  }
  return n
}

/**
 * For every release track, the one file that keeps it when several albums matched the same release.
 * Preference: the copy already in its organized place, then the album with more matched tracks, then more lossless files.
 */
async function claimTracks(albums: AlbumRow[], filesOf: Map<string, TrackFile[]>, eligible: (a: AlbumRow) => boolean, rules: Rules, destRoot: string) {
  const byRelease = new Map<string, AlbumRow[]>()
  for (const a of albums) {
    if (!a.release || !a.alignment || !eligible(a) || !['matched', 'accepted', 'applied'].includes(a.status)) continue
    const group = byRelease.get(a.release.id)
    if (group) group.push(a)
    else byRelease.set(a.release.id, [a])
  }
  const owner = new Map<string, string>()
  for (const group of byRelease.values()) {
    if (group.length < 2) continue
    const ranked = []
    for (const a of group) {
      const files = filesOf.get(a.id) ?? []
      if (await isSingleFileRip(files, a.release!)) continue // a one-file rip doesn't map tracks to files
      const byTrack = new Map(a.release!.tracks.map((t) => [t.id, t]))
      let inPlace = 0
      let matched = 0
      for (const x of a.alignment!) {
        const t = x.trackId && byTrack.get(x.trackId)
        const f = t && files.find((y) => y.path === x.filePath)
        if (!t || !f || a.duplicateFiles.includes(f.path)) continue
        matched++
        if (path.join(destRoot, `${destFor(a.release!, t, rules)}.${f.format}`).toLowerCase() === f.path.toLowerCase()) inPlace++
      }
      ranked.push({ a, files, inPlace, matched, lossless: files.filter((f) => f.lossless).length })
    }
    ranked.sort((x, y) => y.inPlace - x.inPlace || y.matched - x.matched || y.lossless - x.lossless || x.a.id.localeCompare(y.a.id))
    for (const { a, files } of ranked)
      for (const x of a.alignment!) {
        const key = `${a.release!.id}|${x.trackId}`
        if (x.trackId && !owner.has(key) && files.some((f) => f.path === x.filePath) && !a.duplicateFiles.includes(x.filePath)) owner.set(key, x.filePath)
      }
  }
  return owner
}

export async function buildPlan(o: BuildPlanOptions): Promise<ExecPlan> {
  const { rules, srcRoot, destRoot } = o
  const all = listAlbums(srcRoot)
  const albums = all.filter((a) => !o.albumIds || o.albumIds.includes(a.id))
  const inPlan = new Set(albums.map((a) => a.id))
  const statusOf = new Map(all.map((a) => [a.id, a]))
  /** Organized already, or will be by this plan. */
  const organized = (id: string) => {
    const a = statusOf.get(id)
    if (!a) return false
    if (a.status === 'applied') return true
    if (!inPlan.has(id)) return false
    return a.status === 'duplicate' || a.status === 'singles' || ((a.status === 'matched' || a.status === 'accepted') && !!a.release && !!a.alignment)
  }
  // Two albums matched to the same release (a second copy in a download folder, an old iPod dump): each release track is
  // kept by one file, and other copies of it go to _duplicates instead of becoming "01 - Song (2).mp3". Per track, so
  // disc 1 and disc 2 in separate folders still merge into one album.
  const filesOf = new Map<string, TrackFile[]>()
  for (const a of all) if (inPlan.has(a.id) || a.status === 'applied') filesOf.set(a.id, albumFiles(a.id))
  const trackOwner = await claimTracks(all, filesOf, (a) => (inPlan.has(a.id) || a.status === 'applied') && a.status !== 'duplicate', rules, destRoot)
  const isCopy = (a: AlbumRow, f: TrackFile) => {
    const trackId = a.alignment?.find((x) => x.filePath === f.path)?.trackId
    const owner = trackId && a.release ? trackOwner.get(`${a.release.id}|${trackId}`) : undefined
    return !!owner && owner !== f.path
  }
  const reserve = new Reserver()
  const ops: PlanOp[] = []
  const planAlbums: PlanAlbum[] = []
  const tagValues: Record<string, TagValues> = {}
  const sourceDirs = new Set<string>()
  const scheduledMoves = new Set<string>()
  const toDupes = (p: string) => path.join(destRoot, '_duplicates', path.relative(srcRoot, p))
  const toLeftovers = (p: string) => path.join(destRoot, '_leftovers', path.relative(srcRoot, p))

  for (const a of albums) {
    const files = filesOf.get(a.id) ?? albumFiles(a.id)
    if (!files.length) continue
    const pa: PlanAlbum = { albumId: a.id, title: a.title, artist: a.artist, releaseId: null, destFolder: '', moves: [], tagChanges: 0, leftovers: [], duplicates: [] }
    const move = async (from: string, to: string, bucket: 'moves' | 'leftovers' | 'duplicates') => {
      // Already parked in _duplicates/_leftovers: never move it again (that nested _duplicates/_duplicates/… on every run).
      if (scheduledMoves.has(from)) return
      if (from === to || inSpecialDir(destRoot, from) || inSpecialDir(srcRoot, from)) return reserve.hold(from)
      const dest = await reserve.reserve(to, from)
      if (dest === from) return reserve.hold(from)
      ops.push({ kind: 'move', from, to: dest, albumId: a.id })
      scheduledMoves.add(from)
      reserve.vacate(from)
      pa[bucket].push({ from, to: dest })
      sourceDirs.add(path.dirname(from))
    }

    const matched = (a.status === 'matched' || a.status === 'accepted' || a.status === 'applied') && !!a.release && !!a.alignment
    const aligned0 = matched ? files.filter((f) => a.alignment!.some((x) => x.filePath === f.path && x.trackId)) : []
    // Every matched track is already covered by another copy: the whole album is a duplicate.
    const wholeCopy = aligned0.length > 0 && aligned0.every((f) => isCopy(a, f))
    if (wholeCopy && rules.duplicates === 'leave') continue

    if (a.status === 'duplicate' || wholeCopy) {
      pa.destFolder = path.join('_duplicates', a.folder)
      for (const f of files) await move(f.path, toDupes(f.path), 'duplicates')
      for (const l of await leftoversFor(srcRoot, files)) if (!l.shared) await move(l.path, toDupes(l.path), 'leftovers')
    } else if ((a.status === 'matched' || a.status === 'accepted' || a.status === 'applied') && a.release && a.alignment) {
      // Organized albums are re-checked too: missing covers come back, rule changes apply, and anything already right is skipped.
      const release = a.release
      const genres = rules.genres.enabled ? await o.genres(release).catch(() => []) : []
      const byTrack = new Map(release.tracks.map((t) => [t.id, t]))
      const aligned = new Map(a.alignment.map((x) => [x.filePath, x.trackId]))
      let folderAbs = ''
      pa.releaseId = release.id
      const singleFile = await isSingleFileRip(files, release)
      for (const f of files) {
        if (a.duplicateFiles.includes(f.path) || isCopy(a, f)) {
          if (rules.duplicates === 'move-to-duplicates') await move(f.path, toDupes(f.path), 'duplicates')
          continue
        }
        if (singleFile) {
          // One file holding the whole album (+ .cue): file it in the album folder under its own name, tags untouched.
          const first = release.tracks[0]
          const albumDir = path.dirname(path.join(destRoot, destFor(release, first, rules)))
          folderAbs = rules.multiDisc === 'subfolder' && release.discCount > 1 ? path.dirname(albumDir) : albumDir
          await move(f.path, path.join(folderAbs, path.basename(f.path)), 'moves')
          continue
        }
        const track = byTrack.get(aligned.get(f.path) ?? '')
        if (!track) continue
        const dest = path.join(destRoot, `${destFor(release, track, rules)}.${f.format}`)
        // The album folder is the part of the path common to all tracks, minus Disc N.
        const albumDir = rules.multiDisc === 'subfolder' && release.discCount > 1 ? path.dirname(path.dirname(dest)) : path.dirname(dest)
        folderAbs ||= albumDir
        const v = tagValuesFor(release, track, rules, genres)
        const ch = changes(f, v)
        // Already organized and tagged with this exact release: skip the (slow) rewrite.
        const sameGenres = !v.genres?.length || genreKey(f.tags.genres) === genreKey(v.genres)
        const upToDate =
          !Object.keys(ch).length &&
          f.tags.mbReleaseId === release.id &&
          f.tags.mbRecordingId === track.recordingId &&
          sameGenres &&
          (!rules.art.embed || f.hasArt !== false || (await coverKnownMissing(release.id, rules.art.size)))
        if (!upToDate) {
          tagValues[f.path] = v
          pa.tagChanges += Object.keys(ch).length ? 1 : 0
          ops.push({ kind: 'tags', path: f.path, albumId: a.id, changes: ch })
        }
        await move(f.path, dest, 'moves')
      }
      // Files that didn't map to a track ride along with the album under their current names.
      for (const f of files) {
        if (aligned.get(f.path) || a.duplicateFiles.includes(f.path) || isCopy(a, f) || !folderAbs || singleFile) continue
        await move(f.path, path.join(folderAbs, path.basename(f.path)), 'moves')
      }
      pa.destFolder = path.relative(destRoot, folderAbs)
      const coverPath = folderAbs && path.join(folderAbs, rules.art.fileName)
      // Skip when the Cover Art Archive already told us there's no image, or this album would show up in every preview.
      if (coverPath && rules.art.saveFile && !(await stat(coverPath).catch(() => null)) && !(await coverKnownMissing(release.id, rules.art.size))) ops.push({ kind: 'art', to: coverPath, albumId: a.id, releaseId: release.id })
      if (rules.leftovers !== 'leave' && folderAbs) {
        for (const l of await leftoversFor(srcRoot, files)) {
          // Anything already in the album's final folder (including our own cover.jpg) stays put.
          if (path.resolve(l.dir) === path.resolve(folderAbs)) continue
          // A folder several albums share: its extras wait until every one of them is organized (in this run or before).
          if (l.shared && !l.owners.every(organized)) continue
          const isImage = IMAGE_EXT.has(ext(l.path))
          const withAlbum = rules.leftovers === 'move-with-album' && !l.shared && !(isImage && rules.art.saveFile)
          await move(l.path, withAlbum ? path.join(folderAbs, path.relative(l.dir, l.path)) : toLeftovers(l.path), 'leftovers')
        }
      }
    } else if (a.status === 'singles') {
      for (const f of files) {
        const s = a.singles[f.path]
        if (!s) continue
        const rel = renderTemplate(rules.singlesTemplate, { artist: s.artist, albumartist: s.artist, title: s.title, year: s.year ?? '' })
        const v: TagValues = { title: s.title, artist: s.artist, mbTrackId: s.recordingId, mbArtistId: s.artistId ?? undefined }
        const ch = changes(f, v)
        // Same up-to-date check as albums, or every organized single is rewritten on every run.
        if (Object.keys(ch).length || f.tags.mbRecordingId !== s.recordingId) {
          tagValues[f.path] = v
          ops.push({ kind: 'tags', path: f.path, albumId: a.id, changes: ch })
          pa.tagChanges += Object.keys(ch).length ? 1 : 0
        }
        await move(f.path, path.join(destRoot, `${rel}.${f.format}`), 'moves')
      }
      pa.destFolder = path.dirname(renderTemplate(rules.singlesTemplate, { artist: a.artist, albumartist: a.artist, title: 'x' }))
    } else continue

    if (pa.moves.length || pa.leftovers.length || pa.duplicates.length || ops.some((op) => (op.kind === 'art' || op.kind === 'tags') && op.albumId === a.id))
      planAlbums.push(pa)
  }

  // Source folders emptied by this run, plus any empty folders left over from earlier or interrupted runs.
  const rmdirs = new Set<string>()
  if (rules.removeEmptyFolders) {
    for (const d of sourceDirs) rmdirs.add(d)
    for (const d of await emptyDirs(destRoot)) rmdirs.add(d)
    for (const d of rmdirs) ops.push({ kind: 'rmdir', path: d })
  }

  return {
    createdAt: Date.now(),
    albums: planAlbums,
    ops,
    tagValues,
    srcRoot,
    destRoot,
    counts: {
      moves: planAlbums.reduce((n, p) => n + p.moves.length, 0),
      tagWrites: ops.filter((op) => op.kind === 'tags').length,
      art: ops.filter((op) => op.kind === 'art').length,
      rmdirs: rmdirs.size,
      duplicates: planAlbums.reduce((n, p) => n + p.duplicates.length, 0),
      leftovers: planAlbums.reduce((n, p) => n + p.leftovers.length, 0),
    },
  }
}
