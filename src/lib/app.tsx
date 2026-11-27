import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { PublicState } from '../../shared/types'
import { useApi } from './api'

// The flow is Scan → Match → Review → Organize. Library is the overview; Album is one album's detail.
export type Route = 'library' | 'review' | 'organize' | 'history' | 'rules' | 'settings' | 'album'
const ROUTES: Route[] = ['library', 'review', 'organize', 'history', 'rules', 'settings', 'album']
const RENAMED: Record<string, Route> = { apply: 'organize', inbox: 'library' } // old bookmarks

interface Ctx {
  state: PublicState | null
  authError: boolean
  offline: boolean
  reload: () => Promise<void>
  route: Route
  param: string | null
  go: (r: Route, param?: string) => void
}

const AppCtx = createContext<Ctx | null>(null)

function readRoute(): { route: Route; param: string | null } {
  const [raw, param] = location.hash.replace(/^#\/?/, '').split('/')
  const r = (RENAMED[raw] ?? raw) as Route
  return { route: ROUTES.includes(r) ? r : 'library', param: param ? decodeURIComponent(param) : null }
}

export function AppProvider({ children }: { children: ReactNode }) {
  const { data, error, reload } = useApi<PublicState>('/state', (e) => e.type === 'state' || e.type === 'albums' || e.type === 'album' || (e.type === 'job' && e.job?.status !== 'running'))
  const [{ route, param }, setRoute] = useState(readRoute)
  const offline = !!error && !error.status
  // Keep retrying while the server is unreachable (stopped, restarting, or busy).
  useEffect(() => {
    if (!offline) return
    const t = setInterval(() => void reload(), 3000)
    return () => clearInterval(t)
  }, [offline, reload])
  useEffect(() => {
    const on = () => setRoute(readRoute())
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const go = (r: Route, p?: string) => {
    location.hash = p ? `/${r}/${encodeURIComponent(p)}` : `/${r}`
    window.scrollTo({ top: 0 })
  }
  return <AppCtx.Provider value={{ state: data, authError: error?.status === 401, offline, reload, route, param, go }}>{children}</AppCtx.Provider>
}

export function useApp() {
  const ctx = useContext(AppCtx)
  if (!ctx) throw new Error('useApp outside AppProvider')
  return ctx
}
