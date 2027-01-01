import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { analyzeSourceFile, analyzeSourceFiles, supportedStructuralLanguage } from '../src/structural-analyzer.js';

test('ast-grep analyzer deterministically extracts JS/TS structural facts without mutation', async () => {
  const source = `import fs from 'node:fs';
export function loadConfig(file) {
  return fs.readFileSync(file, 'utf8');
}
class Runner {
  run(task) {
    return task();
  }
}
const value = loadConfig('config.json');
`;
  const first = await analyzeSourceFile({ sourcePath: 'src/example.js', content: source });
  const second = await analyzeSourceFile({ sourcePath: 'src/example.js', content: source });

  assert.deepEqual(second, first);
  assert.equal(first.status, 'ANALYZED');
  assert.equal(first.facts.some((fact) => fact.kind === 'import' && fact.source === 'node:fs'), true);
  const fn = first.facts.find((fact) => fact.kind === 'function' && fact.name === 'loadConfig');
  assert.ok(fn);
  assert.equal(fn.parameters, '(file)');
  assert.deepEqual(fn.returns, ["fs.readFileSync(file, 'utf8')"]);
  assert.equal(first.facts.some((fact) => fact.kind === 'class' && fact.name === 'Runner'), true);
  assert.equal(first.facts.some((fact) => fact.kind === 'call' && fact.target === 'fs.readFileSync'), true);
  assert.equal(first.facts.some((fact) => fact.kind === 'call' && fact.target === 'loadConfig'), true);
  assert.equal(first.facts.some((fact) => fact.kind === 'export' && fact.name === 'loadConfig' && fact.export_type === 'esm'), true);
  assert.equal(first.facts.every((fact) => Number.isInteger(fact.start_line) && fact.start_line > 0), true);
});

test('ast-grep analyzer extracts current Catalog CommonJS exports, require sources, signatures and returns', async () => {
  const source = `"use strict";
const fs = require('node:fs');
function run({file,mode='safe'}={}) {
  if (!file) return {status:'BLOCKED'};
  return fs.readFileSync(file, 'utf8');
}
module.exports={run};
`;
  const result = await analyzeSourceFile({ sourcePath: 'source/index.js', content: source });
  assert.equal(result.status, 'ANALYZED');
  assert.equal(result.facts.some((fact) => fact.kind === 'require' && fact.source === 'node:fs'), true);
  assert.equal(result.facts.some((fact) => fact.kind === 'export' && fact.name === 'run' && fact.export_type === 'commonjs'), true);
  const fn = result.facts.find((fact) => fact.kind === 'function' && fact.name === 'run');
  assert.ok(fn);
  assert.equal(fn.parameters.includes('file'), true);
  assert.equal(fn.parameters.includes('mode'), true);
  assert.deepEqual(fn.returns, ["{status:'BLOCKED'}", "fs.readFileSync(file, 'utf8')"]);
});

test('structural analyzer keeps unsupported languages explicit instead of guessing', async () => {
  assert.equal(supportedStructuralLanguage('src/example.py'), null);
  const unsupported = await analyzeSourceFile({ sourcePath: 'src/example.py', content: 'print("hello")' });
  assert.deepEqual(unsupported, {
    source_path: 'src/example.py',
    status: 'UNSUPPORTED_LANGUAGE',
    language: null,
    facts: []
  });
});

test('multi-file structural analysis is path-stable', async () => {
  const results = await analyzeSourceFiles([
    { sourcePath: 'src/z.js', content: 'export function z() { return 1; }' },
    { sourcePath: 'src/a.ts', content: 'export function a(): number { return 1; }' }
  ]);
  assert.deepEqual(results.map((item) => item.source_path), ['src/a.ts', 'src/z.js']);
  assert.equal(results.every((item) => item.status === 'ANALYZED'), true);
});

test('exact current Catalog REJECT status returns are retained with source ranges', async () => {
  for (const id of ['secret-protected-resource-guard', 'snapshot-rollback']) {
    const assetPath = `../assets/${id}/source/index.js`;
    const content = await readFile(new URL(assetPath, import.meta.url), 'utf8');
    const result = await analyzeSourceFile({ sourcePath: 'source/index.js', content });
    assert.equal(result.status, 'ANALYZED');
    const fn = result.facts.find((fact) => fact.kind === 'function' && fact.name === 'run');
    const rejection = fn.failure_status_returns.find((fact) => fact.statuses.includes('REJECT'));
    assert.ok(rejection, id);
    assert.ok(content.includes(rejection.expression));
    assert.ok(rejection.start_line > 0 && rejection.end_line >= rejection.start_line);
  }
});

test('status evidence excludes quoted unrelated values, comments and nested returns', async () => {
  const source = `function run(input) {
    function nested() { return {status:'REJECT'}; }
    if (input.first) return {status:'PASS', note:'REJECT'};
    if (input.second) return {status:'PASS' /* status:'ERROR' */};
    if (input.third) return {status:'REJECTED', status:'PASS'};
    if (input.fourth) return {status:'REJECT', ...input};
    if (input.fifth) return {[input.key]:'REJECT'};
    if (input.sixth) return {status:input.value};
    if (input.seventh) return {status:'REJECTED', 'sta\\u0074us':'PASS'};
    return {status: input.failure ? 'REJECTED' : 'PASS'};
  }
  module.exports={run};`;
  const result = await analyzeSourceFile({ sourcePath: 'source/index.js', content: source });
  const fn = result.facts.find((fact) => fact.kind === 'function' && fact.name === 'run');
  assert.deepEqual(fn.failure_status_returns.map((fact) => fact.statuses), [['REJECTED']]);
  assert.equal(fn.failure_status_returns[0].expression, "{status: input.failure ? 'REJECTED' : 'PASS'}");
});

test('failure evidence binds only the actual unique exported local function', async () => {
  const local = "function run(){return {status:'REJECT'}};function other(){return {status:'PASS'}};";
  const examples = [
    ['shorthand',local+'module.exports={run};',true],
    ['same local pair',local+'module.exports={run:run};',true],
    ['same local direct',local+'module.exports=run;',true],
    ['same local member',local+'exports.run=run;',true],
    ['same local module member',local+'module.exports.run=run;',true],
    ['different pair RHS',local+'module.exports={run:other};',false],
    ['different member RHS',local+'exports.run=other;',false],
    ['different module member RHS',local+'module.exports.run=other;',false],
    ['reassigned local',local+'run=other;module.exports={run};',false],
    ['overwritten export',local+'module.exports={run};module.exports={run:other};',false],
    ['captured export alias',local+'const alias=exports;module.exports={run};',false],
    ['duplicate key',local+'module.exports={run,run:other};',false],
    ['spread',local+'module.exports={run,...extra};',false],
    ['nested assignment',local+'if(ok)module.exports={run};',false],
    ['updated local',local+'run++;module.exports={run};',false],
    ['dynamic eval',local+"eval('run=other');module.exports={run};",false],
    ['ESM direct',"export function run(){return {status:'REJECT'}}",true],
    ['ESM default',"export default function run(){return {status:'REJECT'}}",false],
    ['ESM alias',local+'export {other as run};',false],
    ['ESM reassignment',"export function run(){return {status:'REJECT'}};function other(){return {status:'PASS'}};run=other;",false]
  ];
  for (const [label, content, expected] of examples) {
    const result = await analyzeSourceFile({sourcePath:'source/index.js',content});
    assert.equal(result.status,'ANALYZED',label);
    assert.equal(result.facts.some((fact)=>fact.kind==='export' && fact.name==='run' && fact.failure_binding_proven===true),expected,label);
  }
});
