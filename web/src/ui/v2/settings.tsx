import type { ReactNode } from 'react'

// The contract between the Configurações modal (app/SettingsModal.tsx) and the sections its features draw (P5 IA spec
// §4). It lives in ui so a feature can use it without importing the app layer.

/** What a section's body gets from the frame. */
export type SettingsSectionProps = {
  /** The item open inside the section (`#configuracoes/segredos/<id>`), or null for the section's list. */
  item: string | null
  /** The hash's query: a section keeps its filters there, so a filtered view is a link. */
  query: URLSearchParams
  /** The project the header's picker points at; only sections marked `perProject` read it. */
  project: string
}

/** The hash of a section, or of an item inside it. */
export function settingsHref(section: string, item?: string, query?: URLSearchParams): string {
  const tail = item ? `/${encodeURIComponent(item)}` : ''
  return `#configuracoes/${section}${tail}${query && query.size > 0 ? `?${query}` : ''}`
}

/** The counter or state at the right of a section in the list ("3", "1 com erro"). `bad` is red, `warn` amber. */
export function SettingsBadge({ tone, children }: { tone?: 'bad' | 'warn'; children: ReactNode }) {
  return <span className={`cfgm-badge${tone ? ` ${tone}` : ''}`}>{children}</span>
}
