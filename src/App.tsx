import { FolderOpen, FolderTree, History, LayoutGrid, ListChecks, Loader2, Settings2, SlidersHorizontal } from 'lucide-react'
import { type ComponentType, useState } from 'react'
import { ActivityDock } from '@/components/activity-dock'
import { RunDialog } from '@/components/run-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { setToken } from '@/lib/api'
import { AppProvider, type Route, useApp } from '@/lib/app'
import { needsReview, readyToOrganize } from '@/lib/stats'
import { cn } from '@/lib/utils'
import { HistoryPage } from '@/pages/history'
import { LibraryPage } from '@/pages/library'
import { OrganizePage } from '@/pages/organize'
import { AlbumPage, ReviewPage } from '@/pages/review'
import { RulesPage } from '@/pages/rules'
import { SettingsPage } from '@/pages/settings'

type NavItem = { route: Route; label: string; icon: ComponentType<{ className?: string }> }

// The overview, then the two queues of the flow (Review → Organize), then the record of what happened.
const WORK: NavItem[] = [
  { route: 'library', label: 'Library', icon: LayoutGrid },
  { route: 'review', label: 'Review', icon: ListChecks },
  { route: 'organize', label: 'Organize', icon: FolderTree },
  { route: 'history', label: 'History', icon: History },
]
const SETUP: NavItem[] = [
  { route: 'rules', label: 'Rules', icon: SlidersHorizontal },
  { route: 'settings', label: 'Settings', icon: Settings2 },
]

type Count = { n: number; label: string; tone: string }

function Sidebar() {
  const { state } = useApp()
  const byStatus = state?.stats.byStatus ?? {}
  const needs = needsReview(byStatus)
  const counts: Partial<Record<Route, Count>> = {
    review: { n: needs, label: 'to review', tone: 'bg-warning/15 text-warning' },
    organize: { n: readyToOrganize(byStatus), label: 'ready to organize', tone: needs ? 'bg-muted text-muted-foreground' : 'bg-success/15 text-success' },
  }
  return (
    // pt-10 matches the page's top padding, so the wordmark and the page title start on the same line.
    <aside className="sticky top-0 flex h-svh w-60 shrink-0 flex-col border-r bg-sidebar/40 px-3 pt-10 pb-5">
      {/* Wordmark: blackletter, the one break from the grotesque, sharing the page title's baseline. */}
      <div className="title-cap-box mb-12 px-2.5">
        <span className="type-logo">slimtunes</span>
      </div>
      <nav className="flex flex-col gap-0.5" aria-label="Main">
        <div className="type-label px-2.5 pb-2 text-muted-foreground/70">Workflow</div>
        {WORK.map((item) => (
          <NavButton key={item.route} item={item} count={counts[item.route]} />
        ))}
        <div className="type-label px-2.5 pt-6 pb-2 text-muted-foreground/70">Setup</div>
        {SETUP.map((item) => (
          <NavButton key={item.route} item={item} />
        ))}
      </nav>
      <div className="mt-auto space-y-2 px-2.5 text-muted-foreground">
        {state?.libraryRoot ? (
          <>
            <div className="type-label flex items-center gap-1.5 text-muted-foreground/70">
              <FolderOpen className="size-3" /> Library
            </div>
            <div className="type-path truncate" title={state.libraryRoot}>
              {state.libraryRoot.replace(/^\/Users\/[^/]+/, '~')}
            </div>
          </>
        ) : (
          <span className="type-caption">No library selected</span>
        )}
      </div>
    </aside>
  )
}

function NavButton({ item: { route: r, label, icon: Icon }, count }: { item: NavItem; count?: Count }) {
  const { route, go } = useApp()
  const active = route === r || (route === 'album' && r === 'library')
  return (
    <button
      onClick={() => go(r)}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'focus-ring group flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground',
        active && 'bg-muted text-foreground',
      )}
    >
      <Icon className="size-4" />
      <span className="flex-1 text-left">{label}</span>
      {count && count.n > 0 && (
        <span className={cn('rounded-full px-1.5 text-xs font-semibold tabular-nums', count.tone)}>
          {count.n.toLocaleString()}
          <span className="sr-only"> {count.label}</span>
        </span>
      )}
    </button>
  )
}

const PAGES: Record<Route, ComponentType> = {
  library: LibraryPage,
  review: ReviewPage,
  organize: OrganizePage,
  history: HistoryPage,
  rules: RulesPage,
  settings: SettingsPage,
  album: AlbumPage,
}

function Main() {
  const { route, param, state, authError, offline } = useApp()
  if (authError) return <Unlock />
  if (offline)
    return (
      <div className="flex h-svh items-center justify-center p-8 text-center">
        <div className="max-w-sm space-y-2">
          <Loader2 className="mx-auto mb-3 size-5 animate-spin text-muted-foreground" />
          <h1 className="type-title">Can’t reach SlimTunes</h1>
          <p className="text-sm text-muted-foreground">
            It may have stopped. Start it again in Terminal with <code className="rounded bg-muted px-1">npm start</code> — this page reconnects on its own.
          </p>
        </div>
      </div>
    )
  if (!state) return null
  const Page = PAGES[route]
  return (
    <div className="flex min-h-svh">
      <Sidebar />
      <main className="min-w-0 flex-1">
        {/* Bottom padding keeps the last rows clear of the activity dock. */}
        <div className="mx-auto max-w-6xl px-8 pt-10 pb-32">
          <Page key={`${route}/${route === 'album' ? param : ''}`} />
        </div>
      </main>
      <ActivityDock />
      <RunDialog />
    </div>
  )
}

function Unlock() {
  const [value, setValue] = useState('')
  return (
    <div className="flex h-svh items-center justify-center p-8">
      <form
        className="w-full max-w-sm space-y-4 text-center"
        onSubmit={(e) => {
          e.preventDefault()
          setToken(value)
          location.reload()
        }}
      >
        <div className="space-y-1.5">
          <h1 className="type-title">Unlock SlimTunes</h1>
          <p className="text-sm text-muted-foreground">
            Paste the link SlimTunes printed when it started. It contains a private key so other websites can’t touch your files.
          </p>
        </div>
        <Input autoFocus aria-label="SlimTunes link" placeholder="http://127.0.0.1:4747/?t=…" value={value} onChange={(e) => setValue(e.target.value)} className="font-mono text-xs" />
        <Button type="submit" className="w-full" disabled={!value.trim()}>
          Unlock
        </Button>
      </form>
    </div>
  )
}

export default function App() {
  return (
    <AppProvider>
      <TooltipProvider>
        <Main />
        <Toaster position="bottom-right" />
      </TooltipProvider>
    </AppProvider>
  )
}
