import { AlertTriangle, Check, FileAudio, Image, Loader2, RotateCcw, Tags } from 'lucide-react'
import { type ComponentType, useEffect, useRef, useState } from 'react'
import type { Job, Run } from '../../shared/types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { api, useServerEvents } from '@/lib/api'
import { useApp } from '@/lib/app'
import { etaFor, useJob } from '@/lib/job'
import { closeRun, openRun, type RunRequest, updateRun, useRun } from '@/lib/run'
import { plural } from '@/lib/stats'
import { cn } from '@/lib/utils'

/**
 * Organizing and undoing move real files, so they get the user's full attention:
 * confirm → live progress → result, with Undo one click away.
 */
export function RunDialog() {
  const run = useRun()
  const job = useJob()
  const latestJob = useRef(job)
  useEffect(() => {
    latestJob.current = job
  }, [job])
  const { go } = useApp()

  // Files that couldn't be tagged or moved in the run that just finished (the rest went ahead).
  const [problems, setProblems] = useState<Run['problems']>([])
  // The job as it was when our request was accepted. Any later finished job of the same kind is ours.
  const armed = useRef<{ job: Job | null } | null>(null)

  const complete = (j: Job) => {
    if (run?.phase !== 'running' || j.kind !== run.request.kind || j.status === 'running') return
    armed.current = null
    if (j.status === 'done' && run.request.kind === 'apply')
      void api<Run[]>('/runs')
        .then((runs) => setProblems(runs[0]?.problems ?? []))
        .catch(() => {})
    updateRun(j.status === 'done' ? { phase: 'done' } : { phase: 'error', error: j.message })
  }

  useServerEvents((e) => {
    if (e.type === 'job' && e.job) complete(e.job)
  })
  // The SSE event can be missed (a dropped connection, a server restart). /state carries the job too and is
  // refetched on reconnect, so finish from that as well rather than spin on "running" forever.
  useEffect(() => {
    if (armed.current && job && job !== armed.current.job) complete(job)
  })

  if (!run) return null
  const { request: r, phase } = run

  const start = async (req: RunRequest = r) => {
    if (req !== r) openRun(req)
    updateRun({ phase: 'running', error: undefined })
    setProblems([])
    armed.current = null
    try {
      if (req.kind === 'apply') await api('/apply', { body: { exclude: req.exclude } })
      else await api(`/runs/${req.runId}/undo`, { body: {} })
      // The server has started our job by now, so a finished job that shows up from here on is this one.
      armed.current = { job: latestJob.current }
    } catch (e) {
      updateRun({ phase: 'error', error: (e as Error).message })
    }
  }

  const undoLatest = async () => {
    try {
      const latest = (await api<Run[]>('/runs')).find((x) => x.status === 'applied' || x.status === 'failed')
      if (latest) await start({ kind: 'undo', runId: latest.id, albums: latest.albums })
    } catch (e) {
      updateRun({ phase: 'error', error: (e as Error).message })
    }
  }

  const finish = () => {
    closeRun()
    if (r.kind === 'apply') go('library')
  }

  // Closing mid-run just hides the dialog; progress carries on in the activity dock.
  const onOpenChange = (open: boolean) => {
    if (open) return
    if (phase === 'done') finish()
    else closeRun()
  }

  const live = job?.kind === r.kind && job.status === 'running' ? job : null
  const pct = live?.total ? Math.round((live.done / live.total) * 100) : null
  const eta = etaFor(live)

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={phase !== 'running'} className="sm:max-w-md">
        {phase === 'confirm' && (
          <>
            <DialogHeader>
              <DialogTitle>{r.kind === 'apply' ? `Organize ${plural(r.albums, 'album')}?` : 'Undo this run?'}</DialogTitle>
              <DialogDescription>
                {r.kind === 'apply'
                  ? 'Every move and tag change is recorded, so you can put it all back with one click.'
                  : `Moves ${plural(r.albums, 'album')} back to where they were and restores their original tags and art.`}
              </DialogDescription>
            </DialogHeader>
            {r.kind === 'apply' && (
              <div className="grid grid-cols-3 gap-2">
                <Stat icon={FileAudio} label="files moved" n={r.counts.moves} />
                <Stat icon={Tags} label="tags updated" n={r.counts.tagWrites} />
                <Stat icon={Image} label="covers added" n={r.counts.art} />
              </div>
            )}
            <DialogFooter>
              <Button variant="ghost" onClick={closeRun}>
                Cancel
              </Button>
              <Button autoFocus onClick={() => void start()}>
                {r.kind === 'apply' ? 'Organize' : 'Undo run'}
              </Button>
            </DialogFooter>
          </>
        )}

        {phase === 'running' && (
          <>
            <DialogHeader>
              <div className="mb-2 flex size-10 items-center justify-center rounded-full bg-muted">
                <Loader2 className="size-5 animate-spin" />
              </div>
              <DialogTitle>{r.kind === 'apply' ? 'Organizing your library' : 'Putting everything back'}</DialogTitle>
              <DialogDescription className="truncate">{live?.message || 'Getting started…'}</DialogDescription>
            </DialogHeader>
            <div className="space-y-2" aria-live="polite">
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className={cn('h-full rounded-full bg-foreground transition-[width] duration-300', pct === null && 'w-1/4 animate-pulse')}
                  style={pct !== null ? { width: `${pct}%` } : undefined}
                />
              </div>
              <div className="type-caption flex justify-between">
                <span>{live?.total ? `${live.done.toLocaleString()} of ${plural(live.total, 'change')}` : ' '}</span>
                <span>{eta ?? (pct !== null ? `${pct}%` : '')}</span>
              </div>
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={closeRun}>
                Hide — keep going in the background
              </Button>
            </DialogFooter>
          </>
        )}

        {phase === 'done' && (
          <>
            <DialogHeader>
              <div className="mb-2 flex size-10 items-center justify-center rounded-full bg-success text-background">
                <Check className="size-5" strokeWidth={2.5} />
              </div>
              <DialogTitle>
                {r.kind === 'apply'
                  ? problems.length
                    ? `Organized with ${plural(problems.length, 'problem')}`
                    : 'Your library is organized'
                  : 'Everything is back where it was'}
              </DialogTitle>
              <DialogDescription>
                {r.kind === 'apply'
                  ? `${plural(r.albums, 'album')} filed, ${plural(r.counts.moves, 'file')} moved, ${plural(r.counts.art, 'cover')} added.`
                  : `${plural(r.albums, 'album')} restored with their original names, tags and art.`}
              </DialogDescription>
            </DialogHeader>
            {r.kind === 'apply' && problems.length > 0 && <ProblemList problems={problems} />}
            <DialogFooter>
              {r.kind === 'apply' && (
                <Button variant="outline" onClick={() => void undoLatest()}>
                  <RotateCcw /> Undo
                </Button>
              )}
              <Button autoFocus onClick={finish}>
                Done
              </Button>
            </DialogFooter>
          </>
        )}

        {phase === 'error' && (
          <>
            <DialogHeader>
              <div className="mb-2 flex size-10 items-center justify-center rounded-full bg-destructive text-background">
                <AlertTriangle className="size-5" strokeWidth={2.25} />
              </div>
              <DialogTitle>{r.kind === 'apply' ? 'Organizing stopped' : 'Undo stopped'}</DialogTitle>
              <DialogDescription>{run.error}</DialogDescription>
            </DialogHeader>
            {r.kind === 'apply' && <p className="type-body text-muted-foreground">Anything that already moved is recorded, so you can still undo it.</p>}
            <DialogFooter>
              {r.kind === 'apply' && (
                <Button variant="outline" onClick={() => void undoLatest()}>
                  <RotateCcw /> Undo what changed
                </Button>
              )}
              <Button onClick={closeRun}>Close</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Stat({ icon: Icon, label, n }: { icon: ComponentType<{ className?: string }>; label: string; n: number }) {
  return (
    <div className="rounded-lg border bg-muted/30 px-3 py-2.5">
      <Icon className="mb-3 size-4 text-muted-foreground" />
      <div className="text-2xl leading-none font-bold tracking-[-0.02em] tabular-nums [font-stretch:125%]">{n.toLocaleString()}</div>
      <div className="type-label mt-2 text-muted-foreground">{label}</div>
    </div>
  )
}

/** Files a run skipped, with the reason in plain English. Shared with History. */
export function ProblemList({ problems }: { problems: Run['problems'] }) {
  return (
    <ul className="max-h-48 space-y-2 overflow-y-auto rounded-lg border bg-muted/30 px-3 py-2.5">
      {problems.map((p, i) => (
        <li key={i}>
          <div className="type-path truncate" title={p.path}>
            {p.path.split('/').pop()}
          </div>
          <div className="type-caption text-muted-foreground">{p.message.replace(/^.*?: /, '')}</div>
        </li>
      ))}
    </ul>
  )
}
