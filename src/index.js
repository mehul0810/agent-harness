export { compactLogEvidence, retrieveLogEvidence, staticEvidenceKey, reuseStaticEvidence } from './evidence.js';
export { executeCli, formatCliResult } from './cli.js';
export { EXIT_CODES, VERSION } from './constants.js';
export { validateConfigObject, validateRunRecordObject } from './contracts.js';
export { initProject } from './init.js';
export { countWords, planContext, validateProject, validateRunFile } from './validate.js';

export { compareRuns } from "./compare.js";
export { validateContinuityCheckpoint, assessContinuityCheckpoint, readContinuityCheckpoint, readContinuityRecovery, readAnchoredJobRecovery, assessContextBudget } from './continuity.js';
export { validateRoutingContract } from './routing-contract.js';
export { assessRunRequirements, diagnoseProject } from './validate.js';
export { groupDiagnostics } from './diagnostics.js';
