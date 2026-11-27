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

const TONE: Record<AlbumStatus, string> = {
  pending: 'bg-muted text-muted-foreground',
  matched: 'bg-success text-background',
  accepted: 'bg-success text-background',
  applied: 'bg-info text-background',
  review: 'bg-warning text-background',
  unmatched: 'bg-destructive text-background',
  singles: 'bg-special text-background',
  duplicate: 'bg-duplicate text-background',
  leave: 'bg-muted text-muted-foreground',
  skipped: 'bg-muted text-muted-foreground',
}

export const statusLabel = (s: AlbumStatus) => LABEL[s]

export function StatusBadge({ status, className }: { status: AlbumStatus; className?: string }) {
  return (
    <span className={cn('inline-flex h-5 items-center rounded-full px-2 text-[0.625rem] leading-none font-bold tracking-[0.08em] uppercase [font-stretch:115%]', TONE[status], className)}>
      {LABEL[status]}
    </span>
  )
}

export function ConfidenceMeter({ value, compact }: { value: number | null; compact?: boolean }) {
  if (value === null) return <span className="text-muted-foreground">—</span>
  const pct = Math.round(value * 100)
  const tone = pct >= 90 ? 'bg-success' : pct >= 70 ? 'bg-warning' : 'bg-destructive'
  return (
    <span className="inline-flex items-center gap-2 tabular-nums" aria-label={`${pct}% confident`}>
      <span className={cn('h-1 overflow-hidden rounded-full bg-muted', compact ? 'w-6' : 'w-12')}>
        <span className={cn('block h-full rounded-full', tone)} style={{ width: `${pct}%` }} />
      </span>
      <span className="type-caption tabular-nums">{pct}%</span>
    </span>
  )
}
