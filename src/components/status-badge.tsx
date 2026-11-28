import type { AlbumStatus } from '../../shared/types'
import { cn } from '@/lib/utils'

const LABEL: Record<AlbumStatus, string> = {
  pending: 'Not matched',
  matched: 'Matched',
  review: 'Needs review',
  unmatched: 'No match',
  accepted: 'Confirmed',
  singles: 'Singles',
  leave: 'Left as is',
  skipped: 'Skipped',
  duplicate: 'Duplicate',
  applied: 'Organized',
}

// Only the statuses that need you get a filled pill. Everything settled is a quiet dot + label, so a long
// list of finished albums doesn't read as a wall of colour.
const NEEDS_YOU: Partial<Record<AlbumStatus, string>> = {
  review: 'bg-warning text-background',
  unmatched: 'bg-destructive text-background',
}

const DOT: Record<AlbumStatus, string> = {
  pending: 'bg-muted-foreground/50',
  matched: 'bg-success',
  accepted: 'bg-success',
  applied: 'bg-muted-foreground/50',
  review: 'bg-warning',
  unmatched: 'bg-destructive',
  singles: 'bg-special',
  duplicate: 'bg-duplicate',
  leave: 'bg-muted-foreground/50',
  skipped: 'bg-muted-foreground/50',
}

export function StatusBadge({ status, className }: { status: AlbumStatus; className?: string }) {
  const fill = NEEDS_YOU[status]
  if (fill) return <span className={cn('type-label inline-flex h-5 items-center rounded-full px-2', fill, className)}>{LABEL[status]}</span>
  return (
    <span className={cn('type-label inline-flex h-5 items-center gap-1.5 text-muted-foreground', className)}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', DOT[status])} />
      {LABEL[status]}
    </span>
  )
}

export function ConfidenceMeter({ value, compact }: { value: number | null; compact?: boolean }) {
  if (value === null) return <span className="text-muted-foreground">—</span>
  const pct = Math.round(value * 100)
  const tone = pct >= 90 ? 'bg-success' : pct >= 70 ? 'bg-warning' : 'bg-destructive'
  return (
    <span className="inline-flex items-center gap-2 tabular-nums">
      <span aria-hidden className={cn('h-1 overflow-hidden rounded-full bg-muted', compact ? 'w-6' : 'w-12')}>
        <span className={cn('block h-full rounded-full', tone)} style={{ width: `${pct}%` }} />
      </span>
      <span className="type-caption tabular-nums">
        {pct}%<span className="sr-only"> confident</span>
      </span>
    </span>
  )
}
