export {
  executeWorkItem,
  reconcileWorkItemMerge,
  type BaselineAutoMergeOptions,
  type ExecuteWorkItemInput,
  type ExecuteWorkItemResult,
  type ExecuteWorkItemStatus,
} from './application/workflows/execute-work-item.js';
export {
  authorizePrd,
  type PrdAuthorizeDependencies,
  type PrdAuthorizeOptions,
  type PrdAuthorizeResult,
} from './application/workflows/prd-authorize.js';
export {
  parsePrdAuthorizationRecord,
  type PrdAuthorizationRecord,
} from './domain/backlog/prd-authorization.js';
export {
  evaluateBaselineAutoMerge,
  type BaselineAutoMergeDecision,
  type BaselineAutoMergeInput,
} from './domain/backlog/prd-auto-merge.js';
export { readExecutionManifest } from './application/workflows/execution-manifest.js';
export { resolveTemplateProjectRoot } from './application/project/context.js';
export { resolveWorkflowRunRequest } from './application/workflows/run-request.js';
export { parseExecutionPlan, createExecutionPlan, type ExecutionPlan } from './domain/backlog/execution-plan.js';
export { scheduleWorkItems, scheduleWaitReason, describeScheduleWaitReason, inventoryBackoffMs, type ScheduleOptions, type ScheduleResult,
  type ScheduleStatus, type ScheduleWaitContext, type ScheduleWaitReason, type ScheduleWaitingItem, type ScheduleInventory, type ScheduleScopeReport } from './application/runners/scheduler.js';
