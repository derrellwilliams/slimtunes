import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  AudioWaveform,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderTree,
  Layers,
  Link2,
  Loader2,
  PartyPopper,
  Search,
  SkipForward,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  type AlbumDetail,
  type AlbumSummary,
  type Alignment,
  type Candidate,
  type Comparison,
  type IssueKind,
  LIKELY_MATCH,
  type Release,
  type ReleaseSummary,
  type TrackFile,
} from '../../shared/types'
import { AlbumCover } from '@/components/album-cover'
import { PageHeader } from '@/components/page-header'
import { ConfidenceMeter, StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Kbd } from '@/components/kbd'
import { api, useApi } from '@/lib/api'
import { useApp } from '@/lib/app'
import { isRunning, useJob } from '@/lib/job'
import { plural, readyToOrganize } from '@/lib/stats'
import { cn } from '@/lib/utils'

const QUEUE = new Set(['review', 'unmatched'])

/** Every Review decision advances at once, so each one offers an Undo that puts the albums back as they were. */
function undoToast(message: string, ids: string[], after?: () => void) {
  toast.success(message, {
    action: {
      label: 'Undo',
      onClick: () =>
        void api<{ undone: number }>('/albums/undo', { body: { ids } })
          .then(({ undone }) => {
            if (undone) after?.()
            else toast.info('Nothing to undo: that album has changed since.')
          })
          .catch((e: Error) => toast.error(e.message)),
    },
  })
}

