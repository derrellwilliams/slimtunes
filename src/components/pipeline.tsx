import { ArrowRight, Check, Disc3, FolderSearch, FolderTree, ListChecks, Loader2 } from 'lucide-react'
import type { ComponentType } from 'react'
import type { Job, PublicState } from '../../shared/types'
import { Button } from '@/components/ui/button'
import type { Route } from '@/lib/app'
import { etaFor } from '@/lib/job'
import { needsReview, plural, readyToOrganize } from '@/lib/stats'
import { cn } from '@/lib/utils'

type Phase = 'done' | 'active' | 'attention' | 'next' | 'todo'

interface Stage {
  key: string
  label: string
  icon: ComponentType<{ className?: string }>
  phase: Phase
  value: string
  caption: string
  progress?: number | null
  to?: Route
}

/** The whole flow on one card: where the library is, what's happening now, and the one thing to do next. */
export function Pipeline({ state, job, go, onScan, onMatch }: { state: PublicState; job: Job | null; go: (r: Route) => void; onScan: () => void; onMatch: () => void }) {
  const s = state.stats.byStatus
  const tracks = state.stats.tracks
  const albums = state.stats.albums
  const pending = s.pending ?? 0
  const needs = needsReview(s)
  const ready = readyToOrganize(s)
  const organized = s.applied ?? 0
  const busy = job?.status === 'running'
  const scanning = busy && job.kind === 'scan'
  const matching = busy && job.kind === 'match'
  const pct = busy && job.total ? job.done / job.total : null
  const eta = etaFor(job)

  const stages: Stage[] = [
    {
      key: 'scan',
      label: 'Scan',
      icon: FolderSearch,
      phase: scanning ? 'active' : tracks ? 'done' : 'next',
      value: scanning ? (job.total ? job.done.toLocaleString() : '…') : tracks.toLocaleString(),
      caption: scanning ? (job.total ? `of ${plural(job.total, 'file')}` : 'Looking for music') : `tracks in ${plural(albums, 'album')}`,
      progress: scanning ? pct : undefined,
    },
    {
      key: 'match',
      label: 'Match',
      icon: Disc3,
      phase: matching ? 'active' : !tracks ? 'todo' : pending ? 'next' : 'done',
      value: matching ? job.done.toLocaleString() : (albums - pending).toLocaleString(),
      caption: matching ? `of ${plural(job.total, 'album')}` : pending ? `matched · ${pending.toLocaleString()} waiting` : 'albums matched',
      progress: matching ? pct : undefined,
    },
    {
      key: 'review',
      label: 'Review',
      icon: ListChecks,
      phase: needs ? 'attention' : tracks && !pending ? 'done' : 'todo',
      value: needs.toLocaleString(),
      caption: needs ? (needs === 1 ? 'album needs you' : 'albums need you') : 'nothing to check',
      to: needs ? 'review' : undefined,
    },
    {
      key: 'organize',
      label: 'Organize',
      icon: FolderTree,
      phase: ready ? (needs ? 'next' : 'attention') : organized ? 'done' : 'todo',
      value: ready ? ready.toLocaleString() : organized.toLocaleString(),
      caption: ready ? `ready${organized ? ` · ${organized.toLocaleString()} done` : ''}` : 'albums organized',
      to: ready ? 'organize' : undefined,
    },
  ]

  // The one thing to do next.
  let title: string
  let body: string
  let action: { label: string; run: () => void } | null = null
  if (scanning) {
    title = 'Reading your files'
    body = 'Matching starts on its own as soon as this finishes.'
  } else if (matching) {
    title = `Matching ${job.done.toLocaleString()} of ${plural(job.total, 'album')} with MusicBrainz`
    body = `${eta ? `${eta[0].toUpperCase()}${eta.slice(1)}. ` : ''}MusicBrainz allows one request a second. Albums that need you show up in Review as they're found.`
    if (needs) action = { label: `Start reviewing (${needs.toLocaleString()})`, run: () => go('review') }
  } else if (!tracks) {
    title = 'Scan your library'
    body = 'Reads the tags of every music file in this folder, then matches them automatically.'
    action = { label: 'Scan now', run: onScan }
  } else if (pending) {
    title = `${plural(pending, 'album')} still to match`
    body = 'Matching was interrupted. Pick up where it left off.'
    action = { label: 'Resume matching', run: onMatch }
  } else if (needs) {
    title = `${plural(needs, 'album needs', 'albums need')} a quick decision`
    body = 'Most take one keypress: confirm the match, pick an edition, or skip.'
    action = { label: 'Start review', run: () => go('review') }
  } else if (ready) {
    title = `${plural(ready, 'album is', 'albums are')} ready to organize`
    body = 'See every move and tag change before anything happens. You can undo the whole run.'
    action = { label: 'Organize', run: () => go('organize') }
  } else {
    title = 'Everything is organized'
    body = 'Got new music? Drop it anywhere in this folder and rescan. Only new files are read, so it’s quick.'
    action = { label: 'Rescan', run: onScan }
  }

  return (
    <section aria-label="Progress" className="mb-10 overflow-hidden rounded-2xl border bg-card/40">
      <ol className="grid grid-cols-2 md:grid-cols-4">
        {stages.map((st, i) => (
          <StageCell key={st.key} stage={st} index={i} go={go} />
        ))}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-4 border-t bg-muted/20 px-6 py-5">
        <div className="min-w-0 space-y-1.5">
          <h2 className="type-title">{title}</h2>
          <p className="type-body max-w-xl text-muted-foreground">{body}</p>
        </div>
        {action && (
          <Button size="lg" className="h-10 px-4" disabled={busy && !matching} onClick={action.run}>
            {action.label} <ArrowRight />
          </Button>
        )}
      </div>
    </section>
  )
}

