import test from 'node:test';
import assert from 'node:assert/strict';
import {projectConfigSchema} from '../../agent-registry/src/schemas.js';
import type {EnvironmentPlan} from '../../run-environments/src/index.js';
import {assertSourceWriteAdmission} from './run-preparation.js';
import {isRunReceiptPath} from '../../run-environments/src/run-receipts.js';

const project=(allowed:string[],blocked:string[]=[])=>projectConfigSchema.parse({project:{name:'Synthetic receipt admission'},actions:{allowed_write_paths:allowed,blocked_write_paths:blocked}});
const plans=[{spec:{source_paths:['src'],dependency_paths:['package.json'],source_exclude_paths:['src/generated']}}] as unknown as Pick<EnvironmentPlan,'spec'>[];

test('a completion receipt needs no environment binding but still needs write policy',()=>{
 const open=project(['src/**','.agent-workflow/receipts/**']);
 assertSourceWriteAdmission('.agent-workflow/receipts/2026-01-01-example.md',open,plans);
 assertSourceWriteAdmission('.agent-workflow/receipts/nested/evidence.json',open,[]);
 assertSourceWriteAdmission('src/index.ts',open,plans);
 assert.throws(()=>assertSourceWriteAdmission('.agent-workflow/receipts/2026-01-01-example.md',project(['src/**']),plans),/not allowed by project policy/);
 assert.throws(()=>assertSourceWriteAdmission('.agent-workflow/receipts/x.md',project(['.agent-workflow/**'],['.agent-workflow/receipts/**']),plans),/blocked path pattern/);
});

test('every other source write still needs a declared environment binding',()=>{
 const open=project(['**']);
 assert.throws(()=>assertSourceWriteAdmission('src-tauri/src/main.rs',open,plans),/declared environment binding: src-tauri\/src\/main\.rs/);
 assert.throws(()=>assertSourceWriteAdmission('src/generated/out.ts',open,plans),/declared environment binding/);
 assert.throws(()=>assertSourceWriteAdmission('.agent-workflow/project.yaml',open,plans),/declared environment binding/);
 assert.throws(()=>assertSourceWriteAdmission('.agent-workflow/receipts-old/x.md',open,plans),/declared environment binding/);
 assert.throws(()=>assertSourceWriteAdmission('.agent-workflow/receipts',open,plans),/declared environment binding/);
});

test('receipt paths cannot traverse or alias out of the receipt directory',()=>{
 const open=project(['**']);
 for(const escape of ['.agent-workflow/receipts/../project.yaml','.agent-workflow/receipts/./../../src/x.ts','.agent-workflow/receipts/../../package.json']){
  assert.equal(isRunReceiptPath(escape),false,escape);
  assert.throws(()=>assertSourceWriteAdmission(escape,open,plans),/parent path segments|declared environment binding/,escape);
 }
 for(const odd of ['.agent-workflow/receipts//x.md','.agent-workflow/receipts/','.agent-workflow/receipts/a\\..\\b.md','/.agent-workflow/receipts/x.md'])assert.equal(isRunReceiptPath(odd),false,odd);
 assert.equal(isRunReceiptPath('.agent-workflow/receipts/2026-01-01-example.md'),true);
});
