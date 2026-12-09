import assert from "node:assert/strict";
import test from "node:test";
import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { PRIOR_STAGE_ARTIFACT_MAX_CHARS, advisoryPolicyAnalysisIsFinding, buildStageExecutionOutput, buildStagePrompt, normalizeStageArtifact, reviewEvidenceGapIsFinding, selectCompiledBriefForPrompt } from "./prompts.js";

test("runtime-appended history does not collapse an unsectioned current packet to a tiny preamble", () => {
  const ids=['synthetic-child-one','synthetic-child-two','synthetic-child-three','synthetic-child-four'];
  const current='Current read-only diagnostic evidence.\n'+ids.map(id=>JSON.stringify({id,status:'blocked',assignment:'synthetic-assignment',liveLease:false,detail:'Bounded current evidence. '.repeat(10)})).join('\n');
  const combined=current+'\n\nRecovery source evidence (read-only; no permissions or acceptance implied):\n'+'Historical diagnosis. '.repeat(200);
  assert.ok(current.length<2500 && combined.length>2800);
  const selected=selectCompiledBriefForPrompt(combined,2800,'supervision');
  for(const id of ids)assert.ok(selected.includes(id),`Current case ${id} survives the real combined runtime input`);
  assert.ok(selected.length<=2800);
  assert.match(selected,/completeness=truncated/u);
  assert.match(selected,/omittedChars=/u,'The remaining omitted history is explicitly disclosed');
  assert.equal(selected.includes('Historical diagnosis. '.repeat(150)),false,'Do not expand the prompt budget to include all history');
});

test("all recent command packets retain exact acceptance references across a command batch", () => {
  const packets = Array.from({ length: 7 }, (_, index) => ({ agentId: "test", actionType: "command_evidence_packet", summary: JSON.stringify([{ artifactUri: `db://command/${index}`, acceptanceReference: { observedAt: `2026-01-01T00:00:0${index}.123Z`, contentHash: `hash-${index}` } }]) }));
  const prompt = buildStagePrompt({ runId: "run", taskId: "task", workflowId: "test", workflowTask: "test", stageId: "fix", stageGoal: "test", agentId: "test", agentName: "test", agentPrompt: "test", compiledBrief: "", projectConfig: projectConfigSchema.parse({ project: { name: "test", autonomy: 2 } }), priorReceipts: packets, priorStageArtifacts: [] });
  const section = prompt.split("Command evidence (")[1].split("Replay ancestor evidence")[0];
  for (const packet of packets) assert.ok(section.includes(packet.summary), "Every batch result must reach the provider intact, not only the final command");
});

const project = projectConfigSchema.parse({ project: { name: "portable-project" } });

test('workers see executable commands separately from controller enrollment capabilities and pending delivery',()=>{
 const configured=projectConfigSchema.parse({...project,actions:{allowed_commands:['npm *','npm run test','npm run agentflow -- environments *','npm run agentflow -- repair-checkpoint *']}});
 const prompt=buildStagePrompt({runId:'run',taskId:'task',projectConfig:configured,workflowId:'feature',workflowTask:'Build and deploy an application',stageId:'implement',agentId:'implementation-agent',agentName:'Implementer',agentPrompt:'Implement',stageGoal:'Implement source',compiledBrief:'',priorReceipts:[],executionPipeline:{required:true,sourceChanges:true}});
 assert.match(prompt,/Allowed worker commands: npm \* \| npm run test/);
 assert.ok(!prompt.includes('npm run agentflow -- environments *'));
 assert.ok(!prompt.includes('npm run agentflow -- repair-checkpoint *'));
 assert.match(prompt,/Controller commands are runtime-owned and excluded even by broad command wildcards/);
 assert.match(prompt,/native interaction, screenshots and UI acceptance as explicit pending downstream obligations/);
 assert.match(prompt,/planning them does not grant execution authority/);
});