function StageCell({ stage: st, index, go }: { stage: Stage; index: number; go: (r: Route) => void }) {
  const Icon = st.icon
  const inner = (
    <>
      <div className="mb-6 flex items-center justify-between gap-2">
        <span className={cn('type-label', st.phase === 'todo' ? 'text-muted-foreground/50' : 'text-muted-foreground')}>
          <span className="tabular-nums">{String(index + 1).padStart(2, '0')}</span>
          <span className="ml-2">{st.label}</span>
        </span>
        <span
          className={cn(
            'flex size-5 items-center justify-center rounded-full border',
            st.phase === 'done' && 'border-success/40 bg-success/15 text-success',
            st.phase === 'active' && 'border-foreground/30 bg-foreground/10',
            st.phase === 'attention' && 'border-warning/50 bg-warning/15 text-warning',
            st.phase === 'next' && 'border-foreground/40 text-foreground',
            st.phase === 'todo' && 'text-muted-foreground',
          )}
        >
          {st.phase === 'done' ? <Check className="size-3" /> : st.phase === 'active' ? <Loader2 className="size-3 animate-spin" /> : <Icon className="size-3" />}
        </span>
      </div>
      <div className={cn('type-figure', st.phase === 'attention' && 'text-warning', st.phase === 'todo' && 'text-muted-foreground/40')}>
        {st.value}
      </div>
      <div className="type-caption mt-2 truncate">{st.caption}</div>
      {st.progress !== undefined && (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-muted">
          <div
            className={cn('h-full rounded-full bg-foreground transition-[width] duration-300', st.progress === null && 'w-1/3 animate-pulse')}
            style={st.progress !== null ? { width: `${Math.round(st.progress * 100)}%` } : undefined}
          />
        </div>
      )}
    </>
  )
  const pad = 'block h-full w-full px-6 py-5 text-left'
  return (
    <li className={cn(index > 0 && 'border-l max-md:[&:nth-child(3)]:border-l-0', index > 1 && 'max-md:border-t', st.phase === 'active' && 'bg-foreground/[0.03]')}>
      {st.to ? (
        <button onClick={() => go(st.to!)} className={cn(pad, 'focus-ring transition-colors hover:bg-muted/40')}>
          {inner}
        </button>
      ) : (
        <div className={pad}>{inner}</div>
      )}
    </li>
  )
}
