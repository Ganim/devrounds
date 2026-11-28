import type { Trx } from '../planning/resolve.ts'

// The one place that decides whether a subject may use a secret: default deny, allow only on a grant row
// (secret_grants, migrations/0029_secrets.ts). The start of the policy engine of the parent spec's §14; a later policy
// language replaces this evaluation, not its callers.

export type GrantSubject =
  | { kind: 'job_type'; jobTypeId: string }
  | { kind: 'member'; memberId: string }
  | {
      kind: 'provider'
      provider: string
    }

/** The columns a grant to `subject` sets, the others null. */
export function subjectColumns(subject: GrantSubject) {
  return {
    subject_kind: subject.kind,
    job_type_id: subject.kind === 'job_type' ? subject.jobTypeId : null,
    member_id: subject.kind === 'member' ? subject.memberId : null,
    provider: subject.kind === 'provider' ? subject.provider : null,
  }
}

/** True when secret `secretId` is granted to `subject`. */
export async function isGranted(trx: Trx, secretId: string, subject: GrantSubject): Promise<boolean> {
  const columns = subjectColumns(subject)
  const row = await trx
    .selectFrom('secret_grants')
    .select('id')
    .where('secret_id', '=', secretId)
    .where('subject_kind', '=', columns.subject_kind)
    .$if(columns.job_type_id !== null, (q) => q.where('job_type_id', '=', columns.job_type_id as string))
    .$if(columns.member_id !== null, (q) => q.where('member_id', '=', columns.member_id as string))
    .$if(columns.provider !== null, (q) => q.where('provider', '=', columns.provider as string))
    .executeTakeFirst()
  return row !== undefined
}
