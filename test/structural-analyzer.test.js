import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  assert.equal(supportedStructuralLanguage('src/example.rb'), null);
  const unsupported = await analyzeSourceFile({ sourcePath: 'src/example.rb', content: 'puts "hello"' });
  assert.deepEqual(unsupported, {
    source_path: 'src/example.rb',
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

test('Python lane parses definitions and imports without executing source or claiming full interface coverage', async () => {
  const content = 'import os, pathlib\nfrom . import helper\nclass Example:\n    async def run(self, value):\n        return value\nraise RuntimeError("source must not execute")\n';
  assert.equal(supportedStructuralLanguage('src/example.py'), 'Python');
  const x = await analyzeSourceFile({ sourcePath: 'src/example.py', content });
  assert.equal(x.status, 'ANALYZED');
  assert.equal(x.language, 'Python');
  assert.deepEqual(x.coverage, { definitions: 'complete', imports: 'complete', exports: 'not_analyzed', parameters: 'not_analyzed', returns: 'not_analyzed', calls: 'not_analyzed' });
  assert.ok(x.facts.some(f => f.kind === 'import' && f.source === 'os' && f.start_line === 1));
  assert.ok(x.facts.some(f => f.kind === 'import' && f.source === 'pathlib' && f.start_line === 1));
  assert.ok(x.facts.some(f => f.kind === 'import' && f.source === '.' && f.start_line === 2 && f.imported_names.includes('helper')));
  assert.ok(x.facts.some(f => f.kind === 'class' && f.name === 'Example' && f.start_line === 3));
  assert.ok(x.facts.some(f => f.kind === 'function' && f.name === 'run' && f.start_line === 4));
  assert.ok(x.facts.every(f => !['export','call'].includes(f.kind) && !Object.hasOwn(f,'parameters') && !Object.hasOwn(f,'returns')));
  assert.deepEqual(await analyzeSourceFile({sourcePath:'src/example.py',content}), x);
});
test('Python malformed syntax yields explicit parse error with no facts and no coverage', async () => {
  const x=await analyzeSourceFile({sourcePath:'src/broken.py',content:'def broken(:\n  pass\n'});
  assert.equal(x.status,'PARSE_ERROR');
  assert.equal(x.language,'Python');
  assert.deepEqual(x.facts,[]);
  assert.ok(x.parse_errors[0].start_line>0);
  assert.equal(x.coverage.definitions,'not_analyzed');
  assert.equal(x.coverage.imports,'not_analyzed');
});

test('Python coverage limit and unavailable interpreter are explicit, not empty analyzed success', async () => {
  const over=await analyzeSourceFile({sourcePath:'src/oversize.py',content:'#'.repeat(2*1024*1024+1)});
  assert.equal(over.status,'COVERAGE_LIMIT_EXCEEDED');
  assert.equal(over.coverage.definitions,'not_analyzed');
  if (process.platform !== 'win32') {
    const missing=await fs.mkdtemp(path.join(os.tmpdir(),'modulecatalog-no-python-'));
    try {
      const child=spawnSync(process.execPath,['--input-type=module','-e',
        "import {analyzeSourceFile} from './src/structural-analyzer.js'; console.log(JSON.stringify(await analyzeSourceFile({sourcePath:'x.py',content:'def f(): pass'})));"],
        {cwd:process.cwd(),env:{...process.env,PATH:missing},encoding:'utf8'});
      assert.equal(child.status,0,child.stderr);
      const result=JSON.parse(child.stdout);
      assert.equal(result.status,'PARSER_UNAVAILABLE');
      assert.equal(result.coverage.imports,'not_analyzed');
    } finally {await fs.rm(missing,{recursive:true,force:true});}
  }
});
test('Python source coordinates keep real newline boundaries with Unicode separators', async () => {
  const content='text = "x\u2028y"\nimport pathlib\ndef f():\n    return 1\n';
  const result=await analyzeSourceFile({sourcePath:'src/unicode.py',content});
  assert.equal(result.status,'ANALYZED');
  assert.ok(result.facts.some(f=>f.kind==='import'&&f.start_line===2&&f.end_column===15));
  assert.ok(result.facts.some(f=>f.kind==='function'&&f.name==='f'&&f.start_line===3));
});

test('Python UTF-8 BOM is encoding metadata but original source columns stay bound', async () => {
  const content='\ufeffimport os\r\ndef f():\n    return "業務😀"\n';
  const result=await analyzeSourceFile({sourcePath:'src/bom.py',content});
  assert.equal(result.status,'ANALYZED');
  const imp=result.facts.find(f=>f.kind==='import'&&f.source==='os');
  assert.equal(imp.start_column,2);
  assert.equal(imp.end_column,11);
  const fn=result.facts.find(f=>f.kind==='function'&&f.name==='f');
  assert.equal(fn.start_line,2);
  assert.equal(fn.start_column,1);
  assert.equal(result.coverage.parameters,'not_analyzed');
  const broken=await analyzeSourceFile({sourcePath:'src/broken-bom.py',content:'\ufeffdef broken(:\n pass\n'});
  assert.equal(broken.status,'PARSE_ERROR');
  assert.deepEqual(broken.facts,[]);
});