test('prepared candidate verification plans survive large prior artifacts without borrowing another environment catalog',()=>{
 const focused='node --test tests/widget.test.js',broad='python3 -m unittest discover -s tests -p test_*.py -v';
 const configured=projectConfigSchema.parse({project:{name:'Synthetic desktop'},execution:{environments:{default_profile:'python-catalog',profiles:{
  'python-catalog':{kind:'native',platform:'linux/amd64',source_paths:['src'],readiness:[{argv:['node','--version']}],verification:[{commands:[broad],format:'unittest'}]},
  'selected-widget':{kind:'native',platform:'darwin/arm64',source_paths:['src','tests'],readiness:[{argv:['node','--version']}],verification:[{commands:[focused],format:'node-test',expected_tests:4}]}
 }}}});
 const candidate={phase:'candidate',runId:'run',commit:'a'.repeat(40),sourceHash:'b'.repeat(64),recipeHash:'c'.repeat(64),environmentProfile:'selected-widget',files:['src/widget.ts','tests/widget.test.js']};
 const input={runId:'run',taskId:'task',workflowId:'feature',workflowTask:'Add a widget and deploy it',stageId:'verify',stageGoal:'Verify the source phase',agentId:'auto-test-runner',agentName:'Verifier',agentPrompt:'Verify',compiledBrief:'',projectConfig:configured,executionPipeline:{required:true,sourceChanges:true},stagePattern:{type:'verifier',requiresVerifier:false,promotionGate:'evaluation',stopConditions:[]},priorReceipts:[],priorStageArtifacts:[{stageId:'test',agentId:'test-engineer',summary:'Test candidate',artifact:{largeEvidence:'x'.repeat(10000),repairCheckpoint:candidate}}]};
 const before=JSON.stringify(input),prompt=buildStagePrompt(input),plan=prompt.split('Runtime candidate verification plan (')[1].split('Compiled project/workflow brief:')[0];
 assert.ok(plan.includes(focused));assert.ok(!plan.includes(broad));assert.ok(plan.includes(candidate.commit));assert.match(plan,/"selectedProfile":"selected-widget"/);assert.match(plan,/"platform":"darwin\/arm64"/);assert.match(plan,/"expectedTests":4/);assert.match(plan,/"requiredChecksComplete":true/);assert.match(plan,/"grantsExecutionAuthority":false/);assert.match(plan,/pending downstream obligations/);assert.equal(JSON.stringify(input),before);
 assert.ok(!buildStagePrompt({...input,executionPipeline:undefined}).includes('Runtime candidate verification plan ('));
 assert.ok(!buildStagePrompt({...input,priorStageArtifacts:[{...input.priorStageArtifacts[0],artifact:{repairCheckpoint:{...candidate,runId:'foreign-run'}}}]}).includes('Runtime candidate verification plan ('));
 const requiredFull=structuredClone(input);requiredFull.projectConfig.execution.environments!.profiles['selected-widget']!.verification=[{commands:[broad],format:'unittest',minimum_tests:1}];
 assert.ok(buildStagePrompt(requiredFull).split('Runtime candidate verification plan (')[1].includes(broad),'An explicitly declared full suite is retained literally');
 const scoped=structuredClone(input);scoped.projectConfig.execution.environments!.profiles['selected-widget']!.verification=[{commands:['node --test *','npm test'],format:'node-test',minimum_tests:1}];
 const selectedPlan=buildStagePrompt({...scoped,requiredVerificationCommands:[focused]}).split('Runtime candidate verification plan (')[1].split('Compiled project/workflow brief:')[0];
 assert.ok(selectedPlan.includes(focused));assert.ok(!selectedPlan.includes('"command":"node --test *"'));assert.ok(!selectedPlan.includes('"command":"npm test"'));assert.match(selectedPlan,/"requiredChecksComplete":true/);
 const invalidPlan=buildStagePrompt({...scoped,requiredVerificationCommands:['unmatched check']}).split('Runtime candidate verification plan (')[1];assert.match(invalidPlan,/"requiredChecksComplete":false/);
 assert.match(prompt,/return that exact command here so the runtime can prepare its bounded policy-change approval/);
 assert.match(prompt,/Explicitly blocked commands and unsafe shell syntax remain forbidden/);
});

