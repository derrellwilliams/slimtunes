import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  AudioWaveform,
  Check,
  CheckCheck,
  ChevronDown,
  Copy,
  FolderTree,
  Layers,
  Link2,
  Loader2,
  PartyPopper,
  Search,
  SkipForward,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type AlbumDetail, type AlbumSummary, type Alignment, type Candidate, type Comparison, LIKELY_MATCH, type Release, type ReleaseSummary } from '../../shared/types'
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
  useEffect(() => setCurrent(param), [param])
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
      const { accepted } = await api<{ accepted: number }>('/albums/accept-all', { body: { min: LIKELY_MATCH } })
      toast.success(`Confirmed ${plural(accepted, 'album')}`)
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
        description="Albums SlimTunes wasn’t sure about. Most take one keypress."
        actions={
          likely > 1 && (
            <Button variant="outline" onClick={() => void bulk()}>
              <CheckCheck /> Confirm {likely} matches above {Math.round(LIKELY_MATCH * 100)}%
            </Button>
          )
        }
      />
      {!albums ? null : !id ? (
        <EmptyQueue matching={matching} ready={ready} go={go} />
      ) : (
        <div className="grid items-start gap-6 lg:grid-cols-[17rem_minmax(0,1fr)]">
          <aside className="overflow-hidden rounded-xl border bg-card/40 lg:sticky lg:top-6">
            <div className="type-label flex items-center justify-between border-b px-4 py-3 text-muted-foreground">
              <span className="tabular-nums">{index >= 0 ? `${index + 1} of ${queue.length}` : `${queue.length} to review`}</span>
              <span className="hidden items-center gap-1 lg:flex">
                <Kbd>J</Kbd>
                <Kbd>K</Kbd>
              </span>
            </div>
            <ul className="max-h-64 overflow-y-auto lg:max-h-[calc(100svh-12rem)]">
              {queue.map((a) => (
                <QueueItem key={a.id} a={a} active={a.id === id} onClick={() => select(a.id)} />
              ))}
              {matching && (
                <li className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" /> More arriving as matching runs…
                </li>
              )}
            </ul>
          </aside>
          <AlbumReview key={id} id={id} onDone={next} inQueue={index >= 0} />
        </div>
      )}
    </>
  )
}

function QueueItem({ a, active, onClick }: { a: AlbumSummary; active: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <li>
      <button
        ref={ref}
        onClick={onClick}
        aria-current={active || undefined}
        className={cn('focus-ring flex w-full items-center gap-3 border-l-2 border-transparent px-3.5 py-2 text-left hover:bg-muted/40', active && 'border-foreground bg-muted/60')}
      >
        <AlbumCover releaseId={a.chosen?.id ?? null} className="size-9 rounded-md" />
        <div className="min-w-0 flex-1">
          <div className="type-heading truncate">{a.title}</div>
          <div className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
            <span className="truncate">{a.artist}</span>
          </div>
        </div>
        {a.status === 'unmatched' ? <span className="text-xs text-destructive">No match</span> : <ConfidenceMeter value={a.confidence} compact />}
      </button>
    </li>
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
      <AlbumReview id={param} onDone={() => go('library')} inQueue={false} />
    </>
  )
}

