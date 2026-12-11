import type { Migration } from 'kysely/migration'
import { core } from './0001_core.ts'
import { criteriaPosition } from './0002_criteria_position.ts'
import { planEventsAppendOnly } from './0003_plan_events_append_only.ts'
import { machines } from './0004_machines.ts'
import { runs } from './0005_runs.ts'
import { logSegments } from './0006_log_segments.ts'
import { fkIndexes } from './0007_fk_indexes.ts'
import { runsOrphanedAt } from './0008_runs_orphaned_at.ts'
import { runsTraceSpanId } from './0009_runs_trace_span_id.ts'
import { queues } from './0010_queues.ts'
import { claimRun } from './0011_claim_run.ts'
import { jobRetry } from './0012_job_retry.ts'
import { offerExpiry } from './0013_offer_expiry.ts'
import { schedules } from './0014_schedules.ts'
import { idempotencySweep } from './0015_idempotency_sweep.ts'
import { auth } from './0016_auth.ts'
import { runsPlacedHaveMachine } from './0017_runs_placed_have_machine.ts'
import { jobEnv } from './0018_job_env.ts'
import { placement } from './0019_placement.ts'
import { resultCache } from './0020_result_cache.ts'
import { gates } from './0021_gates.ts'
import { taskSourceKey } from './0022_task_source_key.ts'
import { learnedNeedP90 } from './0023_learned_need_p90.ts'
import { conventionSets } from './0024_convention_sets.ts'
import { conventionChecks } from './0025_convention_checks.ts'
import { conventionCheckCounts } from './0026_convention_check_counts.ts'
import { claimRunningNeed } from './0027_claim_running_need.ts'
import { tenantNamesUnique } from './0028_tenant_names_unique.ts'
import { flows } from './0029_flows.ts'
import { environments } from './0030_environments.ts'
import { memberPrefs } from './0031_member_prefs.ts'
import { agentRuns } from './0032_agent_runs.ts'
import { claimRunAgents } from './0033_claim_run_agents.ts'
import { secrets } from './0034_secrets.ts'
import { liveNotify } from './0035_live_notify.ts'
import { hub } from './0036_hub.ts'
import { runFeedback } from './0037_run_feedback.ts'
import { modelBatches } from './0038_model_batches.ts'
import { hubMemberReads } from './0039_hub_member_reads.ts'
import { webhooks } from './0040_webhooks.ts'
import { managedSecrets } from './0041_managed_secrets.ts'
import { sessions } from './0042_sessions.ts'
import { pullRequestView } from './0043_pull_request_view.ts'
import { flowRerun } from './0044_flow_rerun.ts'
import { flowBranches } from './0045_flow_branches.ts'
import { flowCheckouts } from './0046_flow_checkouts.ts'
import { notifications } from './0047_notifications.ts'
import { artifacts } from './0048_artifacts.ts'
import { triage } from './0049_triage.ts'
import { measurements } from './0050_measurements.ts'
import { services } from './0051_services.ts'
import { patrols } from './0052_patrols.ts'
import { flowPins } from './0053_flow_pins.ts'
import { visual } from './0054_visual.ts'
import { budgetHold } from './0055_budget_hold.ts'
import { sessionAttachments } from './0056_session_attachments.ts'
import { opsActions } from './0057_ops_actions.ts'
import { sessionTelemetry } from './0058_session_telemetry.ts'
import { sessionDefaults } from './0059_session_defaults.ts'
import { sessionTurns } from './0060_session_turns.ts'
import { architect } from './0061_architect.ts'
import { delivery } from './0062_delivery.ts'
import { tokenLastUse } from './0063_token_last_use.ts'
import { pullRequestDetail } from './0064_pull_request_detail.ts'
import { ramGate } from './0065_ram_gate.ts'
import { dispatchPause } from './0066_dispatch_pause.ts'
import { reviewSettings } from './0067_review_settings.ts'
import { workSlots } from './0068_work_slots.ts'
import { speechUsage } from './0069_speech_usage.ts'
import { importedHistory } from './0070_imported_history.ts'
import { flowPlans } from './0071_flow_plans.ts'
import { liveOperational } from './0072_live_operational.ts'
import { esteiraEngine } from './0073_esteira_engine.ts'
import { projectLauncher } from './0074_project_launcher.ts'
import { fluxoAlertsProposals } from './0075_fluxo_alerts_proposals.ts'
import { tenantLimits } from './0076_tenant_limits.ts'
import { unlistedArtifactLookup } from './0077_unlisted_artifact_lookup.ts'
import { runFilesResult } from './0078_run_files_result.ts'
import { runCapture } from './0079_run_capture.ts'
import { projectBlueprints } from './0080_project_blueprints.ts'
import { projectModules } from './0081_project_modules.ts'
import { migrationHistory } from './0082_migration_history.ts'
import { parkedClass } from './0083_parked_class.ts'
import { isolation } from './0084_isolation.ts'
import { codeNodes } from './0085_code_nodes.ts'
import { experiments } from './0086_experiments.ts'
import { workspaces } from './0087_workspaces.ts'
import { experimentTenantKeys } from './0088_experiment_tenant_keys.ts'
import { computePools } from './0089_compute_pools.ts'

