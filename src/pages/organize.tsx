import { ArrowRight, ChevronRight, FileAudio, FolderX, Image, Loader2, RefreshCw, Tags, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { PlanAlbum, PlanState } from '../../shared/types'
import { AlbumCover } from '@/components/album-cover'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { api, useApi } from '@/lib/api'
import { useApp } from '@/lib/app'
import { isRunning, JOB_LABEL, useJob } from '@/lib/job'
import { openRun } from '@/lib/run'
import { needsReview, plural } from '@/lib/stats'
import { cn } from '@/lib/utils'

/**
 * Everything the next run will do, kept up to date on its own: the preview rebuilds whenever a
 * decision or rule changes, so what you see is always what will happen.
 */
export function OrganizePage() {
  const { state, go } = useApp()
  const { data } = useApi<PlanState>(
    '/plan',
    (e) => e.type === 'album' || e.type === 'albums' || e.type === 'state' || (e.type === 'job' && e.job?.status !== 'running'),
  )
  const job = useJob()
  const building = isRunning(job, 'plan')
  const otherJob = isRunning(job) && job?.kind !== 'plan' ? job : null
  const [excluded, setExcluded] = useState<Set<string>>(new Set())

  // Build (or rebuild) whenever there's no preview or it's out of date. Once per change, so a failed build doesn't loop.
  const tried = useRef<number | null>(null)
  const build = () => api('/plan', { body: {} }).catch((e) => e.status !== 409 && toast.error(e.message))
  useEffect(() => {
    if (!data || isRunning(job)) return
    if (data.plan && !data.stale) return
    if (tried.current === data.version) return
    tried.current = data.version
    void api('/plan', { body: {} }).catch((e) => e.status !== 409 && toast.error(e.message))
  }, [data, job])

  const plan = data?.plan ?? null
  const included = useMemo(() => (plan?.albums ?? []).filter((a) => !excluded.has(a.albumId)), [plan, excluded])
  const counts = useMemo(() => {
    if (!plan) return null
    const skip = (id: string) => excluded.has(id)
    return {
      moves: included.reduce((n, a) => n + a.moves.length, 0),
      tagWrites: plan.ops.filter((o) => o.kind === 'tags' && !skip(o.albumId)).length,
      art: plan.ops.filter((o) => o.kind === 'art' && !skip(o.albumId)).length,
      duplicates: included.reduce((n, a) => n + a.duplicates.length, 0),
      leftovers: included.reduce((n, a) => n + a.leftovers.length, 0),
      rmdirs: plan.counts.rmdirs,
    }
  }, [plan, included, excluded])

  const needs = needsReview(state?.stats.byStatus ?? {})
  const updating = building || !!data?.stale
  const nothing = plan && !plan.albums.length && !plan.counts.rmdirs
  const toggle = (id: string) =>
    setExcluded((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const allOn = !!plan && included.length === plan.albums.length

  const organize = () =>
    plan &&
    counts &&
    openRun({ kind: 'apply', exclude: plan.albums.filter((a) => excluded.has(a.albumId)).map((a) => a.albumId), albums: included.length, counts })

  return (
    <>
      <PageHeader
        title="Organize"
        description="Exactly what will happen to your files. Nothing moves until you press Organize, and every run can be undone."
        actions={
          <Button variant="ghost" size="icon" aria-label="Rebuild preview" disabled={isRunning(job)} onClick={() => void build()}>
            <RefreshCw className={cn(building && 'animate-spin')} />
          </Button>
        }
      />

      {!plan ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed py-20 text-center">
          <Loader2 className="mb-4 size-6 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{otherJob ? `Waiting for “${JOB_LABEL[otherJob.kind].toLowerCase()}” to finish…` : 'Working out where everything goes…'}</p>
        </div>
      ) : nothing ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed py-16 text-center">
          <h2 className="type-title">Nothing to organize</h2>
          <p className="type-body mt-2 max-w-sm text-muted-foreground">
            {needs ? `${plural(needs, 'album needs', 'albums need')} a decision first.` : 'Everything here is already where it belongs.'}
          </p>
          <Button className="mt-6" variant="outline" onClick={() => go(needs ? 'review' : 'library')}>
            {needs ? 'Go to Review' : 'Back to Library'} <ArrowRight />
          </Button>
        </div>
      ) : (
        <>
          <div className={cn('mb-6 rounded-xl border bg-card/40 transition-opacity lg:sticky lg:top-4 lg:z-10 lg:bg-card/90 lg:backdrop-blur', updating && 'opacity-70')}>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-4">
              <Count icon={FileAudio} label="files moved" n={counts!.moves} />
              <Count icon={Tags} label="tags updated" n={counts!.tagWrites} />
              <Count icon={Image} label="covers" n={counts!.art} />
              {counts!.duplicates > 0 && <Count icon={Trash2} label="duplicates set aside" n={counts!.duplicates} />}
              {counts!.leftovers > 0 && <Count icon={FileAudio} label="extra files" n={counts!.leftovers} />}
              {counts!.rmdirs > 0 && <Count icon={FolderX} label="empty folders removed" n={counts!.rmdirs} />}
              <div className="flex-1" />
              {updating && (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" /> Updating
                </span>
              )}
              <Button size="lg" className="h-10 px-4" disabled={updating || isRunning(job) || (!included.length && !plan.counts.rmdirs)} onClick={organize}>
                {included.length ? `Organize ${plural(included.length, 'album')}` : 'Clean up folders'} <ArrowRight />
              </Button>
            </div>
          </div>

          {plan.albums.length > 0 && (
            <div className="overflow-hidden rounded-xl border">
              <label className="type-label flex items-center gap-3 border-b bg-muted/20 px-4 py-3 text-muted-foreground">
                <input
                  type="checkbox"
                  className="size-4 accent-foreground"
                  checked={allOn}
                  ref={(el) => {
                    if (el) el.indeterminate = !allOn && included.length > 0
                  }}
                  onChange={() => setExcluded(allOn ? new Set(plan.albums.map((a) => a.albumId)) : new Set())}
                />
                {included.length === plan.albums.length ? `All ${plural(plan.albums.length, 'album')}` : `${included.length} of ${plural(plan.albums.length, 'album')}`}
              </label>
              {plan.albums.map((a) => (
                <AlbumPlan key={a.albumId} a={a} on={!excluded.has(a.albumId)} onToggle={() => toggle(a.albumId)} />
              ))}
            </div>
          )}
        </>
      )}
    </>
  )
}

function Count({ icon: Icon, label, n }: { icon: typeof FileAudio; label: string; n: number }) {
  return (
    <div className="flex items-baseline gap-1.5 text-sm">
      <Icon className="size-3.5 self-center text-muted-foreground" />
      <span className="text-base font-bold tabular-nums [font-stretch:125%]">{n.toLocaleString()}</span>
      <span className="text-muted-foreground">{label}</span>
    </div>
  )
}

const tail = (p: string, n = 2) => p.split('/').slice(-n).join('/')

function AlbumPlan({ a, on, onToggle }: { a: PlanAlbum; on: boolean; onToggle: () => void }) {
  const [open, setOpen] = useState(false)
  const rows = [...a.moves.map((m) => ({ ...m, kind: '' })), ...a.leftovers.map((m) => ({ ...m, kind: 'extra' })), ...a.duplicates.map((m) => ({ ...m, kind: 'duplicate' }))]
  const from = rows[0] ? tail(rows[0].from.split('/').slice(0, -1).join('/')) : null
  return (
    <div className={cn('border-b last:border-b-0', !on && 'opacity-50')}>
      <div className="flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-muted/30">
        <input type="checkbox" aria-label={`Include ${a.title}`} className="size-4 accent-foreground" checked={on} onChange={onToggle} />
        <button onClick={() => setOpen(!open)} aria-expanded={open} className="focus-ring flex min-w-0 flex-1 items-center gap-3 rounded text-left">
          <AlbumCover releaseId={a.releaseId} className="size-9 rounded-md" />
          <div className="min-w-0 flex-1">
            <div className="type-path truncate text-[0.8125rem] text-foreground">{a.destFolder}/</div>
            <div className="type-caption mt-0.5 truncate">
              {from && from !== a.destFolder && <>from {from} · </>}
              {plural(a.moves.length, 'file')}
              {a.tagChanges ? ` · ${a.tagChanges} tag updates` : ''}
              {a.leftovers.length ? ` · ${a.leftovers.length} extras` : ''}
              {a.duplicates.length ? ` · ${a.duplicates.length} duplicates` : ''}
            </div>
          </div>
          <ChevronRight className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-90')} />
        </button>
      </div>
      {open && (
        <ul className="space-y-1 bg-muted/20 px-12 py-3 type-path">
          {rows.map((r) => (
            <li key={r.from} className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
              <span className="truncate text-muted-foreground" title={r.from}>
                {tail(r.from)}
              </span>
              <ArrowRight className="size-3 text-muted-foreground/50" />
              <span className={cn('truncate', r.kind === 'duplicate' && 'text-duplicate', r.kind === 'extra' && 'text-muted-foreground')} title={r.to}>
                {tail(r.to)}
              </span>
            </li>
          ))}
          {!rows.length && <li className="text-muted-foreground">Tags and art only — files are already in place.</li>}
        </ul>
      )}
    </div>
  )
}