/** The review queue: the list on the left, one album on the right. */
export function ReviewPage() {
  const { param, go, state } = useApp()
  const job = useJob()
  const { data: albums } = useApi<AlbumSummary[]>('/albums', (e) => e.type === 'albums' || e.type === 'album')
  const queue = useMemo(
    () => (albums ?? []).filter((a) => QUEUE.has(a.status)).sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    [albums],
  )
  const [current, setCurrent] = useState<string | null>(param)
  // Follow the URL: when the route's album changes, select it (adjusting state during render, not in an effect).
  const [routeParam, setRouteParam] = useState(param)
  if (param !== routeParam) {
    setRouteParam(param)
    setCurrent(param)
  }
  // Fall through to the first album in the queue when nothing (or a finished album) is selected.
  const id = current && (queue.some((a) => a.id === current) || current === param) ? current : (queue[0]?.id ?? null)
  const index = queue.findIndex((a) => a.id === id)

  const select = useCallback(
    (next: string | null) => {
      setCurrent(next)
      if (param) go('review')
    },
    [param, go],
  )
  const next = useCallback(() => {
    const after = queue.filter((a) => a.id !== id)
    select(after[Math.max(0, Math.min(index, after.length - 1))]?.id ?? null)
  }, [queue, id, index, select])

  // j / k move through the queue.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input,textarea,select,[contenteditable],[role=menu],[role=dialog]')) return
      if (e.key === 'j' && index < queue.length - 1) select(queue[index + 1].id)
      else if (e.key === 'k' && index > 0) select(queue[index - 1].id)
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [index, queue, select])

  const likely = queue.filter((a) => a.status === 'review' && (a.confidence ?? 0) >= LIKELY_MATCH && !a.issues.some((i) => i.kind === 'duplicate-album')).length
  const bulk = async () => {
    try {
      const { accepted, ids } = await api<{ accepted: number; ids: string[] }>('/albums/accept-all', { body: { min: LIKELY_MATCH } })
      if (ids.length) undoToast(`Confirmed ${plural(accepted, 'album')}`, ids)
      else toast.info('No matches left to confirm.')
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const matching = isRunning(job, 'match')
  const ready = readyToOrganize(state?.stats.byStatus ?? {})

  return (
    <>
      <PageHeader
        title="Review"
        actions={
          <>
            {likely > 1 && (
              <Button variant="outline" onClick={() => void bulk()}>
                <CheckCheck /> Confirm {likely} matches above {Math.round(LIKELY_MATCH * 100)}%
              </Button>
            )}
            {id && <QueuePager queue={queue} id={id} index={index} matching={matching} select={select} />}
          </>
        }
      />
      {!albums ? null : !id ? <EmptyQueue matching={matching} ready={ready} go={go} /> : <AlbumReview key={id} id={id} onDone={next} inQueue={index >= 0} />}
    </>
  )
}

/** ‹ 1 of 6 › in the page header. The middle opens the whole queue; J / K also step through it. */
function QueuePager(p: { queue: AlbumSummary[]; id: string; index: number; matching: boolean; select: (id: string) => void }) {
  const { queue, id, index, select } = p
  return (
    <div className="flex items-center gap-1">
      <Button variant="outline" size="icon" aria-label="Previous album" title="Previous (K)" disabled={index <= 0} onClick={() => select(queue[index - 1].id)}>
        <ChevronLeft />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" className="tabular-nums" />}>
          {index >= 0 ? `${index + 1} of ${queue.length}` : `${queue.length} to review`} <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-80">
          {queue.map((a) => (
            <DropdownMenuItem key={a.id} onClick={() => select(a.id)} className={cn('gap-3 py-1.5', a.id === id && 'bg-muted')}>
              <AlbumCover releaseId={a.chosen?.id ?? null} className="size-8 shrink-0 rounded" />
              <span className="min-w-0 flex-1">
                <span className="type-heading block truncate" title={a.title}>{a.title}</span>
                <span className="type-caption block truncate">{a.artist}</span>
              </span>
              {a.status === 'unmatched' ? <span className="text-xs text-destructive">No match</span> : <ConfidenceMeter value={a.confidence} compact />}
            </DropdownMenuItem>
          ))}
          {p.matching && (
            <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" /> More arriving as matching runs…
            </div>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="outline" size="icon" aria-label="Next album" title="Next (J)" disabled={index >= queue.length - 1} onClick={() => select(queue[index + 1].id)}>
        <ChevronRight />
      </Button>
    </div>
  )
}

function EmptyQueue({ matching, ready, go }: { matching: boolean; ready: number; go: (r: 'organize' | 'library') => void }) {
  if (matching)
    return (
      <div className="flex flex-col items-center rounded-xl border border-dashed py-20 text-center">
        <Loader2 className="mb-4 size-6 animate-spin text-muted-foreground" />
        <h2 className="type-title">Matching your albums</h2>
        <p className="type-body mt-2 max-w-sm text-muted-foreground">Anything SlimTunes isn’t sure about shows up here as soon as it’s found.</p>
      </div>
    )
  return (
    <div className="flex flex-col items-center rounded-xl border border-dashed py-20 text-center">
      <PartyPopper className="mb-4 size-8 text-muted-foreground" />
      <h2 className="type-title">Nothing left to review</h2>
      <p className="type-body mt-2 max-w-sm text-muted-foreground">
        {ready ? `${plural(ready, 'album is', 'albums are')} ready. See exactly what will change before anything moves.` : 'Every album is matched, skipped, or set aside.'}
      </p>
      <Button className="mt-6" onClick={() => go(ready ? 'organize' : 'library')}>
        {ready ? 'Organize' : 'Back to Library'} <ArrowRight />
      </Button>
    </div>
  )
}

/** One album outside the queue (opened from Library): same tools, plus a way back. */
export function AlbumPage() {
  const { param, go } = useApp()
  if (!param) return null
  return (
    <>
      <Button variant="ghost" size="sm" className="mb-4 -ml-2" onClick={() => history.back()}>
        <ArrowLeft /> Back
      </Button>
      <AlbumReview id={param} onDone={() => go('library')} inQueue={false} page />
    </>
  )
}

/** How each decision reads in its Undo toast. Rematching isn't a decision, so it has none. */
const DECISION = new Map([
  ['skip', 'skipped'],
  ['leave', 'left as is'],
  ['singles', 'treated as individual songs'],
  ['duplicate', 'set aside as a duplicate'],
])

const fmt = (s: number | null | undefined) => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`)
const yearOf = (r: ReleaseSummary) => (r.originalDate ?? r.date)?.slice(0, 4)

function releaseMeta(r: ReleaseSummary) {
  return [r.date?.slice(0, 4), r.country, r.formats.join(' + '), `${r.trackCount} tracks`, r.label, r.disambiguation].filter(Boolean).join(' · ')
}

/** `page`: this is the whole page (opened from Library), so the album title is its h1. */
function AlbumReview({ id, onDone, inQueue, page }: { id: string; onDone: () => void; inQueue: boolean; page?: boolean }) {
  const { state, go } = useApp()
  const { data: album } = useApi<AlbumDetail>(`/albums/${id}`, (e) => (e.type === 'album' && e.id === id) || (e.type === 'job' && e.job?.kind === 'fingerprint' && e.job.status !== 'running'))
  const [selected, setSelected] = useState<string | null>(null)
  const [compared, setCompared] = useState<Record<string, Comparison>>({})
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState(false)
  const [editions, setEditions] = useState(false)
  const job = useJob()
  const canFingerprint = !!state?.fpcalc && !!state?.hasAcoustidKey

  const selId = selected ?? album?.chosen?.id ?? album?.candidates[0]?.release.id ?? null
  const view = useMemo<Comparison | null>(() => {
    if (!album || !selId) return null
    if (compared[selId]) return compared[selId]
    if (album.release?.id === selId && album.alignment) return { release: album.release, alignment: album.alignment, confidence: album.confidence ?? 0, destFolder: album.destFolder }
    return null
  }, [album, selId, compared])

  // Each release is fetched once. A failure stays failed until "Try again", so an unreachable MusicBrainz
  // doesn't turn into a request (and a toast) every second.
  const requested = useRef(new Set<string>())
  const [failed, setFailed] = useState<Record<string, string>>({})
  const load = useCallback(
    (releaseId: string) => {
      requested.current.add(releaseId)
      api<Comparison>(`/albums/${id}/compare/${releaseId}`)
        .then((r) => setCompared((c) => ({ ...c, [releaseId]: r })))
        .catch((e: Error) => setFailed((f) => ({ ...f, [releaseId]: e.message })))
    },
    [id],
  )
  useEffect(() => {
    if (selId && !view && !requested.current.has(selId)) load(selId)
  }, [selId, view, load])
  const retry = (releaseId: string) => {
    setFailed((f) => Object.fromEntries(Object.entries(f).filter(([k]) => k !== releaseId)))
    load(releaseId)
  }

  // `decided` names the decision for the Undo toast; leave it out for steps that don't settle the album.
  const act = useCallback(
    async (fn: () => Promise<unknown>, done = true, decided?: string) => {
      setBusy(true)
      try {
        const res = (await fn()) as { undo?: boolean } | undefined
        if (decided && res?.undo) undoToast(decided, [id], () => go(inQueue ? 'review' : 'album', id))
        if (done) onDone()
      } catch (e) {
        toast.error((e as Error).message)
      } finally {
        setBusy(false)
      }
    },
    [onDone, id, go, inQueue],
  )

  // The name the user sees in the header: the picked release, else the folder's tags.
  const shown = view?.release.title ?? album?.title
  const name = shown ? `“${shown}”` : 'Album'
  const accept = useCallback(() => selId && act(() => api(`/albums/${id}/choose`, { body: { releaseId: selId } }), true, `${name} confirmed`), [selId, act, id, name])
  const action = useCallback(
    (a: string, done = true) => act(() => api(`/albums/${id}/action`, { body: { action: a } }), done, DECISION.has(a) ? `${name} ${DECISION.get(a)}` : undefined),
    [act, id, name],
  )
  const fingerprint = useCallback(() => act(() => api(`/albums/${id}/fingerprint`, { body: {} }), false), [act, id])

  // Keyboard: Enter = use release, S = skip, / = search, F = fingerprint
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (search || editions || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      // Leave keys alone in fields and open menus; Enter on a focused button or link already activates it.
      const target = e.target as HTMLElement
      if (target.closest('input,textarea,select,[contenteditable],[role=menu],[role=dialog]')) return
      if (e.key === 'Enter' && target.closest('button,a,[role=button]')) return
      if (e.key === 'Enter' && view) void accept()
      else if (e.key === 's' && inQueue) void action('skip')
      else if (e.key === '/') {
        e.preventDefault()
        setSearch(true)
      } else if (e.key === 'f' && canFingerprint) void fingerprint()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [accept, action, fingerprint, view, search, editions, inQueue, canFingerprint])

  if (!album) return <div className="h-96 animate-pulse rounded-xl border bg-card/40" />

  const fingerprinting = isRunning(job, 'fingerprint')
  const others = album.candidates.filter((c) => c.release.id !== selId)
  // The tracklist already shows partial, extra, timing and confidence; the duplicate row shows the other copy.
  const issues = album.issues.filter((i) => !IN_TRACKLIST.has(i.kind) && !(i.kind === 'duplicate-album' && album.duplicateOf.length))
  const untagged = issues.some((i) => i.kind === 'untagged' || i.kind === 'no-candidates')
  const release = view?.release ?? null
  const formats = [...new Set(album.files.map((f) => f.format.toUpperCase()))].join(' + ')
  const Title = page ? 'h1' : 'h2'

  return (
    <div className="min-w-0 space-y-6">
      <div className="overflow-hidden rounded-xl border bg-card/40">
        <div className="flex flex-col gap-6 p-6 sm:flex-row">
          <AlbumCover releaseId={selId} size={500} className="size-36 shrink-0 rounded-lg" />
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-3">
              <StatusBadge status={album.status} />
              {view && <ConfidenceMeter value={view.confidence} />}
            </div>
            <Title className="type-title mt-3 truncate text-[1.5rem]" title={release?.title ?? album.title}>
              {release ? (
                <a href={`https://musicbrainz.org/release/${release.id}`} target="_blank" rel="noreferrer noopener" className="hover:underline">
                  {release.title}
                </a>
              ) : (
                album.title
              )}
            </Title>
            <div className="mt-1 truncate" title={release?.artist ?? album.artist}>{release?.artist ?? album.artist}</div>
            {release && <div className="type-caption mt-1 truncate">{releaseMeta(release)}</div>}
            <div className="type-caption mt-1 truncate">
              {plural(album.fileCount, `${formats} file`)} in <span className="type-path">{album.folder}</span>
            </div>

            <div className="mt-auto flex flex-wrap items-center gap-2 pt-5">
              <Button disabled={!view || busy} onClick={() => void accept()}>
                <Check /> Use this release <Kbd>↵</Kbd>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" disabled={busy} />}>
                  Not right? <ChevronDown />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-72">
                  <DropdownMenuItem onClick={() => setSearch(true)}>
                    <Search /> Search MusicBrainz
                    <span className="ml-auto">
                      <Kbd>/</Kbd>
                    </span>
                  </DropdownMenuItem>
                  {release?.releaseGroupId && (
                    <DropdownMenuItem onClick={() => setEditions(true)}>
                      <Layers /> Pick another edition
                    </DropdownMenuItem>
                  )}
                  {canFingerprint ? (
                    <DropdownMenuItem disabled={fingerprinting} onClick={() => void fingerprint()}>
                      <AudioWaveform /> Identify by sound{' '}
                      <span className="ml-auto">
                        <Kbd>F</Kbd>
                      </span>
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onClick={() => go('settings')}>
                      <AudioWaveform /> Set up identify-by-sound…
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => void action('singles')}>Treat as individual songs</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void action('leave')}>Leave these files as they are</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void action('duplicate')}>Move to _duplicates</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => void action('reset', false)}>Start over (rematch)</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {fingerprinting && (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" /> Listening…
                </span>
              )}
              <div className="flex-1" />
              {inQueue && (
                <Button variant="ghost" disabled={busy} onClick={() => void action('skip')}>
                  Skip for now <Kbd>S</Kbd> <SkipForward />
                </Button>
              )}
            </div>
          </div>
        </div>

        {issues.length > 0 && (
          <div className="space-y-1.5 border-t bg-warning/5 px-6 py-3">
            {issues.map((i) => (
              <div key={i.kind + i.message} className="flex items-start gap-2 text-sm">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                <span>{i.message}</span>
              </div>
            ))}
            {untagged && (
              <p className="pl-6 text-sm text-muted-foreground">
                {canFingerprint ? (
                  'Try fingerprinting: it identifies songs by how they sound, not their tags.'
                ) : (
                  <>
                    Fingerprinting can identify these by how they sound.{' '}
                    <button className="focus-ring underline" onClick={() => go('settings')}>
                      Set it up
                    </button>
                  </>
                )}
              </p>
            )}
          </div>
        )}

        {album.duplicateOf.length > 0 && (
          <div className="flex items-center gap-3 border-t px-6 py-3 text-sm">
            <Copy className="size-4 text-duplicate" />
            <span className="flex-1">
              Also in your library:{' '}
              {album.duplicateOf.map((d) => (
                <span key={d.id} className="type-path">
                  {d.folder} ({d.fileCount} files{d.lossless ? ', lossless' : ''})
                </span>
              ))}
            </span>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void action('duplicate')}>
              Move this copy to _duplicates
            </Button>
          </div>
        )}

        <div className="border-t p-6">
          {!selId ? (
            <>
              <NoCandidates canFingerprint={canFingerprint} fingerprinting={fingerprinting} onSearch={() => setSearch(true)} onFingerprint={() => void fingerprint()} onSetup={() => go('settings')} />
              <FileList title="Your files" files={album.files} />
            </>
          ) : !view && failed[selId] ? (
            <div className="flex h-48 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
              <span className="flex items-center">
                <AlertTriangle className="mr-2 size-4 text-warning" /> Couldn’t load the tracklist: {failed[selId]}
              </span>
              <Button variant="outline" size="sm" onClick={() => retry(selId)}>
                Try again
              </Button>
            </div>
          ) : !view ? (
            <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
              <Loader2 className="mr-2 size-4 animate-spin" /> Loading tracklist…
            </div>
          ) : (
            <Tracklist album={album} release={view.release} alignment={view.alignment} />
          )}
        </div>

        {view?.destFolder && (
          <div className="flex items-center gap-2 border-t bg-muted/20 px-6 py-2.5 text-sm">
            <FolderTree className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Files go to</span>
            <span className="truncate type-path" title={view.destFolder}>
              {view.destFolder}/
            </span>
          </div>
        )}
      </div>

      {others.length > 0 && (
        <div className="rounded-xl border bg-card/40">
          <div className="type-label border-b px-6 py-3.5 text-muted-foreground">Other possible matches</div>
          <div className="divide-y">
            {others.map((c) => (
              <CandidateRow key={c.release.id} c={c} onClick={() => setSelected(c.release.id)} />
            ))}
          </div>
        </div>
      )}

      <SearchDialog
        open={search}
        onOpenChange={setSearch}
        album={album}
        onSearch={(artist, title) =>
          act(async () => {
            await api(`/albums/${id}/search`, { body: { artist, album: title } })
            setSelected(null)
          }, false)
        }
        onLink={(link) => act(() => api(`/albums/${id}/choose`, { body: { releaseId: link } }), true, `${name} confirmed`)}
      />
      {release?.releaseGroupId && <EditionsDialog open={editions} onOpenChange={setEditions} albumId={id} currentId={release.id} onPick={(rid) => setSelected(rid)} />}
    </div>
  )
}

