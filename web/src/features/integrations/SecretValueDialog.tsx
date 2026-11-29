import { useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { type SecretScope, useSecretValue } from '../../data/resources.ts'
import { Button, Dialog, Field, Input, Select, Text, useToast } from '../../ui/index.ts'
import './integrations.css'

/** What the dialog stores: a fixed secret to rotate or set again, or a new one the member names. */
export type SecretTarget = { name: string; scope: SecretScope; exists: boolean } | null

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * Types a secret's value and stores it (`devrounds secret set|rotate`). The value is write-only: the field is a
 * password input the browser is told not to save, it is never filled from the server (no route returns a value), and
 * it is cleared when the dialog closes or the value is stored. A new secret is named here; an existing one gets its
 * next version. `project` is the selected project, offered as the scope of a new secret.
 */
export function SecretValueDialog({
  open,
  target,
  project,
  onClose,
}: {
  open: boolean
  target: SecretTarget
  project: string
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'tenant' | 'project'>('tenant')
  const [environment, setEnvironment] = useState('default')
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const secret = useSecretValue()
  const toast = useToast()

  const fixed = target !== null
  const chosenName = fixed ? target.name : name.trim()
  const chosenScope: SecretScope = fixed
    ? target.scope
    : { project: scope === 'project' ? project : null, environment: environment.trim() || 'default' }
  const nameError = !fixed && name !== '' && !NAME.test(chosenName) ? 'lowercase letters, digits and -' : null

  const close = () => {
    setValue('')
    setName('')
    setError(null)
    onClose()
  }
  const store = () =>
    secret.send({ name: chosenName, scope: chosenScope, value, rotate: fixed && target.exists }).then(
      (stored) => {
        toast({ text: `Stored ${stored.name} version ${stored.version}.`, tone: 'ok' })
        close()
      },
      (err: ApiError) => setError(`${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`),
    )

  return (
    <Dialog
      open={open}
      onClose={close}
      title={fixed ? (target.exists ? `Rotate ${target.name}` : `Set ${target.name}`) : 'Add a secret'}
      subtitle={
        fixed
          ? `${target.scope.project === null ? 'tenant-wide' : `project ${target.scope.project}`} · ${target.scope.environment}`
          : undefined
      }
      actions={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="key-round"
            disabled={secret.pending || value === '' || chosenName === '' || nameError !== null}
            onClick={store}
          >
            {fixed && target.exists ? 'Store new version' : 'Store'}
          </Button>
        </>
      }
    >
      <form
        className="int-form"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          if (value !== '' && chosenName !== '' && nameError === null && !secret.pending) void store()
        }}
      >
        {fixed ? null : (
          <>
            <Field label="Name" hint="As job types and providers name it, e.g. tracker-api-key." error={nameError}>
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  value={name}
                  invalid={nameError !== null}
                  spellCheck={false}
                  onChange={(event) => setName(event.target.value)}
                />
              )}
            </Field>
            <div className="int-row">
              <Field label="Scope">
                {({ id }) => (
                  <Select
                    id={id}
                    value={scope}
                    onChange={(event) => setScope(event.target.value as 'tenant' | 'project')}
                    options={[
                      { value: 'tenant', label: 'Tenant-wide' },
                      { value: 'project', label: `Project ${project}` },
                    ]}
                  />
                )}
              </Field>
              <Field label="Environment">
                {({ id }) => (
                  <Input
                    id={id}
                    value={environment}
                    spellCheck={false}
                    onChange={(event) => setEnvironment(event.target.value)}
                  />
                )}
              </Field>
            </div>
          </>
        )}
        <Field
          label="Value"
          hint="At least 12 characters. It is encrypted on the server and never shown again, here or anywhere."
          error={error}
        >
          {({ id, describedBy }) => (
            <Input
              id={id}
              type="password"
              aria-describedby={describedBy}
              autoComplete="new-password"
              spellCheck={false}
              value={value}
              invalid={error !== null}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
        </Field>
        {fixed && target.exists ? (
          <Text muted small>
            Runs started from now on get the new version; a running run keeps the one it started with.
          </Text>
        ) : null}
      </form>
    </Dialog>
  )
}
