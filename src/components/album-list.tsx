import { LayoutGrid, LayoutList, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { AlbumStatus, AlbumSummary } from '../../shared/types'
import { AlbumCover } from '@/components/album-cover'
import { ConfidenceMeter, StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useApi } from '@/lib/api'
import { useApp } from '@/lib/app'
import { cn } from '@/lib/utils'

const FILTERS: { key: string; label: string; statuses: AlbumStatus[] | null }[] = [
  { key: 'all', label: 'All', statuses: null },
  { key: 'review', label: 'Needs review', statuses: ['review', 'unmatched'] },
  { key: 'ready', label: 'Ready to organize', statuses: ['matched', 'accepted', 'singles', 'duplicate'] },
  { key: 'done', label: 'Organized', statuses: ['applied'] },
  { key: 'pending', label: 'Not matched yet', statuses: ['pending'] },
  { key: 'other', label: 'Skipped', statuses: ['leave', 'skipped'] },
]

const QUEUE: AlbumStatus[] = ['review', 'unmatched']
const VIEW_KEY = 'slimtunes-album-view'

function readView(): 'list' | 'grid' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list'
  } catch {
    return 'list'
  }
}

/** Every album in the library, filterable, as a list or a cover grid. Albums that need a decision open in Review. */
export function AlbumList() {
  const { go } = useApp()
  const { data } = useApi<AlbumSummary[]>('/albums', (e) => e.type === 'albums' || e.type === 'album' || (e.type === 'job' && e.job?.status === 'done'))
  const [filter, setFilter] = useState('all')
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(200)
  const [view, setViewState] = useState(readView)
  const setView = (v: 'list' | 'grid') => {
    setViewState(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* private window */
    }
  }

  const counts = useMemo(() => {
    const out: Record<string, number> = {}
    for (const f of FILTERS) out[f.key] = (data ?? []).filter((a) => !f.statuses || f.statuses.includes(a.status)).length
    return out
  }, [data])

  const rows = useMemo(() => {
    const f = FILTERS.find((x) => x.key === filter)!
    const needle = q.toLowerCase()
    return (data ?? [])
      .filter((a) => !f.statuses || f.statuses.includes(a.status))
      .filter((a) => !needle || `${a.artist} ${a.title} ${a.chosen?.artist ?? ''} ${a.chosen?.title ?? ''} ${a.folder}`.toLowerCase().includes(needle))
      .sort((a, b) => (a.chosen?.artist ?? a.artist).localeCompare(b.chosen?.artist ?? b.artist) || (a.chosen?.title ?? a.title).localeCompare(b.chosen?.title ?? b.title))
  }, [data, filter, q])

  if (!data?.length) return null
  const open = (a: AlbumSummary) => go(QUEUE.includes(a.status) ? 'review' : 'album', a.id)

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1">
          {FILTERS.filter((f) => f.key === 'all' || counts[f.key]).map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              aria-pressed={filter === f.key}
              className={cn('focus-ring rounded-full px-3 py-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground', filter === f.key && 'bg-muted text-foreground')}
            >
              {f.label} <span className="ml-1 text-xs tabular-nums text-muted-foreground">{counts[f.key]}</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative w-56">
            <Search className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Search albums" placeholder="Search albums" value={q} onChange={(e) => setQ(e.target.value)} className="pl-8" />
          </div>
          <div className="flex rounded-lg border p-0.5">
            <Button variant="ghost" size="icon-sm" aria-label="List view" aria-pressed={view === 'list'} className={cn(view === 'list' && 'bg-muted')} onClick={() => setView('list')}>
              <LayoutList />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Cover view" aria-pressed={view === 'grid'} className={cn(view === 'grid' && 'bg-muted')} onClick={() => setView('grid')}>
              <LayoutGrid />
            </Button>
          </div>
        </div>
      </div>

      {view === 'grid' ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-x-4 gap-y-6">
          {rows.slice(0, limit).map((a) => (
            <button key={a.id} onClick={() => open(a)} className="focus-ring group rounded-lg text-left">
              <AlbumCover releaseId={a.chosen?.id} className="w-full rounded-lg transition-transform group-hover:scale-[1.02]" />
              <div className="type-heading mt-2.5 truncate" title={a.chosen?.title ?? a.title}>{a.chosen?.title ?? a.title}</div>
              <div className="type-caption truncate">{a.chosen?.artist ?? a.artist}</div>
              <StatusBadge status={a.status} className="mt-1.5" />
            </button>
          ))}
        </div>
      ) : (
        rows.length > 0 && (
        <div className="overflow-hidden rounded-xl border">
          {rows.slice(0, limit).map((a) => (
            <button
              key={a.id}
              onClick={() => open(a)}
              className="focus-ring grid w-full grid-cols-[40px_1fr_120px_110px] items-center gap-4 border-b px-4 py-2.5 text-left text-sm transition-colors last:border-b-0 hover:bg-muted/40"
            >
              <AlbumCover releaseId={a.chosen?.id} className="size-10 rounded-md" />
              <div className="min-w-0">
                <div className="type-heading truncate" title={a.chosen?.title ?? a.title}>{a.chosen?.title ?? a.title}</div>
                <div className="mt-0.5 truncate text-[0.8125rem] text-muted-foreground">
                  {a.chosen?.artist ?? a.artist}
                  <span className="mx-1.5 opacity-40">·</span>
                  <span className="type-path">{a.folder}</span>
                </div>
              </div>
              <div>
                <StatusBadge status={a.status} />
              </div>
              <div className="flex justify-end">
                <ConfidenceMeter value={a.confidence} />
              </div>
            </button>
          ))}
        </div>
        )
      )}
      {!rows.length && <div className="rounded-xl border p-8 text-center text-sm text-muted-foreground">Nothing here.</div>}
      {rows.length > limit && (
        <div className="mt-3 text-center">
          <Button variant="ghost" onClick={() => setLimit((l) => l + 200)}>
            Show more ({rows.length - limit} left)
          </Button>
        </div>
      )}
    </section>
  )
}