test('bounded structured recovery suggestions survive portable normalization without becoming actions or authority',()=>{
 const paths=['src/main.ts','tests/main.test.ts'],influence={used:[{childRunId:'synthetic-child',effect:'confirmed-plan' as const,reason:'Current source confirms the observed repair boundary.'}],noInfluenceReason:''};
 const input={runId:'run',taskId:'task',projectConfig:project,workflowId:'agent-task-queue-partner',workflowTask:'Discover scope',stageId:'specialist-task',agentId:'queue-partner',agentName:'Partner',agentPrompt:'Read only',stageGoal:'Discover',compiledBrief:'',priorReceipts:[]};
 const before=JSON.stringify(project),parsed=normalizeStageArtifact({outcome:'blocked',blockedReason:'Missing exact current permission',proposedSourcePaths:paths,memoryInfluence:influence});
 const output=buildStageExecutionOutput(input,parsed,{});
 assert.deepEqual(output.artifact.proposedSourcePaths,paths);assert.deepEqual(output.artifact.memoryInfluence,influence);
 assert.equal(output.outcome,'blocked');assert.deepEqual(output.requestedCommands,[]);assert.deepEqual(output.requestedFileWrites,[]);
 assert.equal(JSON.stringify(project),before);assert.equal(output.artifact.acceptanceContract,undefined);
 assert.match(buildStagePrompt(input),/top-level field: the runtime stores it in the artifact/);
 assert.match(buildStagePrompt(input),/suggestion, not permission/);
 assert.deepEqual(normalizeStageArtifact({proposedSourcePaths:['src/main.ts','src/main.ts']}).proposedSourcePaths,['src/main.ts']);
});

test('malformed or narrative-only scope/influence is never upgraded into structured recovery evidence',()=>{
 for(const paths of ['src/main.ts',[null],[''],['/outside.ts'],['C:/outside.ts'],['..\\outside.ts'],['src/../outside.ts'],['src/*.ts'],['src//a.ts'],[' src/a.ts'],['src/a\n.ts'],['x'.repeat(501)],Array(41).fill('src/a.ts')])
  assert.equal(normalizeStageArtifact({proposedSourcePaths:paths} as any).proposedSourcePaths,undefined);
 const narrative=normalizeStageArtifact({findings:['artifact.proposedSourcePaths: ["src/main.ts"]','artifact.memoryInfluence: {"used":[]}']});
 assert.equal(narrative.proposedSourcePaths,undefined);assert.equal(narrative.memoryInfluence,undefined);
 for(const memoryInfluence of [null,{}, {used:[],noInfluenceReason:''},{used:Array(13).fill({childRunId:'x',effect:'rejected',reason:'x'}),noInfluenceReason:''},
  {used:[{childRunId:'x',effect:'grant-permission',reason:'x'}],noInfluenceReason:''},{used:[{childRunId:'x',effect:'rejected',reason:''}],noInfluenceReason:''}])
  assert.equal(normalizeStageArtifact({memoryInfluence} as any).memoryInfluence,undefined);
 assert.deepEqual(normalizeStageArtifact({memoryInfluence:{used:[],noInfluenceReason:'No comparison informed this plan.'}}).memoryInfluence,{used:[],noInfluenceReason:'No comparison informed this plan.'});
});

test("bounded conversation retains the latest question and queue evidence and returns a complete answer", () => {
  const brief = JSON.stringify({ history: "h".repeat(24000), message: "m".repeat(3900) + "LAST_QUESTION" }) + "\n" + JSON.stringify({ evidence: "e".repeat(17500), lastFamily: "LAST_FAMILY" });
  const input = { runId: "run", taskId: "task", projectConfig: project, workflowId: "server-conversation", workflowTask: "Answer", stageId: "respond", agentId: "queue-partner", agentName: "Queue Partner", agentPrompt: "Read only", stageGoal: "Answer", compiledBrief: brief, priorReceipts: [] };
  const prompt = buildStagePrompt(input);
  assert.ok(prompt.includes(brief));
  assert.match(prompt, /complete user-facing plain-text answer/u);
  assert.match(prompt, /not execution or acceptance/u);
  const ordinary = buildStagePrompt({ ...input, workflowId: "build-feature" });
  assert.match(ordinary, /one or two sentences describing the stage result/u);
  assert.ok(!ordinary.includes("LAST_FAMILY"));
});

test("patch generation receives absolute line coordinates and strict hunk rules", () => {
  const prompt = buildStagePrompt({ runId: "run", taskId: "task", projectConfig: project, workflowId: "build-feature", workflowTask: "Edit source", stageId: "implement", agentId: "test", agentName: "Test", agentPrompt: "Edit", stageGoal: "Implement", compiledBrief: "", priorReceipts: [], fileReads: [{ path: "src/example.ts#L40-L41", content: "first\nsecond", truncated: false, sha256: "a".repeat(64) }] });
  assert.ok(prompt.includes("40|first\n41|second"));
  assert.ok(prompt.includes("ascending original-file line order"));
  assert.ok(prompt.includes("old count = context + removals; new count = context + additions"));
});

