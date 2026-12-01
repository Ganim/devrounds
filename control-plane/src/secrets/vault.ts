import { fail } from '../errors/error.ts'
import type { Kek } from './kek.ts'
import { type Redactor, type Resolved, redactor } from './redact.ts'

// Runs whose resolved values one process keeps for redaction; past it the oldest go and are read back from the
// database (service.ts runRedactor) when their output arrives.
const REMEMBERED_RUNS = 4096

type Remembered = { resolved: readonly Resolved[]; minted: Resolved[]; redact: Redactor }

/**
 * The control plane's vault: the KEK read once at start (main.ts), or none until `devrounds-admin kek init` or
 * `kek import`, in which case every operation that encrypts or decrypts answers DR505. It also remembers the values
 * resolved for each run, so the gateway redacts them from that run's output (executor/gateway.ts) without decrypting
 * again per segment.
 */
export class Vault {
  readonly #kek: Kek | null
  readonly #runs = new Map<string, Remembered>()

  constructor(kek: Kek | null) {
    this.#kek = kek
  }

  get available(): boolean {
    return this.#kek !== null
  }

  kek(): Kek {
    return this.#kek ?? fail('DR505')
  }

  /** Remembers what run `runId` was given; values resolved again (a re-sent Offer) replace the earlier set. */
  remember(runId: string, resolved: readonly Resolved[]): void {
    this.#store(runId, resolved, this.#runs.get(runId)?.minted ?? [])
  }

  /**
   * Adds a value the control plane made for run `runId` (its hub token) to what is redacted from its output. Kept
   * across `remember`: each Offer of a run mints its own token, and the executor may hold an earlier one.
   */
  rememberMinted(runId: string, value: Resolved): void {
    const known = this.#runs.get(runId)
    this.#store(runId, known?.resolved ?? [], [...(known?.minted ?? []), value])
  }

  /**
   * Adds values handed to run `runId` after its Offer (a browser login, engines/browser/logins.ts) to what is redacted
   * from its output, kept across `remember`. Nothing when the run is not remembered: runRedactor then reads them back
   * from the run's secret_uses.
   */
  rememberHandedOver(runId: string, values: readonly Resolved[]): void {
    const known = this.#runs.get(runId)
    if (known !== undefined) this.#store(runId, known.resolved, [...known.minted, ...values])
  }

  remembered(runId: string): Redactor | undefined {
    return this.#runs.get(runId)?.redact
  }

  #store(runId: string, resolved: readonly Resolved[], minted: Resolved[]): void {
    this.#runs.delete(runId)
    this.#runs.set(runId, { resolved, minted, redact: redactor([...resolved, ...minted]) })
    if (this.#runs.size > REMEMBERED_RUNS) {
      const oldest = this.#runs.keys().next().value
      if (oldest !== undefined) this.#runs.delete(oldest)
    }
  }
}
