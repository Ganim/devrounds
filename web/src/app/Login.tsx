import { useState } from 'react'
import type { ApiError } from '../data/http.ts'
import { getProject, setProject } from '../data/prefs.ts'
import { signIn } from '../data/resources.ts'
import './login.css'

// Email and password from `devrounds-admin login create`. Better Auth sets the session cookie on success. Drawn as a
// cx-env V2 dialog card (`.dlg`, `.dlg-head`, `.dlg-input`, `.btn.primary` in ui/v2/v2.css) over the V2 background:
// the panel has no sign-in of its own, so this is its dialog look (P5 V2 shell spec, screen map "Login").
export function Login({ onDone }: { onDone: () => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [project, setKey] = useState(getProject())
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <div className="v2-login">
      <dialog className="dlg" open aria-labelledby="login-h">
        <form
          className="dlg-form"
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
          <div className="dlg-head">
            <div>
              <h3 id="login-h">DevRounds</h3>
              <div className="sub2">Entre com o e-mail e a senha do seu acesso.</div>
            </div>
          </div>
          <label className="dlg-label" htmlFor="login-email">
            E-mail
          </label>
          <input
            id="login-email"
            className="dlg-input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label className="dlg-label" htmlFor="login-password">
            Senha
          </label>
          <input
            id="login-password"
            className="dlg-input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <label className="dlg-label" htmlFor="login-project">
            Projeto
          </label>
          <input id="login-project" className="dlg-input" value={project} onChange={(e) => setKey(e.target.value)} />
          {error ? (
            <div className="v2-login-error" role="alert">
              {error.message}
            </div>
          ) : null}
          <div className="dlg-actions">
            <button type="submit" className="btn primary" disabled={busy || email.trim() === '' || password === ''}>
              Entrar
            </button>
          </div>
        </form>
      </dialog>
    </div>
  )
}
