import type { ReactNode } from 'react'

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    // A hard rule under every page title: the grid starts here.
    <header className="mb-10 flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-b pb-6">
      <div className="min-w-0 space-y-3">
        <h1 className="type-display">{title}</h1>
        {description && <div className="type-body max-w-2xl text-muted-foreground">{description}</div>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  )
}

export function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border bg-card/40">
      <div className="border-b px-5 py-4">
        <h2 className="type-label">{title}</h2>
        {description && <p className="type-body mt-2 text-muted-foreground">{description}</p>}
      </div>
      <div className="p-5">{children}</div>
    </section>
  )
}
