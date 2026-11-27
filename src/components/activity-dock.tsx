import { ArrowRight, Check, Loader2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Job } from '../../shared/types'
import { Button } from '@/components/ui/button'
import { useServerEvents } from '@/lib/api'
import { type Route, useApp } from '@/lib/app'
import { etaFor, JOB_LABEL, useJob } from '@/lib/job'
import { useRun } from '@/lib/run'
import { needsReview, plural, readyToOrganize } from '@/lib/stats'
import { cn } from '@/lib/utils'

const DONE_LABEL: Record<Job['kind'], string> = {
  scan: 'Finished reading your files',
  match: 'Matching finished',
  plan: 'Preview ready',
  apply: 'Library organized',
  undo: 'Run undone',
  fingerprint: 'Fingerprinting finished',
}

/**
 * Background work (scanning, matching, fingerprinting) shown as a floating card at the
 * bottom of the window, where it can't be missed, with the next step one click away.
 * Organize/undo runs use the run dialog instead and only land here if the user hides it.
 */
export function ActivityDock() {
  const job = useJob()
  const run = useRun()
  const { route, go, state } = useApp()
  const [dismissed, setDismissed] = useState<Job | null>(null)
  const [expired, setExpired] = useState<Job | null>(null)
  // A job that had already finished before this page loaded isn't news; forget it once new work starts.
  const [seen, setSeen] = useState(() => job)
  useServerEvents((e) => {
    if (seen && e.type === 'job' && e.job?.status === 'running') setSeen(null)
  })

  // A finished job lingers for a few seconds so its outcome registers; errors stay until dismissed.
  useEffect(() => {
    if (job?.status !== 'done') return
    const t = setTimeout(() => setExpired(job), 6000)
    return () => clearTimeout(t)
  }, [job])

  if (!job || dismissed === job || expired === job) return null
  if (job.status !== 'running' && seen && job.kind === seen.kind && job.status === seen.status && job.message === seen.message) return null
  if (run && run.request.kind === job.kind) return null // the run dialog is already showing this
  if (route === 'library' && (job.kind === 'scan' || job.kind === 'match') && job.status === 'running') return null // the pipeline card shows it big
  if (job.kind === 'plan') return null // background work after a scan; the Organize page shows its own building state

  const needs = needsReview(state?.stats.byStatus ?? {})
  const ready = readyToOrganize(state?.stats.byStatus ?? {})
  const running = job.status === 'running'
  const pct = running && job.total ? Math.round((job.done / job.total) * 100) : null
  const eta = etaFor(job)

  let cta: { label: string; to: Route } | null = null
  if ((job.kind === 'match' || job.kind === 'fingerprint') && needs > 0 && route !== 'review') cta = { label: `Review ${needs.toLocaleString()}`, to: 'review' }
  else if (!running && job.kind === 'match' && ready > 0 && route !== 'organize') cta = { label: 'Organize', to: 'organize' }
  else if (!running && (job.kind === 'apply' || job.kind === 'undo') && route !== 'history') cta = { label: 'History', to: 'history' }

  const detail = running
    ? [job.total ? `${job.done.toLocaleString()} of ${job.total.toLocaleString()}` : null, eta].filter(Boolean).join(' · ') || job.message
    : job.status === 'error'
      ? job.message
      : job.kind === 'match' && needs
        ? `${plural(needs, 'album needs', 'albums need')} you`
        : job.kind === 'match' && ready
          ? `${plural(ready, 'album')} ready to organize`
          : job.message

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4 md:left-[16.5rem]"
    >
      <div className="pointer-events-auto w-full max-w-lg animate-in fade-in slide-in-from-bottom-4 overflow-hidden rounded-2xl border bg-popover/95 shadow-2xl shadow-black/40 backdrop-blur duration-300">
        <div className="flex items-center gap-3 px-4 py-3">
          <div
            className={cn(
              'flex size-9 shrink-0 items-center justify-center rounded-full',
              running ? 'bg-muted' : job.status === 'done' ? 'bg-success text-background' : 'bg-destructive text-background',
            )}
          >
            {running ? (
              <Loader2 className="size-4 animate-spin" />
            ) : job.status === 'done' ? (
              <Check className="size-4" strokeWidth={2.5} />
            ) : (
              <X className="size-4" strokeWidth={2.5} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="type-heading truncate">
              {running ? JOB_LABEL[job.kind] : job.status === 'done' ? DONE_LABEL[job.kind] : `${JOB_LABEL[job.kind]} failed`}
            </div>
            <div className="type-caption mt-0.5 truncate">{detail}</div>
            {running && job.total > 0 && job.message && <div className="type-caption truncate opacity-70">{job.message}</div>}
          </div>
          {cta && (
            <Button size="sm" onClick={() => go(cta.to)}>
              {cta.label} <ArrowRight />
            </Button>
          )}
          {!running && (
            <Button variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={() => setDismissed(job)}>
              <X />
            </Button>
          )}
        </div>
        {running && (
          <div className="h-1 bg-muted">
            <div
              className={cn('h-full bg-foreground transition-[width] duration-300', pct === null && 'w-1/3 animate-pulse')}
              style={pct !== null ? { width: `${pct}%` } : undefined}
            />
          </div>
        )}
      </div>
    </div>
  )
}