export type MigrationOptions = { appRole: string }

// Static imports on purpose: FileMigrationProvider's dynamic import breaks on Windows paths.
// Keys sort lexically and Kysely applies them in that order; never rename an applied key.
export function migrations(options: MigrationOptions): Record<string, Migration> {
  return {
    '0001_core': core(options),
    '0002_criteria_position': criteriaPosition,
    '0003_plan_events_append_only': planEventsAppendOnly(options),
    '0004_machines': machines(options),
    '0005_runs': runs,
    '0006_log_segments': logSegments(options),
    '0007_fk_indexes': fkIndexes,
    '0008_runs_orphaned_at': runsOrphanedAt,
    '0009_runs_trace_span_id': runsTraceSpanId,
    '0010_queues': queues,
    '0011_claim_run': claimRun(options),
    '0012_job_retry': jobRetry,
    '0013_offer_expiry': offerExpiry(options),
    '0014_schedules': schedules(options),
    '0015_idempotency_sweep': idempotencySweep(options),
    '0016_auth': auth(options),
    '0017_runs_placed_have_machine': runsPlacedHaveMachine,
    '0018_job_env': jobEnv,
    '0019_placement': placement,
    '0020_result_cache': resultCache,
    '0021_gates': gates,
    '0022_task_source_key': taskSourceKey,
    '0023_learned_need_p90': learnedNeedP90,
    '0024_convention_sets': conventionSets,
    '0025_convention_checks': conventionChecks,
    '0026_convention_check_counts': conventionCheckCounts,
    '0027_claim_running_need': claimRunningNeed(options),
    '0028_tenant_names_unique': tenantNamesUnique,
    '0029_flows': flows(options),
    '0030_environments': environments,
    '0031_member_prefs': memberPrefs,
    '0032_agent_runs': agentRuns,
    '0033_claim_run_agents': claimRunAgents(options),
    '0034_secrets': secrets,
    '0035_live_notify': liveNotify,
    '0036_hub': hub(options),
    '0037_run_feedback': runFeedback,
    '0038_model_batches': modelBatches(options),
    '0039_hub_member_reads': hubMemberReads,
    '0040_webhooks': webhooks(options),
    '0041_managed_secrets': managedSecrets(options),
    '0042_sessions': sessions(options),
    '0043_pull_request_view': pullRequestView,
    '0044_flow_rerun': flowRerun,
    '0045_flow_branches': flowBranches(options),
    '0046_flow_checkouts': flowCheckouts(options),
    '0047_notifications': notifications(options),
    '0048_artifacts': artifacts(options),
    '0049_triage': triage,
    '0050_measurements': measurements,
    '0051_services': services(options),
    '0052_patrols': patrols,
    '0053_flow_pins': flowPins,
    '0054_visual': visual,
    '0055_budget_hold': budgetHold,
    '0056_session_attachments': sessionAttachments,
    '0057_ops_actions': opsActions,
    '0058_session_telemetry': sessionTelemetry,
    '0059_session_defaults': sessionDefaults,
    '0060_session_turns': sessionTurns,
    '0061_architect': architect,
    '0062_delivery': delivery,
    '0063_token_last_use': tokenLastUse,
    '0064_pull_request_detail': pullRequestDetail,
    '0065_ram_gate': ramGate,
    '0066_dispatch_pause': dispatchPause,
    '0067_review_settings': reviewSettings,
    '0068_work_slots': workSlots,
    '0069_speech_usage': speechUsage,
    '0070_imported_history': importedHistory,
    '0071_flow_plans': flowPlans,
    '0072_live_operational': liveOperational,
    '0073_esteira_engine': esteiraEngine(options),
    '0074_project_launcher': projectLauncher,
    '0075_fluxo_alerts_proposals': fluxoAlertsProposals(options),
    '0076_tenant_limits': tenantLimits(options),
    '0077_unlisted_artifact_lookup': unlistedArtifactLookup(options),
    '0078_run_files_result': runFilesResult,
    '0079_run_capture': runCapture,
    '0080_project_blueprints': projectBlueprints,
    '0081_project_modules': projectModules,
    '0082_migration_history': migrationHistory(options),
    '0083_parked_class': parkedClass,
    '0084_isolation': isolation,
    '0085_code_nodes': codeNodes,
    '0086_experiments': experiments(options),
    '0087_workspaces': workspaces,
    '0088_experiment_tenant_keys': experimentTenantKeys,
    '0089_compute_pools': computePools,
  }
}
