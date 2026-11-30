import type { HubIo } from '../hub/contract.ts'

// User logins (P4-T15, P4 design §2.A 5 and §2.G 34): a program a run starts must sometimes act as a person on a
// service (a code host CLI opening a pull request authored by the human, "via DevRounds"), so the run gets a
// short-lived token of that person's login, never the stored credential behind it. The login is an OAuth device flow a
// human member starts once (`devrounds vcs login`): the control plane asks the service for a code, the human approves it in a browser, and
// the answer is a token plus a refresh token. Both go into the vault as provider-kept secrets (0042): `token` is what
// a job type names in `secrets` (granted to it by a human like any secret), `refresh` stays in the control plane,
// granted to the provider only. The refresh loop (loop.ts) rewrites both before the token ends.
//
// A source belongs to a hub provider (its id): the provider's settings say where the service is and which OAuth
// client to use, and its manifest names `refresh` and the client secret among the secrets `io.secret` may read.
// Nothing outside providers/ names a service.

/** What the service answered to a login or a refresh: the token, its end, and the refresh token, when it gave one. */
export type UserGrant = {
  token: string
  // Null: the service gives the token no end (then there is no refresh either).
  expiresAt: Date | null
  refreshToken: string | null
  refreshExpiresAt: Date | null
}

/** A device-flow login the human is asked to approve: the code to type at the address. */
export type DeviceLogin = {
  // Kept in the control plane; with it anyone could take the token once the human approves.
  deviceCode: string
  userCode: string
  verificationUri: string
  intervalS: number
  expiresInS: number
}

export type LoginPoll =
  | { status: 'pending' }
  // Asked to poll less often: the interval grows by the service's step.
  | { status: 'slow_down' }
  | { status: 'ended'; reason: string }
  | { status: 'granted'; grant: UserGrant }

export type UserLoginSource = {
  // A hub provider's id.
  id: string
  // Vault names of the token runs get and of the refresh token; both are tenant-wide.
  token: string
  refresh: string
  // Why the provider's settings cannot start a login (no OAuth client configured), or null.
  notReady(config: Record<string, unknown>): string | null
  start(io: HubIo): Promise<DeviceLogin>
  poll(io: HubIo, deviceCode: string): Promise<LoginPoll>
  // A new grant for a refresh token; the service may rotate the refresh token, so the old one is dead afterwards.
  refreshGrant(io: HubIo, refreshToken: string): Promise<UserGrant>
  // Who the token acts as (the service's account name), for the login's answer.
  whoami(io: HubIo, token: string): Promise<string | null>
}