test("terminal acceptance responsibilities follow the actual remaining task graph", () => {
  const input = { runId: "run", taskId: "task", projectConfig: project, workflowId: "debug-failure", workflowTask: "Narrow receipt repair", stageId: "verify", agentId: "test", agentName: "Test", agentPrompt: "Verify", stageGoal: "Hand off", compiledBrief: "", priorReceipts: [], acceptanceContract: { version: 1 as const, contractId: "contract", projectId: "project", originRunId: "run", taskHash: "task", subjectHash: "source", deliverables: [] } };
  assert.match(buildStagePrompt({ ...input, remainingStageIds: [] }), /No remaining workflow stages/u);
  assert.match(buildStagePrompt({ ...input, remainingStageIds: [] }), /Do not invent downstream packaging or supervision stages/u);
  assert.doesNotMatch(buildStagePrompt({ ...input, remainingStageIds: ["package"] }), /No remaining workflow stages/u);
  assert.doesNotMatch(buildStagePrompt(input), /No remaining workflow stages/u);
});

test("nonterminal verification explains verified status without granting terminal acceptance", () => {
  const input = { runId: "run", taskId: "task", projectConfig: project, workflowId: "build-feature", workflowTask: "Verify delivery", stageId: "verify", agentId: "test", agentName: "Test", agentPrompt: "Verify", stageGoal: "Verify", compiledBrief: "", priorReceipts: [], remainingStageIds: ["document", "package"], acceptanceContract: { version: 1 as const, contractId: "contract", projectId: "project", originRunId: "run", taskHash: "task", subjectHash: "source", deliverables: [] } };
  const prompt = buildStagePrompt(input);
  assert.match(prompt, /verification, packaging and supervision require verified/u);
  assert.match(prompt, /Verified at a nonterminal verification stage does not claim terminal acceptance/u);
  assert.match(prompt, /Keep packaging\/supervision receipts absent until actually assessed/u);
  assert.match(prompt, /Missing or failed evidence must remain blocking/u);
  assert.doesNotMatch(prompt, /No remaining workflow stages/u);
  assert.doesNotMatch(buildStagePrompt({ ...input, acceptanceContract: undefined }), /Deliverable status is assessed at the current gate/u);
});