/** Issues the merged tracklist already makes visible, so they aren't repeated as warnings. */
const IN_TRACKLIST = new Set<IssueKind>(['partial', 'extra', 'duration', 'low-confidence'])
const DRIFT = 7 // seconds; matches the matcher's "duration" issue

/** One list: every track on the release, with your matching file folded into its row. */
function Tracklist({ album, release, alignment }: { album: AlbumDetail; release: Release; alignment: Alignment[] }) {
  const files = new Map(album.files.map((f) => [f.path, f]))
  const byTrack = new Map(alignment.filter((a) => a.trackId).map((a) => [a.trackId!, a]))
  const matchedFiles = new Set(alignment.filter((a) => a.trackId).map((a) => a.filePath))
  const dupes = new Set(album.duplicateFiles)
  const loose = album.files.filter((f) => !dupes.has(f.path) && !matchedFiles.has(f.path))
  const dupeFiles = album.files.filter((f) => dupes.has(f.path))
  const multiDisc = new Set(release.tracks.map((t) => t.disc)).size > 1
  const drift = [...byTrack.values()].filter((a) => a.durationDiff != null && Math.abs(a.durationDiff) > DRIFT).length

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h3 className="type-label text-muted-foreground">Tracklist</h3>
        <span className="type-caption tabular-nums">
          You have {byTrack.size} of {release.tracks.length}
          {drift > 0 && ` · ${plural(drift, 'length differs', 'lengths differ')}`}
        </span>
      </div>
      <ul className="text-sm">
        {release.tracks.map((t) => {
          const a = byTrack.get(t.id)
          const f = a ? files.get(a.filePath) : undefined
          const off = a?.durationDiff != null && Math.abs(a.durationDiff) > DRIFT
          const renamed = f?.tags.title && a && a.titleScore < 0.8 ? f.tags.title : null
          return (
            <li key={t.id} className="flex items-center gap-3 border-b border-border/50 py-2 last:border-0">
              <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                {multiDisc ? `${t.disc}-` : ''}
                {t.position}
              </span>
              <span className={cn('min-w-0 flex-1', !a && 'text-muted-foreground')}>
                <span className="block truncate" title={t.title}>{t.title}</span>
                {renamed && <span className="type-caption block truncate">Your file: {renamed}</span>}
              </span>
              {off && <span className="text-xs tabular-nums text-warning">yours {fmt(f?.duration)}</span>}
              <span className={cn('w-10 text-right text-xs tabular-nums', off ? 'text-warning' : 'text-muted-foreground')}>{fmt(t.length)}</span>
              <span className="flex w-14 justify-end">
                {a ? <Check aria-label="You have this track" className="size-4 text-success" /> : <span className="type-caption">missing</span>}
              </span>
            </li>
          )
        })}
      </ul>
      {loose.length > 0 && <FileList title="Your files not on this release" files={loose} />}
      {dupeFiles.length > 0 && <FileList title="Lower-quality duplicates" files={dupeFiles} />}
    </div>
  )
}