export { checkPrdEntryContract, type PrdCheckOptions, type PrdCheckDependencies } from './application/workflows/prd-check.js';
export {
  closePrdDelivery,
  convergePrdBaseline,
  getPrdStatus,
  publishPrdIntegrationRequests,
  reconcilePrdDelivery,
  type PrdApplyDescriptionPort,
  type PrdBaselineConflictSliceInput,
  type PrdBaselineSyncInput,
  type PrdBaselineSyncPort,
  type PrdBaselineSyncResult,
  type PrdCloseDeliveryOptions,
  type PrdCloseDeliveryResult,
  type PrdCloseDependencies,
  type PrdCloseIssuePort,
  type PrdConvergeBaselineOptions,
  type PrdConvergeBaselineResult,
  type PrdConvergeDependencies,
  type PrdCreateReworkSlicePort,
  type PrdEnsureIntegrationChangeRequestInput,
  type PrdEnsureIntegrationChangeRequestPort,
  type PrdGetChangeRequestStatePort,
  type PrdPublishIntegrationRequestsOptions,
  type PrdPublishIntegrationRequestsResult,
  type PrdReconcileDeliveryOptions,
  type PrdReconcileDeliveryResult,
  type PrdRetroTriggerInput,
  type PrdRetroTriggerResult,
  type PrdStatusOptions,
  type PrdStatusReport,
  type PrdStatusSliceCounts,
  type PrdTransitionBacklogPort,
  type PrdTriggerRetroPort,
} from './application/workflows/prd-converge.js';
export {
  runPrdLocalE2e,
  type PrdLocalE2eCheckResult,
  type PrdLocalE2eCreateReworkSlicePort,
  type PrdLocalE2eDependencies,
  type PrdLocalE2eIsolatePort,
  type PrdLocalE2eOptions,
  type PrdLocalE2eResult,
  type PrdLocalE2eReworkSliceInput,
  type PrdLocalE2eRunVerificationInput,
  type PrdLocalE2eRunVerificationPort,
  type PrdLocalE2eServiceHandle,
  type PrdLocalE2eStartServiceInput,
  type PrdLocalE2eStartServicePort,
} from './application/workflows/prd-local-e2e.js';
export {
  runPrdStagingE2e,
  type PrdStagingE2eBuildProviderLookup,
  type PrdStagingE2eCreateReworkSlicePort,
  type PrdStagingE2eDependencies,
  type PrdStagingE2eDeploymentProviderLookup,
  type PrdStagingE2eLeaseManagerPort,
  type PrdStagingE2eOptions,
  type PrdStagingE2eResult,
  type PrdStagingE2eReworkSliceInput,
  type PrdStagingE2eRunVerificationInput,
  type PrdStagingE2eRunVerificationPort,
  type PrdStagingE2eStatus,
} from './application/workflows/prd-staging-e2e.js';
export {
  runPrdLifecycle,
  type PrdRunDependencies,
  type PrdRunNotificationMessage,
  type PrdRunOptions,
  type PrdRunOutcome,
  type PrdRunPhase,
  type PrdRunPhaseEvent,
  type PrdRunResult,
  type PrdRunStepRecord,
  type PrdScheduleDependencies,
} from './application/workflows/prd-run.js';
export {
  detectEnvironmentInterference,
  parseBuildArtifactsFromFileContent,
  type BuildArtifact,
  type BuildProviderPort,
  type BuildStartInput,
  type BuildStatusResult,
  type DeploymentBuildConfig,
  type DeploymentPipelineVar,
  type DeploymentProviderPort,
  type DeploymentRecipe,
  type DeploymentRollbackInput,
  type DeploymentRollbackResult,
  type DeploymentSnapshotInput,
  type DeploymentStartInput,
  type DeploymentStatusResult,
  type DeploymentTargetConfig,
  type EnvironmentInterferenceDiff,
  type EnvironmentInterferenceResult,
  type EnvironmentVersionSnapshot,
  type StagingEnvironmentConfig,
} from './domain/environment/deployment.js';
export {
  EnvironmentLeaseManager,
  type EnvironmentLeaseAcquireInput,
  type EnvironmentLeaseAcquireResult,
  type EnvironmentLeaseHandle,
  type EnvironmentLeaseManagerOptions,
  type EnvironmentLeaseReleaseInput,
  type EnvironmentLeaseReleaseResult,
  type EnvironmentLeaseStatus,
} from './infrastructure/environment/environment-lease.js';
export {
  CiPipelineBuildProvider,
  CiPipelineDeploymentProvider,
  type CiPipelineAdapterOptions,
} from './infrastructure/environment/ci-pipeline-adapter.js';
export {
  K8sDeploymentProvider,
  type K8sDeploymentAdapterOptions,
  type K8sExecResult,
} from './infrastructure/environment/k8s-deployment-adapter.js';
export {
  RancherDeploymentProvider,
  type RancherDeploymentAdapterOptions,
} from './infrastructure/environment/rancher-deployment-adapter.js';
export {
  createDefaultBuildProviders,
  createDefaultDeploymentProviders,
  type DefaultDeploymentProviderFactoryOptions,
} from './infrastructure/environment/provider-factory.js';
export {
  PRD_LIFECYCLE_STATES,
  buildE2eReworkSliceDraft,
  parsePrdLifecycleRecord,
  evaluatePrdConvergence,
  type PrdE2eFailedCheck,
  type PrdLifecycleState,
  type PrdLifecycleRecord,
  type PrdLocalE2eConfig,
  type PrdIntegrationRequestRecord,
  type PrdCoverageEntry,
  type PrdConvergenceEvaluation,
} from './domain/backlog/prd-lifecycle.js';
export {
  evaluatePrdEntryContract,
  computePrdBodyDigest,
  stripPrdAuthorizationBlock,
  formatPrdEntryContractFailure,
  type PrdE2eDeclaration,
  type PrdEntryCheckName,
  type PrdEntryCheckStatus,
  type PrdEntryCheckItem,
  type PrdSliceDorViolation,
  type PrdEntryCheckReport,
  type EvaluatePrdEntryContractInput,
} from './domain/backlog/prd-entry-contract.js';
export {
  detectDefaultPrdConfig,
  inspectPrdConfig,
  loadPrdProjectConfig,
  parsePrdProjectConfig,
  renderPrdConfigYaml,
  type PrdConfigDiagnostic,
  type PrdProjectConfig,
} from './domain/backlog/prd-config.js';
export { assessScheduleScope, computeScheduleScope, type ScheduleScope, type ScheduleScopeAssessment } from './domain/backlog/schedule-scope.js';
export { inspectWorkspaceDisk, type WorkspaceDiskReport } from './application/workflows/workspace-disk.js';
export { ExperienceStore, type ExperienceRecord, type ExperienceStatus, type RecordFailureInput, type ExperienceVerification, type ExperienceExchange, type ExperienceMetrics, type ExperienceAdoptionContext, type ExperienceAdoptionReceipt, type ExperienceAdoptionResult, type ExperienceOutcomeEvent, type ExperienceOutcomeReceipt } from './application/learning/experience-store.js';
export { experienceStorePath, experienceScope, verifyExperienceRun, verifyApplicableExperience, verifyAdoptionRun,
  resolveExperienceQueryContext, recordSuccessfulExperience, recordExperienceOutcomes } from './application/learning/runtime.js';