test("project workers consume supplied workflow evidence instead of invoking control-plane CLI", () => {
  const prompt = buildStagePrompt({ runId: "run", taskId: "task", projectConfig: project, workflowId: "build-feature", workflowTask: "Package", stageId: "package", agentId: "test", agentName: "Test", agentPrompt: "Package", stageGoal: "Package", compiledBrief: "", priorReceipts: [] });
  assert.match(prompt, /must not request Agent Workflow control-plane commands/u);
  assert.match(prompt, /cannot run from a target project's cwd/u);
  assert.match(prompt, /report the exact missing artifact or run-state evidence as blocked/u);
  assert.doesNotMatch(prompt, /For an exact stored artifact use npm run agentflow/u);
  assert.match(prompt, /do not use node -e, inline scripts, raw SQL, direct storage-module imports/u);
  assert.match(prompt, /database migration/u);
  assert.match(prompt, /Stored diagnostic evidence is not new execution/u);
});

test("successful action receipts tell a project worker to close instead of looping", () => {
  const prompt = buildStagePrompt({
    runId: "run",
    taskId: "task",
    projectConfig: project,
    workflowId: "build-feature",
    workflowTask: "Implement and verify",
    stageId: "implement",
    agentId: "test",
    agentName: "Test",
    agentPrompt: "Implement",
    stageGoal: "Finish",
    compiledBrief: "",
    priorReceipts: [
      { agentId: "test", actionType: "file_write", summary: "Patched the requested source." },
      { agentId: "test", actionType: "local_command", summary: "Tests exited with 0." }
    ]
  });
  assert.match(prompt, /already-consumed action evidence/u);
  assert.match(prompt, /return outcome completed with empty requested action arrays/u);
  assert.match(prompt, /Do not repeat the same write or command/u);
  assert.match(prompt, /invent another adjacent enhancement/u);
});

test("runtime acceptance requirements and proposals survive prompt and output transport", () => {
  const contract = { version: 1 as const, contractId: "contract-1", projectId: "project-1", originRunId: "run-1", taskHash: "task-hash", subjectHash: "subject-hash", deliverables: [] };
  const input = { runId: "run-1", taskId: "task-1", projectConfig: project, workflowId: "build-feature", workflowTask: "Deliver", stageId: "verify", agentId: "test-engineer", agentName: "Test", agentPrompt: "Verify", stageGoal: "Verify", compiledBrief: "", priorReceipts: [], acceptanceContract: contract };
  assert.ok(buildStagePrompt(input).includes(JSON.stringify(contract)));
  const parsed = normalizeStageArtifact({ outcome: "completed", acceptanceContract: contract });
  assert.deepEqual(buildStageExecutionOutput(input, parsed, {}).artifact.acceptanceContract, contract);
  // Transport must not manufacture an evidence proposal from the enrolled input.
  assert.equal(buildStageExecutionOutput(input, normalizeStageArtifact({ outcome: "completed" }), {}).artifact.acceptanceContract, undefined);
});

test("downstream stages receive immutable prior stage artifacts, not receipt summaries alone", () => {
  const prompt = buildStagePrompt({
    runId: "run-1",
    taskId: "task-2",
    projectConfig: project,
    workflowId: "build-feature",
    workflowTask: "Implement and verify the requested change.",
    stageId: "implement",
    agentId: "implementation-agent",
    agentName: "Implementation Agent",
    agentPrompt: "Implement narrowly.",
    stageGoal: "Apply the approved plan locally.",
    compiledBrief: "Immutable compiled project context.",
    priorReceipts: [
      { agentId: "technical-architect", actionType: "stage_completed", summary: "Plan ready." },
      { agentId: "workflow-orchestrator", actionType: "command_evidence_packet", summary: JSON.stringify({ stdoutTail: "x".repeat(500) + "FINAL_TEST_TOTALS_AND_CLEANUP", exitCode: 0 }) }
    ],
    priorStageArtifacts: [{
      stageId: "plan",
      agentId: "technical-architect",
      summary: "Plan ready.",
      artifact: { findings: ["Edit packages/runtime.ts"], nextAction: "Implement the bounded change." }
    }]
  });

  assert.match(prompt, /Immutable compiled project context/u);
  assert.match(prompt, /FINAL_TEST_TOTALS_AND_CLEANUP/u);
  assert.match(prompt, /Prior stage artifacts \(authoritative outputs from this run\)/u);
  assert.match(prompt, /Edit packages\/runtime\.ts/u);
  assert.match(prompt, /outcome: completed when the stage goal was achieved/u);
  assert.match(prompt, /PINNED KEYWORD CONTRACT: BUILD means create, verify, package, and deliver a usable product/u);
  assert.match(prompt, /provider sandbox is intentionally read-only and is never itself a blocker/u);
  assert.match(prompt, /evidence gaps do not block the review itself/u);
  assert.match(prompt, /Distinguish implementing a consent gate from exercising the gated authority/u);
  assert.match(prompt, /authenticated text or voice channel/u);
});

test("stage prompt allows local implementation of a financial consent gate without granting purchase authority", () => {
  const prompt = buildStagePrompt({
    runId: "run-consent",
    taskId: "task-consent",
    projectConfig: project,
    workflowId: "build-feature",
    workflowTask: "Make the assistant able to request more provider credits by asking me first.",
    stageId: "implement",
    agentId: "implementation-agent",
    agentName: "Implementation Agent",
    agentPrompt: "Implement narrowly.",
    stageGoal: "Implement and test the approval-gated request flow.",
    compiledBrief: "The project has an authenticated text and voice request channel.",
    priorReceipts: []
  });

  assert.match(prompt, /authorizes policy-allowed local implementation and tests of that gate/u);
  assert.match(prompt, /does not authorize the eventual external action/u);
  assert.match(prompt, /amount or bounded scope/u);
  assert.match(prompt, /require a new decision when material terms change/u);
});

test("review evidence gaps become findings while real authority blockers remain blocked", () => {
  const reviewInput = {
    runId: "run-1",
    taskId: "task-1",
    projectConfig: project,
    workflowId: "review-pr",
    workflowTask: "Review the implementation.",
    stageId: "specialist-review",
    agentId: "ux-reviewer",
    agentName: "UX Reviewer",
    agentPrompt: "Review the product.",
    stageGoal: "Report prioritized findings.",
    compiledBrief: "Project evidence.",
    priorReceipts: []
  };
  const evidenceGap = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "Missing implementation evidence for exact recovery and draft retention.",
    summary: "Production acceptance remains unproven.",
    findings: ["Exact recovery proof is absent."],
    nextAction: "Add a focused recovery test.",
    requestedCommands: [],
    requestedFileWrites: []
  });
  assert.equal(reviewEvidenceGapIsFinding(reviewInput, evidenceGap), true);
  const output = buildStageExecutionOutput(reviewInput, evidenceGap, { provider: "test" });
  assert.equal(output.outcome, "completed");
  assert.equal(output.blockedReason, undefined);
  assert.equal(output.artifact.evidenceGapReclassifiedAsFinding, true);

  const authorityBlocker = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "Deployment approval is required and unavailable.",
    summary: "Cannot inspect the protected deployment.",
    findings: [],
    nextAction: "Request approval.",
    requestedCommands: [],
    requestedFileWrites: []
  });
  assert.equal(reviewEvidenceGapIsFinding(reviewInput, authorityBlocker), false);

  const missingDesignSystem = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "No specific platform guidance or design system has been provided for review.",
    summary: "The UX review cannot proceed without a design system.",
    findings: ["Use the repository standards registry as the baseline."],
    nextAction: "Review against the registered platform standards.",
    requestedCommands: [],
    requestedFileWrites: []
  });
  assert.equal(reviewEvidenceGapIsFinding(reviewInput, missingDesignSystem), true);
});

