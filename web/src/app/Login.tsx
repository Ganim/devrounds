import { useState } from 'react'
import type { ApiError } from '../data/http.ts'
import { getProject, setProject } from '../data/prefs.ts'
import { signIn } from '../data/resources.ts'
import { Button, Card, ErrorBox, Field, Input, Stack } from '../ui/index.ts'
import './login.css'

// Email and password from `devrounds-admin login create`. Better Auth sets the session cookie on success.
export function Login({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [project, setKey] = useState(getProject())
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="app-login"
      onSubmit={(e) => {
        e.preventDefault()
        setBusy(true)
        signIn(email.trim(), password).then(
          () => {
            setProject(project)
            onDone()
          },
          (err: ApiError) => {
            setError(err)
            setBusy(false)
          },
        )
      }}
    >
      <Card>
        <Stack>
          <h1 className="app-login__title">DevRounds</h1>
          <Field label="Email">
            {({ id }) => (
              <Input
                id={id}
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            )}
          </Field>
          <Field label="Password">
            {({ id }) => (
              <Input
                id={id}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            )}
          </Field>
          <Field label="Project key">
            {({ id }) => <Input id={id} value={project} onChange={(e) => setKey(e.target.value)} />}
          </Field>
          <ErrorBox error={error} />
          <div>
            <Button type="submit" variant="primary" disabled={busy || email.trim() === '' || password === ''}>
              Sign in
            </Button>
          </div>
        </Stack>
      </Card>
    </form>
  )
}
