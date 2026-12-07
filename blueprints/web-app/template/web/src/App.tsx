import { useEffect, useState } from 'react'
import type { HealthResponse } from '../../src/api-types.ts'

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null)
  useEffect(() => {
    fetch('/health')
      .then((answer) => answer.json() as Promise<HealthResponse>)
      .then(setHealth, () => setHealth(null))
  }, [])
  return (
    <main>
      <h1>{{project_name}}</h1>
      <p>{health ? `API ${health.status}, database ${health.database ? 'up' : 'down'}` : 'API not reachable'}</p>
    </main>
  )
}