test("provider smoke policy analysis completes instead of inventing an approval blocker", () => {
  const analysisInput = {
    runId: "run-policy",
    taskId: "task-policy",
    projectConfig: project,
    workflowId: "provider-smoke",
    workflowTask: "Define when provider fallback preserves a valid result and when the run remains blocked.",
    stageId: "contract",
    agentId: "task-triager",
    agentName: "Task Triage",
    agentPrompt: "Return the requested decision.",
    stageGoal: "Verify provider contract compliance by returning concise structured output.",
    compiledBrief: "Project policy evidence.",
    priorReceipts: []
  };
  const parsed = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "Defining provider fallback criteria involves policy decision-making that cannot be automated without additional context or approval.",
    summary: "The policy decision cannot be automated.",
    findings: ["Fallback needs evidence boundaries."],
    nextAction: "Review the policy.",
    requestedCommands: [],
    requestedFileWrites: []
  });
  assert.equal(advisoryPolicyAnalysisIsFinding(analysisInput, parsed), true);
  const output = buildStageExecutionOutput(analysisInput, parsed, { provider: "local" });
  assert.equal(output.outcome, "completed");
  assert.equal(output.blockedReason, undefined);
  assert.equal(output.artifact.evidenceGapReclassifiedAsFinding, true);
});

test("provider smoke retains concrete external approval blockers", () => {
  const input = {
    runId: "run-policy",
    taskId: "task-policy",
    projectConfig: project,
    workflowId: "provider-smoke",
    workflowTask: "Define the production fallback result.",
    stageId: "contract",
    agentId: "task-triager",
    agentName: "Task Triage",
    agentPrompt: "Return the requested decision.",
    stageGoal: "Verify provider contract compliance.",
    compiledBrief: "Project policy evidence.",
    priorReceipts: []
  };
  const parsed = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "Production deployment approval is required to inspect the protected resource.",
    summary: "The protected resource is unavailable.",
    findings: [],
    nextAction: "Request production approval.",
    requestedCommands: [],
    requestedFileWrites: []
  });
  assert.equal(advisoryPolicyAnalysisIsFinding(input, parsed), false);
});

test("stage prompt reserves a bounded section for named commit evidence", () => {
  const compiledBrief = [
    "# Compiled Agent Workflow Brief",
    "Task: review commit deadbee",
    "## Action Policy",
    "policy ".repeat(500),
    "## Project Context",
    "project ".repeat(1800),
    "## Indexed Source Summaries",
    "summary ".repeat(800),
    "## Exact Source Evidence",
    "### git-commit/deadbee.patch",
    "Evidence metadata: kind=named_commit; completeness=truncated; includedChars=8000; originalChars=12000; omittedChars=4000",
    "NAMED_COMMIT_SENTINEL\n" + "diff --git a/a.ts b/a.ts\n".repeat(300),
    "## Agent Instructions",
    "tail that should not displace exact evidence"
  ].join("\n");
  const prompt = buildStagePrompt({
    runId: "run-commit",
    taskId: "task-commit",
    projectConfig: project,
    workflowId: "review-pr",
    workflowTask: "Review deadbee.",
    stageId: "review",
    agentId: "technical-architect",
    agentName: "Technical Architect",
    agentPrompt: "Review the named commit.",
    stageGoal: "Review exact evidence.",
    compiledBrief,
    priorReceipts: []
  });

  assert.match(prompt, /strategy=section-budgeted; completeness=truncated/u);
  assert.match(prompt, /git-commit\/deadbee\.patch/u);
  assert.match(prompt, /NAMED_COMMIT_SENTINEL/u);
  assert.match(prompt, /Selection metadata: completeness=truncated/u);
  assert.ok(prompt.indexOf("NAMED_COMMIT_SENTINEL") < prompt.indexOf("Project Context"));
});