function FileList({ title, files }: { title: string; files: TrackFile[] }) {
  return (
    <div className="mt-6">
      <h3 className="type-label mb-2 text-muted-foreground">{title}</h3>
      <ul className="text-sm">
        {files.map((f) => (
          <li key={f.path} className="flex items-center gap-3 border-b border-border/50 py-2 last:border-0">
            <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{f.tags.track ?? ''}</span>
            <span className="min-w-0 flex-1 truncate">{f.tags.title || <span className="type-path">{f.rel.split('/').pop()}</span>}</span>
            <span className="type-label text-muted-foreground">{f.format}</span>
            <span className="w-10 text-right text-xs tabular-nums text-muted-foreground">{fmt(f.duration)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function NoCandidates(p: { canFingerprint: boolean; fingerprinting: boolean; onSearch: () => void; onFingerprint: () => void; onSetup: () => void }) {
  return (
    <div className="flex h-48 flex-col items-center justify-center gap-3 text-center text-sm text-muted-foreground">
      <p>No matches yet.</p>
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={p.onSearch}>
          <Search /> Search by name
        </Button>
        {p.canFingerprint ? (
          <Button size="sm" variant="outline" disabled={p.fingerprinting} onClick={p.onFingerprint}>
            <AudioWaveform /> Identify by sound
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={p.onSetup}>
            <AudioWaveform /> Set up identify-by-sound
          </Button>
        )}
      </div>
    </div>
  )
}

function CandidateRow({ c, onClick }: { c: Candidate; onClick: () => void }) {
  return (
    <button onClick={onClick} className="focus-ring flex w-full items-center gap-3 px-5 py-2.5 text-left text-sm hover:bg-muted/40">
      <AlbumCover releaseId={c.release.id} className="size-9 rounded-md" />
      <div className="min-w-0 flex-1">
        <div className="truncate">
          {c.release.title} <span className="text-muted-foreground">— {c.release.artist}</span>
        </div>
        <div className="truncate text-xs text-muted-foreground">{releaseMeta(c.release)}</div>
      </div>
      {c.source === 'fingerprint' && <span className="text-xs text-special">by sound</span>}
      {c.alignment ? <ConfidenceMeter value={c.confidence} /> : <span className="text-xs text-muted-foreground">compare</span>}
    </button>
  )
}

function SearchDialog({
  open,
  onOpenChange,
  album,
  onSearch,
  onLink,
}: {
  open: boolean
  onOpenChange: (o: boolean) => void
  album: AlbumDetail
  onSearch: (artist: string, album: string) => Promise<unknown>
  onLink: (link: string) => Promise<unknown>
}) {
  const [artist, setArtist] = useState(album.artist)
  const [title, setTitle] = useState(album.title)
  const [link, setLink] = useState('')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Find the right album</DialogTitle>
          <DialogDescription>Fix the names and search again, or paste a link from musicbrainz.org.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            onOpenChange(false)
            void onSearch(artist, title)
          }}
        >
          <label className="grid gap-1.5 text-sm">
            Artist
            <Input value={artist} onChange={(e) => setArtist(e.target.value)} autoFocus />
          </label>
          <label className="grid gap-1.5 text-sm">
            Album
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <Button type="submit" className="w-full">
            <Search /> Search MusicBrainz
          </Button>
        </form>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <div className="h-px flex-1 bg-border" /> or <div className="h-px flex-1 bg-border" />
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            onOpenChange(false)
            void onLink(link)
          }}
        >
          <div className="relative flex-1">
            <Link2 className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="MusicBrainz release link" className="pl-8" placeholder="https://musicbrainz.org/release/…" value={link} onChange={(e) => setLink(e.target.value)} />
          </div>
          <Button type="submit" variant="outline" disabled={!link}>
            Use link
          </Button>
        </form>
        <DialogFooter className="text-xs text-muted-foreground sm:justify-start">
          <a href={`https://musicbrainz.org/search?query=${encodeURIComponent(`${artist} ${title}`)}&type=release`} target="_blank" rel="noreferrer noopener" className="underline">
            Search on musicbrainz.org
          </a>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditionsDialog({ open, onOpenChange, albumId, currentId, onPick }: { open: boolean; onOpenChange: (o: boolean) => void; albumId: string; currentId: string; onPick: (id: string) => void }) {
  const { data, loading } = useApi<ReleaseSummary[]>(open ? `/albums/${albumId}/editions` : null)
  const sorted = (data ?? []).slice().sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'))
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Editions</DialogTitle>
          <DialogDescription>Pick the version that matches your files — track count is usually the giveaway.</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 max-h-[60vh] overflow-y-auto">
          {loading && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
          {sorted.map((r) => (
            <button
              key={r.id}
              onClick={() => {
                onPick(r.id)
                onOpenChange(false)
              }}
              aria-current={r.id === currentId || undefined}
              className={cn('focus-ring flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm hover:bg-muted/60', r.id === currentId && 'bg-muted')}
            >
              <span className="w-12 shrink-0 tabular-nums text-muted-foreground">{yearOf(r) ? r.date?.slice(0, 4) : '—'}</span>
              <span className="min-w-0 flex-1 truncate">
                {r.title}
                {r.disambiguation && <span className="text-muted-foreground"> ({r.disambiguation})</span>}
              </span>
              <span className="text-xs text-muted-foreground">{[r.country, r.formats.join(' + ')].filter(Boolean).join(' · ')}</span>
              <span className="w-16 text-right text-xs tabular-nums">{r.trackCount} tracks</span>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
