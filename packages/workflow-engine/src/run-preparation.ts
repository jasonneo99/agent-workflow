import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {ProjectConfig} from '../../agent-registry/src/schemas.js';
import {assertFilePathAllowed} from '../../local-tools/src/file-writer.js';
import {assertCommandAllowed,executeAllowedCommand} from '../../local-tools/src/command-executor.js';
import {assertWorkerCommand} from '../../local-tools/src/controller-commands.js';
import {assertRepairCommitEnabled} from '../../run-environments/src/repair-checkpoint.js';
import {pipelineEnvironmentPlans,prepareRunWorkspace,type RunWorkspace} from '../../run-environments/src/workspace.js';
import {acquireWorkIntent,renewWorkIntent,releaseWorkIntent,withClient,type ClaimedWorkflowTask} from '../../storage/src/postgres.js';
import {validProjectArtifactPath,type RunPipelineContract} from '../../run-environments/src/pipeline.js';
import {prepareRunEnvironment,selectEnvironment,type EnvironmentPlan,type EnvironmentEvidence,type EnvironmentContext} from '../../run-environments/src/index.js';
import {verificationCommandMatches} from '../../run-environments/src/evidence.js';

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
/** Explicit authoring requirements are checked against effective policy, never inferred from prose. */
export function assertStageWriteAdmission(task:Pick<ClaimedWorkflowTask,'stagePattern'|'executionWritePaths'>,project:ProjectConfig):void {
 const pattern=task.stagePattern as Record<string,unknown>|null;
 if(!pattern||pattern.requires_source_writes!==true)return;
 if(!['executor','react','reflexive'].includes(String(pattern.type)))throw Error('Source authoring requires a write-capable stage, separate from read-only verification.');
 const grants=task.executionWritePaths;
 const paths=Array.isArray(grants)?grants:project.actions.allowed_write_paths;
 if(!paths.some(relative=>{try{assertFilePathAllowed(relative,project);return true;}catch{return false;}}))throw Error('This stage requires source authoring but has no effective authorized write path.');
}
/** Completion receipts are run bookkeeping, not buildable source: no environment
 * profile builds or tests them, so they need no environment binding. Project
 * write policy (allowed and blocked paths) still applies to them. */