test("blocked implementation and verification shapes resolve as blocked", () => {
  const implementation = normalizeStageArtifact({
    summary: "Implementation is blocked by missing authoritative inputs. No changes were applied, and no tests were run.",
    findings: [],
    nextAction: "Supply context.",
    requestedCommands: [],
    requestedFileWrites: []
  });
  const verification = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "Implementation made no changes, so verification cannot proceed.",
    summary: "Verification is blocked and no tests ran.",
    findings: [],
    nextAction: "Return to implementation.",
    requestedCommands: [],
    requestedFileWrites: []
  });

  assert.equal(implementation.outcome, "blocked");
  assert.match(implementation.blockedReason, /missing authoritative inputs/u);
  assert.equal(verification.outcome, "blocked");
  assert.match(verification.blockedReason, /cannot proceed/u);
});

test("actionable blocked output continues through the governed action runner", () => {
  const result = normalizeStageArtifact({
    outcome: "blocked",
    blockedReason: "The analysis stage cannot install the prepared regression.",
    summary: "A regression is ready to run.",
    findings: [],
    nextAction: "Write and run the regression.",
    requestedCommands: ["npm test"],
    requestedFileWrites: [{ path: "tests/regression.test.ts", content: "export {};\n" }]
  });

  assert.equal(result.outcome, "completed");
  assert.equal(result.blockedReason, "");
  assert.deepEqual(result.requestedCommands, ["npm test"]);
  assert.equal(result.requestedFileWrites.length, 1);
});

test("normalizes a hash-pinned surgical patch without requiring full file content", () => {
  const result = normalizeStageArtifact({
    outcome: "completed",
    requestedFileWrites: [{ path: "src/large.ts", content: null, patch: "@@ -1 +1 @@\n-old\n+new\n", expectedHash: "a".repeat(64) }]
  });
  assert.equal(result.requestedFileWrites.length, 1);
  assert.equal(result.requestedFileWrites[0].content, null);
  assert.match(result.requestedFileWrites[0].patch ?? "", /^@@/u);
});

test("rejects ambiguous write requests containing both content and a patch", () => {
  const result = normalizeStageArtifact({
    outcome: "completed",
    requestedFileWrites: [{ path: "src/large.ts", content: "replacement", patch: "@@ -1 +1 @@\n-old\n+new\n", expectedHash: "a".repeat(64) }]
  });
  assert.equal(result.requestedFileWrites.length, 0);
});

test("stage prompts distinguish historical failure language from a current blocker", () => {
  const prompt = buildStagePrompt({
    runId: "run-final",
    taskId: "task-final",
    projectConfig: project,
    workflowId: "review-pr",
    workflowTask: "Finalize the review.",
    stageId: "final-review",
    agentId: "pr-preparer",
    agentName: "PR Preparer",
    agentPrompt: "Summarize actionable findings.",
    stageGoal: "Produce the final review.",
    compiledBrief: "Project-specific source and diff evidence.",
    priorReceipts: [{ agentId: "reviewer", actionType: "stage_completed", summary: "Delegation failed, so the review continued locally." }],
    priorStageArtifacts: [{ stageId: "review", agentId: "reviewer", summary: "Review completed.", artifact: { outcome: "completed", findings: ["Concrete issue"] } }]
  });
  assert.match(prompt, /historical evidence/u);
  assert.match(prompt, /do not make the current stage blocked/u);
  assert.match(prompt, /Do not claim project context is missing/u);
});

test("empty action placeholders cannot turn a blocked stage into completed work", () => {
  const result = normalizeStageArtifact({ outcome: "blocked", blockedReason: "Authority is missing.", requestedCommands: ["  "], requestedFileWrites: [{ path: "", content: "" }] });
  assert.equal(result.outcome, "blocked");
  assert.equal(result.requestedCommands.length, 0);
  assert.equal(result.requestedFileWrites.length, 0);
});

