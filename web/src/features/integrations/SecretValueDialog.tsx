import { useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { type SecretScope, useSecretValue } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { V2Icon } from '../../ui/v2/svg.tsx'

/** What the form stores: a fixed secret to set or rotate, or a new one the person names (null). */
export type SecretTarget = { name: string; scope: SecretScope; exists: boolean } | null

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const MIN_LENGTH = 12

/**
 * A secret's value typed in place (P5 IA spec §4, decision 6: never a second modal over Configurações). The value is
 * write-only: a password field the browser is told not to save, never filled from the server (no route returns a
 * value), and dropped from state when the form closes or stores it. A new secret is named here, for the whole workspace
 * or for `project`; an existing one gets its next version.
 */
export function SecretValueForm({
  target,
  project,
  onDone,
}: {
  target: SecretTarget
  project: string
  onDone: () => void
}) {
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'tenant' | 'project'>('tenant')
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const secret = useSecretValue()
  const toast = useToast()

  const fixed = target !== null
  const chosenName = fixed ? target.name : name.trim()
  const chosenScope: SecretScope = fixed
    ? target.scope
    : { project: scope === 'project' ? project : null, environment: 'default' }
  const nameError = !fixed && name !== '' && !NAME.test(chosenName) ? 'Use letras minúsculas, números e hífen.' : null
  const short = value !== '' && value.length < MIN_LENGTH
  const ready = value.length >= MIN_LENGTH && chosenName !== '' && nameError === null && !secret.pending

  const close = () => {
    setValue('')
    setName('')
    setError(null)
    onDone()
  }
  const store = () =>
    secret.send({ name: chosenName, scope: chosenScope, value, rotate: fixed && target.exists }).then(
      (stored) => {
        toast({
          text:
            fixed && target.exists
              ? `Valor de ${stored.name} trocado (versão ${stored.version}).`
              : `${stored.name} guardado no cofre.`,
          tone: 'ok',
        })
        close()
      },
      (err: ApiError) => setError(err.message),
    )

  return (
    <form
      className="cxn-form glass"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) void store()
      }}
    >
      {fixed ? null : (
        <>
          <label className="cxn-label" htmlFor="cxn-secret-name">
            Nome
          </label>
          <input
            id="cxn-secret-name"
            className="dlg-input"
            placeholder="ex.: github-token"
            spellCheck={false}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {nameError ? <div className="cxn-hint bad">{nameError}</div> : null}
          <fieldset className="cxn-scope">
            <legend className="cxn-label">Vale para</legend>
            <div className="cxn-seg">
              {(
                [
                  ['tenant', 'Todo o workspace'],
                  ['project', `Projeto ${project}`],
                ] as const
              ).map(([id, label]) => (
                <label key={id} className={scope === id ? 'on' : ''}>
                  <input
                    type="radio"
                    name="cxn-secret-scope"
                    value={id}
                    checked={scope === id}
                    onChange={() => setScope(id)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
        </>
      )}
      <label className="cxn-label" htmlFor="cxn-secret-value">
        {fixed && target.exists ? 'Novo valor' : 'Valor'}
      </label>
      <input
        id="cxn-secret-value"
        className="dlg-input"
        type="password"
        autoComplete="new-password"
        spellCheck={false}
        placeholder="Cole o token ou a senha"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <div className={`cxn-hint${error || short ? ' bad' : ''}`}>
        {error ??
          (short
            ? `Pelo menos ${MIN_LENGTH} caracteres.`
            : fixed && target.exists
              ? 'As próximas execuções usam o valor novo; as que já estão rodando seguem com o atual.'
              : 'Fica criptografado no servidor e ninguém vê de novo, nem aqui.')}
      </div>
      <div className="cxn-actions">
        <button type="button" className="btn sm" onClick={close}>
          Cancelar
        </button>
        <button type="submit" className="btn ink sm" disabled={!ready}>
          <V2Icon name="tick" />
          {fixed && target.exists ? 'Trocar valor' : 'Guardar'}
        </button>
      </div>
    </form>
  )
}