export const RUN_RECEIPT_DIRECTORY='.agent-workflow/receipts';
export function isRunReceiptPath(relative:string):boolean{
 const parts=relative.split('/');
 return relative.startsWith(RUN_RECEIPT_DIRECTORY+'/')&&parts.length>=3&&parts.every(part=>part!==''&&part!=='.'&&part!=='..')&&!/[\\\x00-\x1f]/u.test(relative);
}
/** Write policy first, then an environment binding for everything except run receipts. */
export function assertSourceWriteAdmission(relative:string,project:ProjectConfig,plans:readonly Pick<EnvironmentPlan,'spec'>[]):void{
 assertFilePathAllowed(relative,project);
 if(isRunReceiptPath(relative))return;
 const declared=plans.some(plan=>!plan.spec.source_exclude_paths?.some(excluded=>relative===excluded||relative.startsWith(excluded+'/'))&&[...plan.spec.source_paths,...plan.spec.dependency_paths].some(source=>relative===source||relative.startsWith(source+'/')));
 if(!declared)throw Error('A source write needs a declared environment binding: '+relative);
}
export interface PreparedTaskExecution {
 root:string;workspace?:RunWorkspace;commands:string[];
 readiness?:EnvironmentEvidence[];
 admission?:ReturnType<typeof sourcePhaseAdmission>;
 beforeWrite(relative:string,verifiedPostimageHash?:string):Promise<void>;
 assertAuthority():Promise<void>;
 release():Promise<void>;
}
/** Describes what this phase establishes; it never replaces enrolled requirements. */
export function sourcePhaseAdmission(contract?:ClaimedWorkflowTask['acceptanceContract']){return {
 scope:'source-phase' as const,attestsProductDelivery:false,grantsDeliveryAuthority:false,
 unqualifiedCapabilities:['installation','deployment','launch','native-interaction','visual-ui'],
 pendingDeliverables:contract?.deliverables.filter(item=>item.status==='pending').map(item=>({id:item.id,description:item.description,requiredGates:[...item.requiredGates],status:item.status}))??[]
};}
/** Artifact declarations narrow the current and frozen policies; they never grant source or command authority. */
export function artifactExecutionPolicy(project:ProjectConfig,contract:RunPipelineContract,current=project):ProjectConfig {
 if(contract.sourceChanges||contract.isolation!=='project-artifacts')throw Error('Expected a project-artifact contract');
 const paths=contract.artifactPaths;
 if(!paths?.length||paths.some(relative=>!validProjectArtifactPath(relative,project)||!validProjectArtifactPath(relative,current)))throw Error('Invalid project-artifact contract paths');
 return {...project,actions:{...project.actions,allowed_commands:[],allowed_write_paths:paths.filter(relative=>{
  try{assertFilePathAllowed(relative,project);assertFilePathAllowed(relative,current);return true;}catch{return false;}
 })}};
}
export async function assertPhysicalArtifactPath(root:string,relative:string):Promise<void>{
 const canonical=await fs.realpath(root);let absolute=canonical;
 for(const part of relative.split('/')){
  absolute=path.join(absolute,part);
  try{const stat=await fs.lstat(absolute);if(stat.isSymbolicLink()||await fs.realpath(absolute)!==absolute)throw Error('Project artifact path is an alias');}
  catch(error:any){if(error.code!=='ENOENT')throw error;}
 }
}
export function defaultProfileVerificationCommands(project:ProjectConfig,plans:readonly EnvironmentPlan[]):string[]{
 const name=project.execution.environments?.baseline_profile??project.execution.environments?.default_profile;
 const selected=name?plans.find(plan=>plan.profile===name):plans.length===1?plans[0]:undefined;
 return [...new Set(selected?.spec.verification.flatMap(rule=>rule.commands)??[])].filter(command=>{
  if(command.includes('*'))return false;
  try{assertWorkerCommand(command);assertCommandAllowed(command,project);return true;}catch{return false;}
 });
}
async function prepareProjectArtifacts(task:ClaimedWorkflowTask,root:string,project:ProjectConfig,assertLease:()=>Promise<void>):Promise<PreparedTaskExecution>{
 const policy=artifactExecutionPolicy(project,task.executionPipeline!);
 const scopes=policy.actions.allowed_write_paths.filter(relative=>!Array.isArray(task.executionWritePaths)||task.executionWritePaths.includes(relative));
 await assertLease();
 const intent=scopes.length?await acquireWorkIntent({projectId:task.projectId!,owner:`run-artifacts:${task.runId}:${task.taskId}`,objective:`Maintain exact project artifacts for ${task.runId}/${task.taskId}`,fileScopes:scopes,ttlSeconds:900}):undefined;
 let lost=false,released=false;
 const assertAuthority=async()=>{
  await assertLease();if(lost||released)throw Error('Project-artifact ownership was lost');
  if(intent&&!await withClient(async c=>(await c.query('select 1 from work_intents where project_id=$1 and owner=$2 and fencing_token::text=$3 and expires_at>clock_timestamp()',[intent.projectId,intent.owner,intent.fencingToken])).rowCount))throw Error('Project-artifact intent is not current');
 };
 const renewal=intent?setInterval(()=>{void renewWorkIntent({...intent,ttlSeconds:900}).then(ok=>{if(!ok)lost=true;}).catch(()=>{lost=true;});},60000):undefined;renewal?.unref();
 return {root,commands:[],assertAuthority,release:async()=>{released=true;if(renewal)clearInterval(renewal);if(intent)await releaseWorkIntent(intent);},beforeWrite:async(relative)=>{
  await assertAuthority();assertFilePathAllowed(relative,policy);
  if(!scopes.includes(relative))throw Error('Artifact path is outside the exact task grant: '+relative);
  await assertPhysicalArtifactPath(root,relative);
 }};
}
function declaredScopeRecipes(project:ProjectConfig,paths:readonly string[],context:EnvironmentContext){
 const exact=(relative:string)=>!!relative&&!path.isAbsolute(relative)&&!/^\w:/u.test(relative)&&!/[\\*?\[\]{}\x00-\x1f]/u.test(relative)&&relative.split('/').every(part=>part&&part!=='.'&&part!=='..');
 // Owner-declared runtime recipes support any declared behavioral parser. The
 // Partner's narrower automatic-recovery proposal rules remain separate.
 const recipes=(project.actions.verification_recipes??[]).filter(recipe=>
  recipe.source_paths.length>0&&recipe.source_paths.every(exact)&&[...recipe.source_paths,...recipe.test_paths].some(relative=>paths.includes(relative))
  &&recipe.test_paths.length>0&&recipe.test_paths.every(exact)
  &&recipe.output_paths.length===0&&recipe.commands.length>0&&recipe.commands.every(command=>{
   try{
    if(command.includes('*'))return false;
    assertWorkerCommand(command);assertCommandAllowed(command,project);
    const profile=selectEnvironment(project,context,command),spec=profile?project.execution.environments?.profiles[profile]:undefined;
    if(!spec?.verification.some(rule=>rule.commands.some(pattern=>verificationCommandMatches(command,pattern))))return false;
    const inputs=[...spec.source_paths,...spec.dependency_paths,...spec.fixture_paths??[]];
    return [...recipe.source_paths,...recipe.test_paths].every(relative=>!spec.source_exclude_paths?.some(excluded=>relative===excluded||relative.startsWith(excluded+'/'))
      &&inputs.some(input=>relative===input||relative.startsWith(input+'/')));
   }catch{return false;}
  }));
 return recipes;
}
export async function literalScopeVerificationCommands(root:string,project:ProjectConfig,paths:readonly string[],context:EnvironmentContext={runId:'scope-verification'}):Promise<string[]>{
 const recipes=declaredScopeRecipes(project,paths,context);
 const commands=recipes.flatMap(recipe=>recipe.commands),covered=new Set(recipes.flatMap(recipe=>[...recipe.source_paths,...recipe.test_paths]));
 for(const relative of paths){
  if(covered.has(relative))continue;
  const test=/^tests\/test_[A-Za-z0-9_]+\.py$/u.test(relative)?relative:relative.endsWith('.py')?`tests/test_${path.basename(relative)}`:null;
  if(test&&await fs.lstat(path.join(root,test)).then(stat=>stat.isFile(),()=>false))commands.push(`python3 -m unittest discover -s tests -p ${path.basename(test)} -v`);
  if(/^[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?[jt]s$/u.test(relative))commands.push(`node --import tsx --test ${relative}`);
 }
 return [...new Set(commands)].filter(command=>{try{assertWorkerCommand(command);assertCommandAllowed(command,project);return true;}catch{return false;}});
}
/** A checkpoint needs a receipt, and only a check the profile declares leaves
 * one. When every inferred check is undeclared, run the declared checks too. */
export function withReceiptCheck(project:ProjectConfig,inferred:readonly string[],declared:readonly string[],context:EnvironmentContext):string[]{
 const leavesReceipt=(command:string)=>{
  const profile=selectEnvironment(project,context,command),spec=profile?project.execution.environments?.profiles[profile]:undefined;
  return !!spec?.verification.some(rule=>rule.commands.some(pattern=>verificationCommandMatches(command,pattern)));
 };
 return !inferred.length||inferred.some(leavesReceipt)?[...inferred]:[...new Set([...inferred,...declared])];
}
/** Usable owner recipes an authoring stage may satisfy instead of the full
 * profile checks, matching coveredScopeVerificationCommands. */
export function coveringRecipeChecks(project:ProjectConfig,context:EnvironmentContext):{paths:string[];commands:string[]}[]{
 return declaredScopeRecipes(project,(project.actions.verification_recipes??[]).flatMap(recipe=>[...recipe.source_paths,...recipe.test_paths]),context)
  .map(recipe=>({paths:[...new Set([...recipe.source_paths,...recipe.test_paths])],commands:recipe.commands}));
}
/** Outside verifier and repair-commit stages a recipe narrows the required
 * checks only when declared recipes cover every changed path; Markdown notes
 * carry no behavior to check. Anything uncovered keeps the profile's checks. */
export async function coveredScopeVerificationCommands(root:string,project:ProjectConfig,paths:readonly string[],context:EnvironmentContext={runId:'scope-verification'}):Promise<string[]>{
 const changed=[...new Set(paths)].filter(relative=>!relative.endsWith('.md'));
 const covered=new Set(declaredScopeRecipes(project,changed,context).flatMap(recipe=>[...recipe.source_paths,...recipe.test_paths]));
 return changed.length&&changed.every(relative=>covered.has(relative))?literalScopeVerificationCommands(root,project,changed,context):[];
}
/** Runtime preparation owns an isolated namespace. It never borrows an old
 * run's source permissions or treats a copied checkout as historical enrollment. */
export async function prepareTaskExecution(task:ClaimedWorkflowTask,canonicalRoot:string,project:ProjectConfig,assertLease:()=>Promise<void>):Promise<PreparedTaskExecution>{
 const contract=task.executionPipeline;
 if(!contract?.required)throw Error('A required pipeline contract is missing');
 if(contract.version!==1)throw Error('This worker cannot execute the required pipeline version');
 if(!task.projectId)throw Error('Prepared execution needs the current owning project UUID');
 if(!contract.sourceChanges&&contract.isolation==='project-artifacts')return prepareProjectArtifacts(task,canonicalRoot,project,assertLease);
 if(!contract.sourceChanges)return {root:canonicalRoot,commands:[],beforeWrite:async()=>{throw Error('Read-only runs cannot write source; request a source-change workflow.');},assertAuthority:assertLease,release:async()=>{}};
 assertRepairCommitEnabled(project);
 const projectId=task.projectId,owner=`run-workspace:${task.runId}`;
 const namespace=await acquireWorkIntent({projectId,owner,objective:`Prepare isolated execution for ${task.runId}`,fileScopes:[`.agent-workflow/runtime/run-workspaces/${task.runId}`],ttlSeconds:900});
 let writeIntent:{projectId:string;owner:string;fencingToken:string;fileScopes:string[]}|undefined;
 let lost=false;
 const assertAuthority=async()=>{
  await assertLease();if(lost)throw Error('Prepared run ownership was lost');
  const valid=await withClient(async c=>(await c.query('select 1 from work_intents where project_id=$1 and owner=$2 and fencing_token::text=$3 and expires_at>clock_timestamp()',[projectId,owner,namespace.fencingToken])).rowCount);
  if(!valid)throw Error('Prepared workspace intent is not current');
 };
 const renewal=setInterval(()=>{void (async()=>{
  if(!await renewWorkIntent({...namespace,ttlSeconds:900}))lost=true;
  if(writeIntent&&!await renewWorkIntent({...writeIntent,ttlSeconds:900}))lost=true;
 })().catch(()=>{lost=true;});},60000);renewal.unref();
 const release=async()=>{clearInterval(renewal);if(writeIntent)await releaseWorkIntent(writeIntent);await releaseWorkIntent(namespace);};
 try{
  const plans=await pipelineEnvironmentPlans(canonicalRoot,project,task.runId,task.workflowId,task.stageId);
  const workspace=await prepareRunWorkspace({canonicalRoot,runId:task.runId,plans,assertAuthority});
  const beforeWrite=async(relative:string,verifiedPostimageHash?:string)=>{
   await assertAuthority();
   if(Array.isArray(task.executionWritePaths)&&!task.executionWritePaths.includes(relative))throw Error('This source path is outside the exact new task grant: '+relative);
   assertSourceWriteAdmission(relative,project,plans);
   const original=workspace.sourceFiles.find(file=>file.path===relative),absolute=path.join(canonicalRoot,relative);
   let current:string|null=null;
   try{const stat=await fs.lstat(absolute);if(!stat.isFile()||await fs.realpath(absolute)!==absolute)throw Error('Canonical source is not a regular owning file');current=hash(await fs.readFile(absolute));}catch(error:any){if(error.code!=='ENOENT')throw error;}
   if(current!==(original?.sha256??null)&&current!==verifiedPostimageHash)throw Error('Canonical source changed since this run was prepared: '+relative);
   if(task.executionIntent){
    const intent=await withClient(async c=>(await c.query('select file_scopes from work_intents where project_id=$1 and owner=$2 and fencing_token::text=$3 and expires_at>clock_timestamp()',[projectId,task.executionIntent!.owner,task.executionIntent!.fencingToken])).rows[0]);
    if(!intent)throw Error('The originating source intent is no longer current');
    assertFilePathAllowed(relative,{...project,actions:{...project.actions,allowed_write_paths:intent.file_scopes}});
   }else{
    const sourceOwner=`run-source:${task.runId}:${task.taskId}`,scopes=[...new Set([...(writeIntent?.fileScopes??[]),relative])];
    const acquired=await acquireWorkIntent({projectId,owner:sourceOwner,objective:`Scoped source effects for ${task.runId}/${task.taskId}`,fileScopes:scopes,ttlSeconds:900});
    writeIntent={...acquired,fileScopes:scopes};
   }
  };
  const context={runId:task.runId,taskId:task.taskId,workflowId:task.workflowId,stageId:task.stageId};
  const scopedCommands=await literalScopeVerificationCommands(workspace.root,project,task.executionPipeline?.sourcePaths??[],context);
  const commands=scopedCommands.length?scopedCommands:defaultProfileVerificationCommands(project,plans);
  if(!commands.length)throw Error('Prepared source execution needs a literal declared behavioral verification command before model execution.');
  const profiles=[...new Set(commands.map(command=>selectEnvironment(project,context,command)))];
  const readiness:EnvironmentEvidence[]=[];
  for(const profile of profiles){
   if(!profile)throw Error('A required behavioral check has no declared environment profile.');
   const evidence=await prepareRunEnvironment({cwd:workspace.root,project,context:{...context,profile},assertAuthority,nativeRunner:async(argv,limits)=>{
    const commandLine=argv.map(argument=>{
     if(/["'\\\r\n]/u.test(argument))throw Error('Native readiness requires a simple allowlisted command; use a project script for complex probes.');
     return /\s/u.test(argument)?`"${argument}"`:argument;
    }).join(' ');
    return executeAllowedCommand({cwd:workspace.root,commandLine,project:{...project,actions:{...project.actions,command_timeout_ms:limits.timeoutMs,max_output_chars:limits.maxOutputChars}}});
   }});
   readiness.push(evidence);
   if(evidence.status!=='ready'||evidence.cleanup==='failed')throw Error(`Required environment readiness blocked (${profile}): ${evidence.reason??evidence.phase}; receipt ${evidence.receiptPath??'unavailable'}`);
  }
  return {root:workspace.root,workspace,commands,readiness,admission:sourcePhaseAdmission(task.acceptanceContract),beforeWrite,assertAuthority,release};
 }catch(error){await release();throw error;}
}