const fmt = (s: number | null | undefined) => (s == null ? '' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`)
const yearOf = (r: ReleaseSummary) => (r.originalDate ?? r.date)?.slice(0, 4)

function releaseMeta(r: ReleaseSummary) {
  return [r.date?.slice(0, 4), r.country, r.formats.join(' + '), `${r.trackCount} tracks`, r.label, r.disambiguation].filter(Boolean).join(' · ')
}

function AlbumReview({ id, onDone, inQueue }: { id: string; onDone: () => void; inQueue: boolean }) {
  const { state, go } = useApp()
  const { data: album } = useApi<AlbumDetail>(`/albums/${id}`, (e) => (e.type === 'album' && e.id === id) || (e.type === 'job' && e.job?.kind === 'fingerprint' && e.job.status !== 'running'))
  const [selected, setSelected] = useState<string | null>(null)
  const [compared, setCompared] = useState<Record<string, Comparison>>({})
  const [loading, setLoading] = useState(false)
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

  useEffect(() => {
    if (!selId || view || loading) return
    setLoading(true)
    api<Comparison>(`/albums/${id}/compare/${selId}`)
      .then((r) => setCompared((c) => ({ ...c, [selId]: r })))
      .catch((e) => toast.error(e.message))
      .finally(() => setLoading(false))
  }, [selId, view, loading, id])

  const act = useCallback(
    async (fn: () => Promise<unknown>, done = true) => {
      setBusy(true)
      try {
        await fn()
        if (done) onDone()
      } catch (e) {
        toast.error((e as Error).message)
      } finally {
        setBusy(false)
      }
    },
    [onDone],
  )

  const accept = useCallback(() => selId && act(() => api(`/albums/${id}/choose`, { body: { releaseId: selId } })), [selId, act, id])
  const action = useCallback((a: string, done = true) => act(() => api(`/albums/${id}/action`, { body: { action: a } }), done), [act, id])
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
  const issues = album.issues
  const untagged = issues.some((i) => i.kind === 'untagged' || i.kind === 'no-candidates')

  return (
    <div className="min-w-0 space-y-4">
      <div className="rounded-xl border bg-card/40">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="type-title truncate text-[1.375rem]">{album.title}</h2>
              <StatusBadge status={album.status} />
            </div>
            <p className="mt-1 truncate text-sm text-muted-foreground">
              {album.artist} · {album.fileCount} files · <span className="type-path">{album.folder}</span>
            </p>
          </div>
        </div>

        {issues.length > 0 && (
          <div className="space-y-1.5 border-b bg-warning/5 px-5 py-3">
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
          <div className="flex items-center gap-3 border-b px-5 py-3 text-sm">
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

        <div className="grid divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <YourFiles album={album} alignment={view?.alignment ?? null} release={view?.release ?? null} />
          <div className="p-5">
            <div className="type-label mb-4 text-muted-foreground">MusicBrainz</div>
            {!selId ? (
              <NoCandidates canFingerprint={canFingerprint} fingerprinting={fingerprinting} onSearch={() => setSearch(true)} onFingerprint={() => void fingerprint()} onSetup={() => go('settings')} />
            ) : !view ? (
              <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
                <Loader2 className="mr-2 size-4 animate-spin" /> Loading tracklist…
              </div>
            ) : (
              <ReleaseView release={view.release} alignment={view.alignment} confidence={view.confidence} />
            )}
          </div>
        </div>

        {view?.destFolder && (
          <div className="flex items-center gap-2 border-t bg-muted/20 px-5 py-2.5 text-sm">
            <FolderTree className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Files go to</span>
            <span className="truncate type-path" title={view.destFolder}>
              {view.destFolder}/
            </span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 border-t px-5 py-3">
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
              {view?.release.releaseGroupId && (
                <DropdownMenuItem onClick={() => setEditions(true)}>
                  <Layers /> Pick another edition
                </DropdownMenuItem>
              )}
              {canFingerprint ? (
                <DropdownMenuItem disabled={fingerprinting} onClick={() => void fingerprint()}>
                  <AudioWaveform /> Identify by sound <span className="ml-auto">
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

      {others.length > 0 && (
        <div className="rounded-xl border bg-card/40">
          <div className="type-label border-b px-5 py-3.5 text-muted-foreground">Other possible matches</div>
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
        onLink={(link) => act(() => api(`/albums/${id}/choose`, { body: { releaseId: link } }))}
      />
      {view?.release.releaseGroupId && (
        <EditionsDialog open={editions} onOpenChange={setEditions} albumId={id} currentId={view.release.id} onPick={(rid) => setSelected(rid)} />
      )}
    </div>
  )
}

function YourFiles({ album, alignment, release }: { album: AlbumDetail; alignment: Alignment[] | null; release: Release | null }) {
  const byPath = new Map(alignment?.map((a) => [a.filePath, a]))
  const tracks = new Map(release?.tracks.map((t) => [t.id, t]))
  const dupes = new Set(album.duplicateFiles)
  return (
    <div className="p-5">
      <div className="type-label mb-4 text-muted-foreground">Your files</div>
      <ul className="space-y-0.5 text-sm">
        {album.files.map((f) => {
          const a = byPath.get(f.path)
          const t = a?.trackId ? tracks.get(a.trackId) : null
          const isDupe = dupes.has(f.path)
          return (
            <li key={f.path} className={cn('flex items-center gap-2 rounded-md px-2 py-1', !t && alignment && !isDupe && 'bg-destructive/5')}>
              <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{f.tags.track ?? ''}</span>
              <span className="min-w-0 flex-1 truncate">{f.tags.title || <span className="text-muted-foreground italic">{f.rel.split('/').pop()}</span>}</span>
              {isDupe && <span className="text-xs text-duplicate">duplicate</span>}
              <span className="type-label text-[0.625rem] text-muted-foreground">{f.format}</span>
              <span className="w-10 text-right text-xs tabular-nums text-muted-foreground">{fmt(f.duration)}</span>
              {alignment && !isDupe && (t ? <Check aria-label="Matched" className="size-3.5 text-success" /> : <X aria-label="Not matched" className="size-3.5 text-destructive" />)}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ReleaseView({ release, alignment, confidence }: { release: Release; alignment: Alignment[]; confidence: number }) {
  const matched = new Map(alignment.filter((a) => a.trackId).map((a) => [a.trackId!, a]))
  const discs = [...new Set(release.tracks.map((t) => t.disc))]
  return (
    <div>
      <div className="mb-4 flex gap-4">
        <AlbumCover releaseId={release.id} size={500} className="size-24" />
        <div className="min-w-0 flex-1 space-y-1">
          <a href={`https://musicbrainz.org/release/${release.id}`} target="_blank" rel="noreferrer noopener" className="type-title block truncate hover:underline">
            {release.title}
          </a>
          <div className="truncate text-sm">{release.artist}</div>
          <div className="text-xs text-muted-foreground">{releaseMeta(release)}</div>
          <ConfidenceMeter value={confidence} />
        </div>
      </div>
      <ul className="space-y-0.5 text-sm">
        {release.tracks.map((t) => {
          const a = matched.get(t.id)
          const drift = a?.durationDiff != null && Math.abs(a.durationDiff) > 7
          return (
            <li key={t.id} className={cn('flex items-center gap-2 rounded-md px-2 py-1', !a && 'text-muted-foreground')}>
              <span className="w-8 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                {discs.length > 1 ? `${t.disc}-` : ''}
                {t.position}
              </span>
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              <span className={cn('w-10 text-right text-xs tabular-nums', drift ? 'text-warning' : 'text-muted-foreground')}>{fmt(t.length)}</span>
              {a ? <Check aria-label="Matched" className="size-3.5 text-success" /> : <span className="w-3.5 text-center text-xs" aria-label="No file">–</span>}
            </li>
          )
        })}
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
