import { V2BrowserDrawer } from './V2BrowserDrawer.tsx'

// The browser drawer as a link (`#/browser?machine=build-01&url=…`): the V2 drawer dialog (V2BrowserDrawer.tsx) open
// over the page, as cx-env opens it from Integrações. Closing it goes back to Integrações, where it is opened from.
export function BrowserPage({ query }: { query: URLSearchParams }) {
  return (
    <V2BrowserDrawer
      open
      machine={query.get('machine')}
      url={query.get('url') ?? ''}
      onClose={() => {
        location.hash = '#configuracoes/integracoes'
      }}
    />
  )
}