test("an implement stage receives the architecture plan whole rather than a 1800-character fragment", () => {
  const steps = Array.from({ length: 60 }, (_, index) => `Step ${index}: edit apps/Native/module_${index}.py and cover it in tests/test_module_${index}.py`);
  const artifact = { plan: steps, finalStep: "FINAL-STEP-MARKER" };
  assert.ok(JSON.stringify(artifact).length > 4000 && JSON.stringify(artifact).length < PRIOR_STAGE_ARTIFACT_MAX_CHARS);
  const prompt = buildStagePrompt({ runId: "run", taskId: "task", workflowId: "dynamic-feature-delivery-x", workflowTask: "Implement", stageId: "implement", stageGoal: "Implement the plan", agentId: "implementation-agent", agentName: "Implementer", agentPrompt: "Implement", compiledBrief: "", projectConfig: projectConfigSchema.parse({ project: { name: "test", autonomy: 3 } }), priorReceipts: [], priorStageArtifacts: [{ stageId: "architecture", agentId: "technical-architect", summary: "Architecture defined", artifact }] });
  assert.ok(prompt.includes("FINAL-STEP-MARKER"));
  assert.ok(!prompt.includes("...[truncated"));
  const oversized = buildStagePrompt({ runId: "run", taskId: "task", workflowId: "w", workflowTask: "t", stageId: "implement", stageGoal: "g", agentId: "a", agentName: "a", agentPrompt: "p", compiledBrief: "", projectConfig: projectConfigSchema.parse({ project: { name: "test", autonomy: 3 } }), priorReceipts: [], priorStageArtifacts: [{ stageId: "architecture", agentId: "technical-architect", summary: "s", artifact: { blob: "x".repeat(PRIOR_STAGE_ARTIFACT_MAX_CHARS * 2) } }] });
  assert.match(oversized, /\.\.\.\[truncated \d+ chars\]/u, "artifacts stay bounded");
});

test("an implement stage sees its required checks even when a long brief drops the appended section", () => {
  const project = projectConfigSchema.parse({ project: { name: "Synthetic service" } });
  const appended = "\n## Required literal candidate verification\n- npm test\n";
  const compiledBrief = "# Brief\n\n## Exact Source Evidence\n" + "x".repeat(60_000) + appended;
  const input = { runId: "run", taskId: "task", workflowId: "feature", workflowTask: "Add a check", stageId: "implement", stageGoal: "Implement it",
    agentId: "implementation-agent", agentName: "Implementer", agentPrompt: "Implement", compiledBrief, projectConfig: project,
    executionPipeline: { required: true, sourceChanges: true }, requiredVerificationCommands: ["npm test", "npm test", "npm run typecheck"],
    stagePattern: { type: "executor" as const, requiresVerifier: false, promotionGate: "evaluation" as const, stopConditions: [] },
    priorReceipts: [], priorStageArtifacts: [] };
  assert.ok(!selectCompiledBriefForPrompt(compiledBrief, 6000, "implement").includes("Required literal candidate verification"));
  const section = buildStagePrompt(input).split("Required verification for this run's source scope")[1]?.split("Compiled project/workflow brief:")[0] ?? "";
  assert.equal(section.match(/^- npm test$/gmu)?.length, 1);
  assert.match(section, /^- npm run typecheck$/mu);
  assert.match(section, /after your last file change/u);
  assert.match(section, /narrower, substitute or earlier run does not count/u);
  assert.ok(!buildStagePrompt({ ...input, requiredVerificationCommands: [] }).includes("Required verification for this run's source scope"));
  assert.ok(!buildStagePrompt({ ...input, executionPipeline: { required: true, sourceChanges: false } }).includes("Required verification for this run's source scope"));
  assert.ok(!buildStagePrompt({ ...input, stagePattern: { ...input.stagePattern, type: "verifier" as const } }).includes("Required verification for this run's source scope"));
  assert.ok(!section.includes("Owner-declared exception"), "No recipe means no exception");
  const focused = buildStagePrompt({ ...input, focusedRecipeChecks: [{ paths: ["src/feature.py", "tests/test_feature.py"], commands: ["npm run test:feature"] }] })
    .split("Required verification for this run's source scope")[1]?.split("Compiled project/workflow brief:")[0] ?? "";
  assert.match(focused, /Owner-declared exception/u);
  assert.match(focused, /^- files: src\/feature\.py, tests\/test_feature\.py; checks: npm run test:feature$/mu);
  assert.match(focused, /If any written file is outside them, the full list above applies/u);
});
