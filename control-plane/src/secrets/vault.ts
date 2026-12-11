import { fail } from '../errors/error.ts'
import type { Kek } from './kek.ts'
import { type Redactor, type Resolved, redactor } from './redact.ts'

// Runs whose resolved values one process keeps for redaction; past it the oldest go and are read back from the
// database (service.ts runRedactor) when their output arrives.
const REMEMBERED_RUNS = 4096

type Remembered = { resolved: readonly Resolved[]; minted: Resolved[]; handed: Resolved[]; redact: Redactor }

/**
 * The control plane's vault: the KEK read once at start (main.ts), or none until `devrounds-admin kek init` or
 * `kek import`, in which case every operation that encrypts or decrypts answers DR505. It also remembers the values
 * resolved for each run, so the gateway redacts them from that run's output (executor/gateway.ts) without decrypting
 * again per segment.
 */
export class Vault {
  readonly #kek: Kek | null
  readonly #runs = new Map<string, Remembered>()
  readonly #pendingHandedOver = new Map<string, Resolved[]>()

  constructor(kek: Kek | null) {
    this.#kek = kek
  }

  get available(): boolean {
    return this.#kek !== null
  }

  get provider(): string | null {
    return this.#kek?.provider ?? null
  }

  kek(): Kek {
    return this.#kek ?? fail('DR505')
  }

  /** Remembers what run `runId` was given; values resolved again (a re-sent Offer) replace the earlier set. */
  remember(runId: string, resolved: readonly Resolved[]): void {
    const known = this.#runs.get(runId)
    this.#store(runId, resolved, known?.minted ?? [], known?.handed ?? [])
  }

  /**
   * Adds a value the control plane made for run `runId` (its hub token) to what is redacted from its output. Kept
   * across `remember`: each Offer of a run mints its own token, and the executor may hold an earlier one.
   */
  rememberMinted(runId: string, value: Resolved): void {
    const known = this.#runs.get(runId)
    this.#store(runId, known?.resolved ?? [], [...(known?.minted ?? []), value], known?.handed ?? [])
  }

  /**
   * Adds values handed to run `runId` after its Offer (a browser login, engines/browser/logins.ts) to what is redacted
   * from its output, kept across `remember`. A run not remembered yet keeps them in #pendingHandedOver until it is:
   * the secret_use row behind them commits only after this call, so a runRedactor reading the database meanwhile
   * would remember the run without them, and every later segment would print the login unredacted.
   */
  rememberHandedOver(runId: string, values: readonly Resolved[]): void {
    const known = this.#runs.get(runId)
    if (known !== undefined) {
      this.#store(runId, known.resolved, known.minted, [...known.handed, ...values])
      return
    }
    const pending = [...(this.#pendingHandedOver.get(runId) ?? []), ...values]
    this.#pendingHandedOver.delete(runId)
    this.#pendingHandedOver.set(runId, pending)
    evictOldest(this.#pendingHandedOver)
  }

  remembered(runId: string): Redactor | undefined {
    return this.#runs.get(runId)?.redact
  }

  #store(runId: string, resolved: readonly Resolved[], minted: Resolved[], handed: Resolved[]): void {
    // Pending values move into the run's entry, so both live and are evicted together.
    const all = [...handed, ...(this.#pendingHandedOver.get(runId) ?? [])]
    this.#pendingHandedOver.delete(runId)
    this.#runs.delete(runId)
    this.#runs.set(runId, { resolved, minted, handed: all, redact: redactor([...resolved, ...minted, ...all]) })
    evictOldest(this.#runs)
  }
}

// Past the cap the oldest run goes; its values are then read back from its secret_uses (service.ts runRedactor).
function evictOldest(map: Map<string, unknown>): void {
  if (map.size <= REMEMBERED_RUNS) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}