export { experienceQueryContextSchema, type ExperienceQueryContext } from './application/learning/experience-store.js';
export { learningIdentitySchema } from './application/learning/requests.js';
export { DISTILLATION_LIMITS, learningScopeSchema, learningReplayRevisionSchema, learningReviewIncompleteSchema, LearningReviewIncompleteError,
  evidenceRefSchema, distillationRequestSchema,
  candidateStateSchema, candidateProposalSchema, distillationOutputSchema, distillationKey,
  parseDistillationOutput, assertCandidateTransition, type EvidenceRef as LearningEvidenceRef,
  type DistillationRequest, type CandidateProposal, type DistillationOutput, type AssetKind,
  type CandidateState } from './application/learning/contracts.js';
export { buildEvidencePack, validateEvidencePack, saveEvidencePack, loadEvidencePack,
  type EvidencePack, type EvidenceSourceInput, type EvidenceSource, type EvidenceEntry } from './application/learning/evidence.js';
export { buildAnalysisPrompt, parseAnalysisOutput, buildRetroPrompt, parseModelJson,
  retroModelOutputSchema, retroReportSchema } from './application/learning/analysis.js';
export { executeAnalysis, type AnalysisExecutionInput, type AnalysisExecutionResult } from './application/learning/analysis-runner.js';
export {
  RETRO_REPORT_HTML_FILE,
  createDefaultPrdRetroTrigger,
  findStateRoot,
  renderRetroHtml,
  runRetroReport,
  type DefaultPrdRetroTriggerOptions,
  type PrdRetroTriggerContext,
  type PrdRetroTriggerOutcome,
  type RetroProvider,
  type RetroReport,
  type RunRetroReportDependencies,
  type RunRetroReportOptions,
} from './application/learning/retro-service.js';
export { reconcileDistillationSources, submitLearningCorrection,
  type ReconcileDistillationOptions, type DistillationReconciliation } from './application/learning/intake.js';
export { LearningWorker, learningDirectory, queryLearningState, queryProposalValidationReceipt, submitDistillation,
  type LearningJob, type LearningState, type LearningWorkerOptions, type LearningWorkerResult } from './application/learning/worker.js';
export type { LearningCandidate, AnalysisAttempt } from './application/learning/candidate-store.js';
export { proposalValidationReceiptSchema, proposalValidationArtifactSchema } from './application/learning/proposal-validation.js';
export { validateLearningCandidate, type LearningValidationResult, type LearningValidationChecker,
  type LearningValidationDependencies, type LearningValidationCommitSnapshot } from './application/learning/validation.js';
export { validateConfiguredLearningCandidate, validationConfigurationSchema, type ValidationConfiguration,
  type ValidationRuntimeOptions, type ValidationProviderBinding } from './application/learning/validation-runtime.js';
export type { KnowledgeSourceReadGrant } from './application/learning/source-read-grant.js';
export { KnowledgeContextProvider, knowledgeConfigurationSchema, prepareConfiguredKnowledge, publishConfiguredKnowledge,
  reconcileConfiguredKnowledge, type KnowledgeConfiguration, type KnowledgeRuntimeOptions } from './application/learning/knowledge-runtime.js';
export { reclaimWorkspaces, type ReclaimWorkspacesOptions, type WorkspaceReclamationReport } from './application/workflows/workspace-gc.js';
export { loadReclamationConfig, type ReclamationConfig } from './infrastructure/config/manager.js';
export {
  DEFAULT_STALE_DAYS,
  evaluateBacklogTriage,
  type BacklogTriageAction,
  type BacklogTriageCategory,
  type BacklogTriageEvaluationOptions,
  type BacklogTriageFinding,
  type BacklogTriageInputItem,
  type BacklogTriageReport,
} from './domain/backlog/triage.js';
export {
  triageBacklogHealth,
  type BacklogTriageDependencies,
  type BacklogTriageNotificationMessage,
  type BacklogTriageOptions,
  type BacklogTriageRunResult,
} from './application/workflows/backlog-triage.js';
