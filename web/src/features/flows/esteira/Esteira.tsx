import { lazy, Suspense, useEffect } from 'react'
import '@xyflow/react/dist/style.css'
import './esteira.css'
import './esteira-host.css'
import type { EsteiraProps } from './EsteiraApp.tsx'

// The canvas loads on first visit (cx-env page.html `loadEsteira`); a lazy chunk's CSS would never load (web/build.ts),
// so the styles come with this eager wrapper.
const EsteiraApp = lazy(() => import('./EsteiraApp.tsx'))

/**
 * `#fluxo/esteira[/<flow>[/<run>]]` (cx-env page.html `mountEsteira`): the host fills the screen and `esteira-on` on the
 * body folds the aside away on a wide screen (ui/v1/v1.css), since the canvas brings its own inspector.
 */
export function Esteira({ flow, run }: EsteiraProps) {
  useEffect(() => {
    document.body.classList.add('esteira-on')
    return () => document.body.classList.remove('esteira-on')
  }, [])
  return (
    <div className="esteira-host" id="esteira-root" data-key="esteira">
      <Suspense fallback={<div className="empty est-loading">Carregando a Esteira…</div>}>
        <EsteiraApp flow={flow} run={run} />
      </Suspense>
    </div>
  )
}
