import { RotateCcw } from 'lucide-react'
import type { Run } from '../../shared/types'
import { PageHeader } from '@/components/page-header'
import { ProblemList } from '@/components/run-dialog'
import { Button } from '@/components/ui/button'
import { useApi } from '@/lib/api'
import { isRunning, useJob } from '@/lib/job'
import { openRun } from '@/lib/run'
import { plural } from '@/lib/stats'
import { cn } from '@/lib/utils'

const STATUS: Record<Run['status'], { label: string; tone: string }> = {
  applying: { label: 'Running', tone: 'text-info' },
  applied: { label: 'Organized', tone: 'text-success' },
  failed: { label: 'Stopped with errors', tone: 'text-destructive' },
  undoing: { label: 'Undoing', tone: 'text-info' },
  undone: { label: 'Undone', tone: 'text-muted-foreground' },
}

export function HistoryPage() {
  const { data: runs } = useApi<Run[]>('/runs', (e) => e.type === 'job' && e.job?.status !== 'running')
  const busy = isRunning(useJob())
  // Only the most recent un-undone run can be undone (later runs may have touched the same files).
  const undoable = runs?.find((r) => r.status === 'applied' || r.status === 'failed')?.id

  return (
    <>
      <PageHeader title="History" />
      {!runs?.length ? (
        <div className="rounded-xl border border-dashed py-16 text-center text-sm text-muted-foreground">No changes yet.</div>
      ) : (
        <div className="overflow-hidden rounded-xl border">
          {runs.map((r) => (
            <div key={r.id} className="flex items-center gap-4 border-b px-5 py-3 text-sm last:border-b-0">
              <div className="w-44 shrink-0 tabular-nums text-muted-foreground">{new Date(r.createdAt).toLocaleString()}</div>
              <div className="min-w-0 flex-1">
                {plural(r.albums, 'album')} · {plural(r.ops, 'change')}
                {r.source === 'inbox' && <span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">from inbox</span>}
                {r.problems.length > 0 && (
                  <details className="mt-1">
                    <summary className="type-caption cursor-pointer text-muted-foreground">{plural(r.problems.length, 'file')} skipped</summary>
                    <div className="mt-2">
                      <ProblemList problems={r.problems} />
                    </div>
                  </details>
                )}
              </div>
              <div className={cn('w-36 text-right', STATUS[r.status].tone)}>
                {r.status === 'applied' && r.problems.length ? `Organized with ${plural(r.problems.length, 'problem')}` : STATUS[r.status].label}
              </div>
              <div className="w-24 text-right">
                {r.id === undoable && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => openRun({ kind: 'undo', runId: r.id, albums: r.albums })}>
                    <RotateCcw /> Undo
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
