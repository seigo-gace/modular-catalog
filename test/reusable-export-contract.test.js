import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildIndex, createManifest, searchCatalog, validateMeta } from '../src/catalog.js';
import { exportReusableAssets } from '../src/reusable-asset-export.js';

const projectRoot = process.cwd();

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

async function write(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

async function prepareCatalogSchema(catalog) {
  await fs.mkdir(path.join(catalog, 'schemas'), { recursive: true });
  await fs.copyFile(
    path.join(projectRoot, 'schemas', 'reusable-asset-v1.schema.json'),
    path.join(catalog, 'schemas', 'reusable-asset-v1.schema.json')
  );
}

function initializeGit(catalog, message) {
  git(catalog, ['init']);
  git(catalog, ['config', 'user.name', 'ModuleCatalog Test']);
  git(catalog, ['config', 'user.email', 'modulecatalog-test@example.invalid']);
  git(catalog, ['add', '-A']);
  git(catalog, ['commit', '-m', message]);
  return git(catalog, ['rev-parse', 'HEAD']);
}

test('reusable export accepts the registered Asset contract without an optional README and rejects dirty provenance', async () => {
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-minimal-catalog-'));
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-minimal-export-'));
  const output = path.join(outputRoot, 'out');
  try {
    await prepareCatalogSchema(catalog);
    const assetDir = path.join(catalog, 'assets', 'minimal-no-readme');
    await write(path.join(assetDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      id: 'minimal-no-readme',
      name: 'Minimal No README',
      version: '1.0.0',
      summary: 'Minimal registered asset contract.',
      purpose: 'Prove README is not an admission requirement.',
      responsibility: 'Expose a verified minimal operation.',
      layers: ['Feature'],
      languages: ['JavaScript'],
      runtimes: ['Node.js 22'],
      tags: ['fixture'],
      domains: ['web-api-qualification-domain'],
      capabilities: ['deterministic-retry-verification'],
      dependencies: [],
      constraints: ['no direct mutation authority'],
      source: { repository: 'example/minimal', commit: 'a'.repeat(40) },
      verifiedAt: '2026-10-02T00:00:00.000Z'
    }, null, 2) + '\n');
    await write(path.join(assetDir, 'design.md'), '# Design\nquasar-design-marker\n');
    await write(path.join(assetDir, 'logic.md'), '# Logic\nnebula-logic-marker\n');
    await write(path.join(assetDir, 'architecture.md'), '# Architecture\npulsar-architecture-marker\n');
    await write(path.join(assetDir, 'evidence.json'), JSON.stringify({
      normal: { passed: true, commands: ['node tests/normal/run.cjs'], expectedResults: ['normal pass'] },
      user: { passed: true, commands: ['node tests/user/run.cjs'], expectedResults: ['user pass'] }
    }, null, 2) + '\n');
    await write(path.join(assetDir, 'source', 'index.js'), 'export function run(value) { return value; }\n');
    await write(path.join(assetDir, 'tests', 'normal', 'run.cjs'), "require('node:assert/strict').equal(1, 1);\n");
    await write(path.join(assetDir, 'tests', 'user', 'run.cjs'), "require('node:assert/strict').equal('ok', 'ok');\n");
    const manifest = await createManifest(assetDir);
    await write(path.join(assetDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    const index = await buildIndex(catalog);
    assert.deepEqual(index.entries[0].domains, ['web-api-qualification-domain']);
    assert.deepEqual(index.entries[0].capabilities, ['deterministic-retry-verification']);
    assert.equal((await searchCatalog(catalog, { query: 'web-api-qualification-domain' }))[0].id, 'minimal-no-readme');
    const catalogCommit = initializeGit(catalog, 'minimal catalog fixture');
    const result = await exportReusableAssets(catalog, output, { assetId: 'minimal-no-readme', catalogCommit });
    assert.equal(result.assetCount, 1);
    assert.equal(result.assets[0].knowledgeUnits, 8);

    const asset = JSON.parse(await fs.readFile(path.join(output, 'assets', 'minimal-no-readme', 'asset.json'), 'utf8'));
    const units = (await fs.readFile(path.join(output, 'assets', 'minimal-no-readme', 'knowledge-units.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(units.some((unit) => unit.knowledge_id.endsWith('::readme')), false);
    assert.equal(asset.derivation.canonical_sources.includes('README.md'), false);
    assert.deepEqual(asset.classification.domains, ['web-api-qualification-domain']);
    assert.deepEqual(asset.discovery.capabilities, ['deterministic-retry-verification']);
    assert.ok(asset.discovery.keywords.includes('web-api-qualification-domain'));
    assert.ok(asset.discovery.keywords.includes('deterministic-retry-verification'));
    assert.ok(asset.derivation.derived_fields.some(f => f.field === 'classification.domains' && f.type === 'canonical' && f.source === 'meta.domains'));
    assert.ok(asset.derivation.derived_fields.some(f => f.field === 'discovery.capabilities' && f.type === 'canonical' && f.source === 'meta.capabilities'));
    assert.equal(asset.discovery.keywords.includes('quasar-design-marker'), true);
    assert.equal(asset.discovery.keywords.includes('nebula-logic-marker'), true);
    assert.equal(asset.discovery.keywords.includes('pulsar-architecture-marker'), true);

    await write(path.join(assetDir, 'design.md'), '# Design\nworking-tree-only-change\n');
    await assert.rejects(
      () => exportReusableAssets(catalog, output, { assetId: 'minimal-no-readme', catalogCommit }),
      (error) => error?.code === 'CATALOG_WORKTREE_DIRTY' && Array.isArray(error?.details?.entries)
    );
  } finally {
    await fs.rm(catalog, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('pure design export omits unrecorded logic architecture and code instead of fabricating them', async () => {
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-pure-design-catalog-'));
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-pure-design-export-'));
  const output = path.join(outputRoot, 'out');
  try {
    await prepareCatalogSchema(catalog);
    const assetDir = path.join(catalog, 'assets', 'pure-design-asset');
    await write(path.join(assetDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      id: 'pure-design-asset',
      name: 'Pure Design Asset',
      version: '1.0.0',
      summary: 'Reusable design without unrelated content padding.',
      purpose: 'Reuse one verified design decision.',
      responsibility: 'Preserve the design and its verified usage boundary.',
      layers: [],
      languages: [],
      runtimes: [],
      tags: ['design', 'reusable'],
      dependencies: [],
      constraints: [],
      reusableAssetTypes: ['design'],
      assetKind: 'design',
      fiveV: { applicable: false, verificationBasis: ['design.md', 'tests/normal/review.txt', 'tests/user/use.txt'] },
      source: { repository: 'example/pure-design', commit: 'b'.repeat(40) },
      verifiedAt: '2026-10-03T00:00:00.000Z'
    }, null, 2) + '\n');
    await write(path.join(assetDir, 'design.md'), '# Design\nverified-pure-design-marker\n');
    await write(path.join(assetDir, 'evidence.json'), JSON.stringify({
      normal: { passed: true, commands: ['design-review'], expectedResults: ['PASS'] },
      user: { passed: true, commands: ['design-use'], expectedResults: ['PASS'] }
    }, null, 2) + '\n');
    await write(path.join(assetDir, 'tests', 'normal', 'review.txt'), 'PASS\n');
    await write(path.join(assetDir, 'tests', 'user', 'use.txt'), 'PASS\n');
    const manifest = await createManifest(assetDir);
    await write(path.join(assetDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

    const catalogCommit = initializeGit(catalog, 'pure design fixture');
    const result = await exportReusableAssets(catalog, output, { assetId: 'pure-design-asset', catalogCommit });
    assert.equal(result.assetCount, 1);
    assert.equal(result.assets[0].knowledgeUnits, 5);

    const asset = JSON.parse(await fs.readFile(path.join(output, 'assets', 'pure-design-asset', 'asset.json'), 'utf8'));
    const units = (await fs.readFile(path.join(output, 'assets', 'pure-design-asset', 'knowledge-units.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const kinds = units.map((unit) => unit.knowledge_kind).sort();
    assert.deepEqual(kinds, ['design', 'discovery', 'evidence', 'test_case', 'test_case']);
    assert.deepEqual(asset.reusability.asset_types, ['design']);
    assert.deepEqual(asset.classification.domains, []);
    assert.deepEqual(asset.discovery.capabilities, []);
    assert.equal(asset.reusability.five_v.status, 'not_applicable');
    assert.deepEqual(asset.implementation.source_files, []);
    assert.equal(asset.derivation.canonical_sources.includes('design.md'), true);
    assert.equal(asset.derivation.canonical_sources.includes('logic.md'), false);
    assert.equal(asset.derivation.canonical_sources.includes('architecture.md'), false);
    assert.equal(asset.derivation.canonical_sources.includes('source/'), false);
    assert.equal(units.some((unit) => unit.knowledge_kind === 'design'), true);
    assert.equal(units.some((unit) => unit.knowledge_kind === 'logic'), false);
    assert.equal(units.some((unit) => unit.knowledge_kind === 'architecture'), false);
    assert.equal(units.some((unit) => unit.knowledge_kind === 'code'), false);
  } finally {
    await fs.rm(catalog, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('explicit domain and capability metadata rejects malformed values without inventing absent labels', async () => {
  const original = JSON.parse(await fs.readFile(path.join(projectRoot, 'assets', 'approval-route-resolver', 'meta.json'), 'utf8'));
  assert.doesNotThrow(() => validateMeta(original));
  for (const key of ['domains','capabilities']) {
    for (const value of [null, 'text', [], [''], ['  '], [42]]) {
      assert.throws(() => validateMeta({...original, [key]:value}), e => e?.code === 'INVALID_META');
    }
  }
});

test('Python definition/import discovery reaches the existing v1 export but does not elevate contract evidence', async () => {
  const catalog = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-python-catalog-'));
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-python-export-'));
  const output = path.join(outputRoot, 'out');
  try {
    await prepareCatalogSchema(catalog);
    const assetDir = path.join(catalog, 'assets', 'python-parser-fixture');
    await write(path.join(assetDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1, id:'python-parser-fixture', name:'Python Parser Fixture', version:'1.0.0',
      summary:'Synthetic local fixture for coverage preservation.', purpose:'Test Python structural projection.',
      responsibility:'Prove no false known contract.', layers:['Part'], languages:['Python'],runtimes:['Python 3.10+'],
      tags:['fixture'],domains:['python-structured-output'],capabilities:['synthetic-validation'],
      dependencies:[],constraints:['no direct mutation authority'],source:{repository:'example/python-fixture',commit:'a'.repeat(40)},verifiedAt:'2026-10-03T00:00:00.000Z'
    },null,2)+'\n');
    for (const name of ['design','logic','architecture']) await write(path.join(assetDir,name+'.md'),'# Synthetic '+name+'\n');
    await write(path.join(assetDir,'source','example.py'),'import json\ndef example_parser(input_value):\n    return json.loads(input_value)\n');
    for (const role of ['normal','user']) {
      const check=path.join(assetDir,'tests',role,'run.py');
      await write(check,"import runpy, pathlib\nfn=runpy.run_path(str(pathlib.Path(__file__).resolve().parents[2]/'source'/'example.py'))['example_parser']\nassert fn('42')==42\n");
      execFileSync(process.platform==='win32'?'python':'python3',['-I','-B',check],{cwd:assetDir});
    }
    await write(path.join(assetDir,'evidence.json'),JSON.stringify({normal:{passed:true,commands:['python tests/normal/run.py'],expectedResults:['42']},user:{passed:true,commands:['python tests/user/run.py'],expectedResults:['42']}},null,2)+'\n');
    await write(path.join(assetDir,'manifest.json'),JSON.stringify(await createManifest(assetDir),null,2)+'\n');
    const commit=initializeGit(catalog,'synthetic Python parser fixture');
    await exportReusableAssets(catalog,output,{assetId:'python-parser-fixture',catalogCommit:commit});
    const asset=JSON.parse(await fs.readFile(path.join(output,'assets','python-parser-fixture','asset.json'),'utf8'));
    assert.equal(asset.contract.status,'unknown');
    assert.deepEqual(asset.contract.inputs,[]);
    assert.deepEqual(asset.contract.outputs,[]);
    assert.equal(asset.identity.symbol,null);
    assert.ok(asset.discovery.semantic_terms.includes('example'));
    assert.ok(asset.composition.requires.includes('json'));
    assert.ok(asset.verification.known_unverified.includes('STRUCTURAL_PYTHON_COVERAGE_LIMITED:source/example.py:exports,parameters,returns,calls'));
  } finally {
    await fs.rm(catalog,{recursive:true,force:true});
    await fs.rm(outputRoot,{recursive:true,force:true});
  }
});
