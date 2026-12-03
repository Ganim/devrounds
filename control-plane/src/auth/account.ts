import { sql } from 'kysely'
import type { MemberKind } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import type { Ctx } from '../planning/service.ts'
import { withTenant } from '../tenancy/scope.ts'
import { issueTokenIn } from './tokens.ts'

// Configurações › Conta e acesso (P5-T68): the web side of what `devrounds-admin token create|revoke` does, so a person
// never needs the CLI to give an agent a token or to cut one off. Seeing the members and their tokens, and every write,
// is a human member's (DR453); an agent sees only itself. A token is created for the caller or for an agent member,
// never for another human, whose tokens are theirs to make.

export type AccountToken = { id: string; createdAt: Date; lastUsedAt: Date | null }
export type AccountMember = {
  id: string
  name: string
  kind: MemberKind
  /** Has a web login (a Better Auth user). */
  signsIn: boolean
  tokens: AccountToken[]
}
export type AccountView = { me: AccountMember; members: AccountMember[] }

export async function accountView(ctx: Ctx): Promise<AccountView> {
  return withTenant(ctx.db, ctx.tenantId, async (trx) => {
    const human = ctx.actor.kind === 'human'
    let members = trx
      .selectFrom('members')
      .select(['id', 'name', 'kind', 'user_id'])
      .where('tenant_id', '=', ctx.tenantId)
      .orderBy('kind', 'desc')
      .orderBy('name')
    if (!human) members = members.where('id', '=', ctx.actor.id)
    const rows = await members.execute()
    const tokens = await trx
      .selectFrom('api_tokens')
      .select(['id', 'member_id', 'created_at', 'last_used_at'])
      .where('tenant_id', '=', ctx.tenantId)
      .where('revoked_at', 'is', null)
      .where(
        'member_id',
        'in',
        rows.map((r) => r.id),
      )
      .orderBy('created_at', 'desc')
      .execute()
    const shaped = rows.map(
      (r): AccountMember => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        signsIn: r.user_id !== null,
        tokens: tokens
          .filter((t) => t.member_id === r.id)
          .map((t) => ({ id: t.id, createdAt: t.created_at, lastUsedAt: t.last_used_at })),
      }),
    )
    const me = shaped.find((m) => m.id === ctx.actor.id) ?? fail('DR401')
    return { me, members: human ? shaped : [] }
  })
}

/** A new token for the caller or one of the tenant's agents; the plaintext leaves here once. */
export async function createAccountToken(ctx: Ctx, memberId: string): Promise<{ id: string; token: string }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'create a token' })
  return withTenant(ctx.db, ctx.tenantId, async (trx) => {
    const member =
      (await trx
        .selectFrom('members')
        .select(['name', 'kind'])
        .where('tenant_id', '=', ctx.tenantId)
        .where('id', '=', memberId)
        .executeTakeFirst()) ?? fail('DR201', { kind: 'member', key: memberId })
    if (member.kind === 'human' && memberId !== ctx.actor.id) fail('DR453', { action: "create another human's token" })
    return issueTokenIn(trx, ctx.tenantId, member.name, member.kind)
  })
}

export async function revokeAccountToken(ctx: Ctx, id: string): Promise<{ id: string }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'revoke a token' })
  return withTenant(ctx.db, ctx.tenantId, async (trx) => {
    const result = await trx
      .updateTable('api_tokens')
      .set({ revoked_at: sql<Date>`now()` })
      .where('tenant_id', '=', ctx.tenantId)
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .executeTakeFirst()
    if (result.numUpdatedRows === 0n) fail('DR201', { kind: 'token', key: id })
    return { id }
  })
}
