import type { Redactor } from '../secrets/redact.ts'
import type { ControlPlaneMessage, PtyClosed, PtyOutput } from './protocol.ts'

// The terminal relays of this process (P4-T08, protocol feature pty). A run's terminal lives in its pty-host on the
// machine (executor crates/pty); the control plane asks the executor for a relay (PtyOpen) while anyone watches it
// or an instruction is being typed, and closes it (PtyClose) once nobody does. Output is kept here, the last
// TERMINAL_BUFFER bytes, so a viewer that attaches later starts from the screen instead of a blank one.
//
// Offsets: a relay counts the bytes it sent after the executor's redaction, so they are only good within one relay.
// Its first chunk is a snapshot (the host's buffered output), which replaces what was kept; a relay opened again (a
// new executor session, an upgrade's hand-over) starts with one too, so every viewer resets its screen there.
//
// Redaction: the executor redacts with the run's secrets before anything leaves the machine, holding back a secret
// split across reads. The run's redactor here is the second fence, for whole secrets inside one chunk; latin1 keeps
// every byte as one character, so redacting never changes bytes that are not a secret.

/** What the control plane keeps of a terminal for viewers that attach later. */
export const TERMINAL_BUFFER = 256 * 1024
// How long a relay opened only to type an instruction stays open for the echo before it closes.
const TYPED_LINGER_MS = 5000

export type TerminalViewer = {
  output(data: Buffer, snapshot: boolean): void
  // The relay ended: the run's terminal is gone (DR355), its host failed (DR559) or the run ended (null).
  closed(error: string | null): void
}

type Size = { cols: number; rows: number }

type Terminal = {
  machineId: string
  size: Size
  redact: Redactor
  viewers: Set<TerminalViewer>
  kept: Buffer
  linger?: NodeJS.Timeout
}

export class Terminals {
  #runs = new Map<string, Terminal>()
  readonly #send: (machineId: string, message: ControlPlaneMessage) => boolean

  constructor(send: (machineId: string, message: ControlPlaneMessage) => boolean) {
    this.#send = send
  }

  /**
   * Adds `viewer` to run `runId`'s terminal on `machineId`, opening the relay if none is open; the viewer gets what is
   * kept first, as a snapshot. False when the machine has no live session.
   */
  attach(machineId: string, runId: string, size: Size, redact: Redactor, viewer: TerminalViewer): boolean {
    const terminal = this.#open(machineId, runId, size, redact)
    if (!terminal) return false
    clearTimeout(terminal.linger)
    // A relay open with nobody watching (an instruction's) has the job type's size: the first viewer resizes it, as a
    // new relay is opened at the viewer's size (F-0027). A later viewer watches at the size the others set.
    if (terminal.viewers.size === 0) this.resize(runId, size)
    terminal.viewers.add(viewer)
    if (terminal.kept.length > 0) viewer.output(terminal.kept, true)
    return true
  }

  detach(runId: string, viewer: TerminalViewer): void {
    const terminal = this.#runs.get(runId)
    if (!terminal?.viewers.delete(viewer) || terminal.viewers.size > 0) return
    this.#close(runId, terminal)
  }

  /** Bytes typed by an attached viewer; false when the run has no open relay. */
  input(runId: string, data: Buffer): boolean {
    const terminal = this.#runs.get(runId)
    if (!terminal) return false
    return this.#send(terminal.machineId, { type: 'PtyInput', run: runId, data: data.toString('base64') })
  }

  /**
   * A new size for run `runId`'s console. What is kept was laid out for the old size and would wrap on a viewer of the
   * new one; the console repaints its screen at the new size right after, so the kept output starts over (F-0027).
   */
  resize(runId: string, size: Size): void {
    const terminal = this.#runs.get(runId)
    if (!terminal || (terminal.size.cols === size.cols && terminal.size.rows === size.rows)) return
    terminal.size = size
    terminal.kept = Buffer.alloc(0)
    this.#send(terminal.machineId, { type: 'PtyResize', run: runId, ...size })
  }

  /**
   * Types `data` into run `runId`'s terminal for the control plane itself (an instruction to an agent that waits for
   * input), opening a relay for it when nobody watches. False when the machine has no live session.
   */
  type(machineId: string, runId: string, size: Size, redact: Redactor, data: Buffer): boolean {
    const terminal = this.#open(machineId, runId, size, redact)
    if (!terminal) return false
    if (terminal.viewers.size === 0) {
      clearTimeout(terminal.linger)
      terminal.linger = setTimeout(() => {
        if (this.#runs.get(runId) === terminal && terminal.viewers.size === 0) this.#close(runId, terminal)
      }, TYPED_LINGER_MS)
      terminal.linger.unref()
    }
    return this.input(runId, data)
  }

  /** A PtyOutput from machine `machineId`'s session; a run of another machine is ignored. */
  output(machineId: string, message: PtyOutput): void {
    const terminal = this.#runs.get(message.run)
    if (!terminal || terminal.machineId !== machineId) return
    const data = Buffer.from(terminal.redact(Buffer.from(message.data, 'base64').toString('latin1')), 'latin1')
    const snapshot = message.snapshot === true
    const kept = snapshot ? data : Buffer.concat([terminal.kept, data])
    terminal.kept = kept.length > TERMINAL_BUFFER ? kept.subarray(kept.length - TERMINAL_BUFFER) : kept
    for (const viewer of terminal.viewers) viewer.output(data, snapshot)
  }

  /** A PtyClosed from machine `machineId`'s session: the relay is gone, and its viewers are told. */
  closed(machineId: string, message: PtyClosed): void {
    const terminal = this.#runs.get(message.run)
    if (!terminal || terminal.machineId !== machineId) return
    this.#runs.delete(message.run)
    clearTimeout(terminal.linger)
    for (const viewer of terminal.viewers) viewer.closed(message.error ?? null)
  }

  /**
   * After a HelloAck of machine `machineId`: the executor dropped every relay with the old session, so the ones still
   * watched are asked for again. The terminals themselves outlived the session in their hosts.
   */
  reopen(machineId: string): void {
    for (const [runId, terminal] of this.#runs) {
      if (terminal.machineId === machineId) this.#send(machineId, { type: 'PtyOpen', run: runId, ...terminal.size })
    }
  }

  #open(machineId: string, runId: string, size: Size, redact: Redactor): Terminal | null {
    const open = this.#runs.get(runId)
    if (open && open.machineId === machineId) return open
    if (!this.#send(machineId, { type: 'PtyOpen', run: runId, ...size })) return null
    const terminal: Terminal = { machineId, size, redact, viewers: new Set(), kept: Buffer.alloc(0) }
    this.#runs.set(runId, terminal)
    return terminal
  }

  #close(runId: string, terminal: Terminal): void {
    clearTimeout(terminal.linger)
    this.#runs.delete(runId)
    this.#send(terminal.machineId, { type: 'PtyClose', run: runId })
  }
}
