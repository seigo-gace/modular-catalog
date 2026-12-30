import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateAssetDirectory } from '../src/catalog.js';
import { assessRepositoryAssetCandidate, materializeRepositoryAssetCandidate } from '../src/repository-asset-candidate.js';

const catalogRoot = process.cwd();

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

async function write(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

async function makeRepository() {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-candidate-repo-'));
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'ModuleCatalog Test']);
  git(repo, ['config', 'user.email', 'modulecatalog-test@example.invalid']);

  await write(path.join(repo, 'module', 'docs', 'design-note.md'), '# Design\nExact design from repository.\n');
  await write(path.join(repo, 'module', 'docs', 'logic-note.md'), '# Logic\nExact logic from repository.\n');
  await write(path.join(repo, 'module', 'docs', 'architecture-note.md'), '# Architecture\nExact architecture from repository.\n');
  await write(path.join(repo, 'module', 'src', 'index.js'), 'export function run(value) { return value + 1; }\n');
  await write(path.join(repo, 'module', 'checks', 'normal.test.cjs'), "const assert = require('node:assert/strict'); assert.equal(1 + 1, 2);\n");
  await write(path.join(repo, 'module', 'checks', 'user.test.cjs'), "const assert = require('node:assert/strict'); assert.equal('ok'.toUpperCase(), 'OK');\n");
  await write(path.join(repo, 'module', 'verification', 'evidence.json'), JSON.stringify({
    normal: { passed: true, commands: ['node --test checks/normal.test.cjs'], expectedResults: ['normal behavior passes'] },
    user: { passed: true, commands: ['node --test checks/user.test.cjs'], expectedResults: ['user behavior passes'] }
  }, null, 2) + '\n');

  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'candidate fixture']);
  const revision = git(repo, ['rev-parse', 'HEAD']);
  return { repo, revision };
}

function specFor(revision, overrides = {}) {
  const spec = {
    schema_version: 'modulecatalog.repository-asset-candidate-spec.v1',
    declaration: {
      schemaVersion: 1,
      id: 'external-example-module',
      name: 'External Example Module',
      version: '1.0.0',
      summary: 'Explicit reusable module declaration.',
      purpose: 'Verify exact-revision candidate construction.',
      responsibility: 'Expose one verified example operation.',
      layers: ['Feature'],
      languages: ['JavaScript'],
      runtimes: ['Node.js 22'],
      tags: ['example'],
      dependencies: [],
      constraints: ['no direct mutation authority'],
      source: { repository: 'example/external-repository', commit: revision },
      verifiedAt: '2026-10-02T00:00:00.000Z'
    },
    files: {
      design: 'docs/design-note.md',
      logic: 'docs/logic-note.md',
      architecture: 'docs/architecture-note.md',
      evidence: 'verification/evidence.json',
      source: ['src/index.js'],
      normal_tests: ['checks/normal.test.cjs'],
      user_tests: ['checks/user.test.cjs']
    }
  };
  return {
    ...spec,
    ...overrides,
    declaration: { ...spec.declaration, ...(overrides.declaration ?? {}) },
    files: { ...spec.files, ...(overrides.files ?? {}) }
  };
}

test('constructs a validated non-registered candidate from exact committed repository facts', async () => {
  const fixture = await makeRepository();
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-candidate-output-'));
  const output = path.join(outputRoot, 'candidate');
  try {
    const spec = specFor(fixture.revision);
    const assessment = await assessRepositoryAssetCandidate({
      repoPath: fixture.repo,
      revision: fixture.revision,
      assetRoot: 'module',
      spec
    });
    assert.equal(assessment.status, 'READY_TO_MATERIALIZE');
    assert.equal(assessment.asset_id, 'external-example-module');
    assert.equal(assessment.revision, fixture.revision);
    assert.deepEqual(assessment.missing_requirements, []);
    assert.equal(assessment.admission.catalog_registered, false);
    assert.equal(assessment.admission.manifest_created, false);

    await write(path.join(fixture.repo, 'module', 'src', 'index.js'), 'export function run(value) { return 999; }\n');

    const materialized = await materializeRepositoryAssetCandidate(catalogRoot, {
      repoPath: fixture.repo,
      revision: fixture.revision,
      assetRoot: 'module',
      spec
    }, output);
    assert.equal(materialized.status, 'READY_FOR_ADMISSION');
    assert.equal(materialized.admission.validation_complete, true);
    assert.equal(materialized.admission.catalog_registered, false);
    assert.equal(materialized.admission.manifest_created, false);

    const validated = await validateAssetDirectory(output);
    assert.equal(validated.meta.id, 'external-example-module');
    assert.equal(validated.meta.source.commit, fixture.revision);
    assert.equal(validated.evidence.normal.passed, true);
    assert.equal(validated.evidence.user.passed, true);
    assert.equal(await fs.readFile(path.join(output, 'source', 'src', 'index.js'), 'utf8'), 'export function run(value) { return value + 1; }\n');
    assert.equal(await fs.stat(path.join(output, 'manifest.json')).then(() => true).catch(() => false), false);
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('repository-candidate CLI assesses and materializes without registering the asset', async () => {
  const fixture = await makeRepository();
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-candidate-cli-'));
  const specPath = path.join(work, 'candidate-spec.json');
  const output = path.join(work, 'candidate');
  try {
    await write(specPath, JSON.stringify(specFor(fixture.revision), null, 2) + '\n');
    const baseArgs = [
      'src/cli.js', 'repository-candidate',
      '--repo', fixture.repo,
      '--revision', fixture.revision,
      '--asset-root', 'module',
      '--spec', specPath,
      '--json'
    ];
    const assessed = spawnSync(process.execPath, baseArgs, { cwd: catalogRoot, encoding: 'utf8' });
    assert.equal(assessed.status, 0, assessed.stderr);
    const assessment = JSON.parse(assessed.stdout);
    assert.equal(assessment.status, 'READY_TO_MATERIALIZE');
    assert.equal(assessment.admission.catalog_registered, false);

    const materialized = spawnSync(process.execPath, [...baseArgs, '--output', output], { cwd: catalogRoot, encoding: 'utf8' });
    assert.equal(materialized.status, 0, materialized.stderr);
    const result = JSON.parse(materialized.stdout);
    assert.equal(result.status, 'READY_FOR_ADMISSION');
    assert.equal(result.admission.catalog_registered, false);
    assert.equal(await fs.stat(path.join(output, 'manifest.json')).then(() => true).catch(() => false), false);
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(work, { recursive: true, force: true });
  }
});

test('keeps missing repository evidence explicit and refuses materialization', async () => {
  const fixture = await makeRepository();
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-candidate-missing-'));
  try {
    const spec = specFor(fixture.revision, { files: { user_tests: ['checks/not-recorded.test.cjs'] } });
    const assessment = await assessRepositoryAssetCandidate({
      repoPath: fixture.repo,
      revision: fixture.revision,
      assetRoot: 'module',
      spec
    });
    assert.equal(assessment.status, 'INCOMPLETE');
    assert.deepEqual(assessment.missing_requirements, [{
      role: 'user_test',
      source_path: 'module/checks/not-recorded.test.cjs',
      required: true
    }]);
    await assert.rejects(
      () => materializeRepositoryAssetCandidate(catalogRoot, {
        repoPath: fixture.repo,
        revision: fixture.revision,
        assetRoot: 'module',
        spec
      }, path.join(outputRoot, 'candidate')),
      (error) => error?.code === 'ASSET_CANDIDATE_INCOMPLETE' && error?.details?.status === 'INCOMPLETE'
    );
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('rejects declaration provenance that does not match the inspected exact revision', async () => {
  const fixture = await makeRepository();
  try {
    const wrong = (fixture.revision[0] === 'f' ? 'e' : 'f') + fixture.revision.slice(1);
    await assert.rejects(
      () => assessRepositoryAssetCandidate({
        repoPath: fixture.repo,
        revision: fixture.revision,
        assetRoot: 'module',
        spec: specFor(fixture.revision, { declaration: { source: { repository: 'example/external-repository', commit: wrong } } })
      }),
      (error) => error?.code === 'ASSET_CANDIDATE_REVISION_MISMATCH'
    );
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
  }
});

test('rejects mapped Git symlinks before candidate materialization', async () => {
  const fixture = await makeRepository();
  try {
    await fs.symlink('index.js', path.join(fixture.repo, 'module', 'src', 'linked.js'));
    git(fixture.repo, ['add', '-A']);
    git(fixture.repo, ['commit', '-m', 'add symlink fixture']);
    const revision = git(fixture.repo, ['rev-parse', 'HEAD']);
    await assert.rejects(
      () => assessRepositoryAssetCandidate({
        repoPath: fixture.repo,
        revision,
        assetRoot: 'module',
        spec: specFor(revision, { files: { source: ['src/linked.js'] } })
      }),
      (error) => error?.code === 'SYMLINK_REJECTED'
    );
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
  }
});

test('refuses to materialize generated candidates inside the ModuleCatalog working tree', async () => {
  const fixture = await makeRepository();
  try {
    await assert.rejects(
      () => materializeRepositoryAssetCandidate(catalogRoot, {
        repoPath: fixture.repo,
        revision: fixture.revision,
        assetRoot: 'module',
        spec: specFor(fixture.revision)
      }, path.join(catalogRoot, '.candidate-should-not-exist')),
      (error) => error?.code === 'ASSET_CANDIDATE_OUTPUT_UNSAFE'
    );
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(path.join(catalogRoot, '.candidate-should-not-exist'), { recursive: true, force: true });
  }
});

function explicitNoncodeSpec(revision, kind, files = {}) {
  const spec = specFor(revision, {
    declaration: {
      layers: [], languages: [], runtimes: [],
      reusableAssetTypes: [kind], assetKind: kind,
      fiveV: { applicable: false, verificationBasis: [kind + '.md', 'tests/normal/checks/normal.test.cjs', 'tests/user/checks/user.test.cjs'] }
    }
  });
  spec.files = {
    [kind]: spec.files[kind],
    evidence: spec.files.evidence, normal_tests: spec.files.normal_tests, user_tests: spec.files.user_tests,
    ...files
  };
  return spec;
}

test('exact pure design candidate materializes without unrelated logic, architecture or source', async () => {
  const fixture = await makeRepository();
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-pure-design-'));
  try {
    const spec = explicitNoncodeSpec(fixture.revision, 'design');
    const output = path.join(outputRoot, 'candidate');
    const assessment = await assessRepositoryAssetCandidate({ repoPath: fixture.repo, revision: fixture.revision, assetRoot: 'module', spec });
    assert.equal(assessment.status, 'READY_TO_MATERIALIZE');
    assert.deepEqual(assessment.mappings.map(f => f.role), ['design', 'evidence', 'normal_test', 'user_test']);
    const result = await materializeRepositoryAssetCandidate(catalogRoot, { repoPath: fixture.repo, revision: fixture.revision, assetRoot: 'module', spec }, output);
    assert.equal(result.status, 'READY_FOR_ADMISSION');
    assert.equal(result.admission.catalog_registered, false);
    assert.equal((await validateAssetDirectory(output)).meta.assetKind, 'design');
    assert.equal(await fs.readFile(path.join(output, 'design.md'), 'utf8'), '# Design\nExact design from repository.\n');
    for (const absent of ['logic.md', 'architecture.md', 'source', 'README.md', 'manifest.json']) await assert.rejects(fs.stat(path.join(output, absent)));
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('exact pure logic candidate preserves optional README from committed blob only', async () => {
  const fixture = await makeRepository();
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-pure-logic-'));
  try {
    const readme = path.join(fixture.repo, 'module', 'docs', 'guide.md');
    await write(readme, '# Guide\nExact versioned source reference.\n');
    git(fixture.repo, ['add', '-A']);
    git(fixture.repo, ['commit', '-m', 'reference guide']);
    const revision = git(fixture.repo, ['rev-parse', 'HEAD']);
    const spec = explicitNoncodeSpec(revision, 'logic', { readme: 'docs/guide.md' });
    await write(readme, '# Uncommitted different guide\n');
    const output = path.join(outputRoot, 'candidate');
    const result = await materializeRepositoryAssetCandidate(catalogRoot, { repoPath: fixture.repo, revision, assetRoot: 'module', spec }, output);
    assert.equal(result.status, 'READY_FOR_ADMISSION');
    assert.equal((await validateAssetDirectory(output)).meta.assetKind, 'logic');
    assert.equal(await fs.readFile(path.join(output, 'README.md'), 'utf8'), '# Guide\nExact versioned source reference.\n');
    assert.equal(await fs.readFile(path.join(output, 'logic.md'), 'utf8'), '# Logic\nExact logic from repository.\n');
    for (const absent of ['design.md', 'architecture.md', 'source', 'manifest.json']) await assert.rejects(fs.stat(path.join(output, absent)));
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('noncode candidate still fails closed for missing declared docs, evidence and invalid optional mappings', async () => {
  const fixture = await makeRepository();
  try {
    const assess = spec => assessRepositoryAssetCandidate({ repoPath: fixture.repo, revision: fixture.revision, assetRoot: 'module', spec });
    const missingMapping = explicitNoncodeSpec(fixture.revision, 'design');
    delete missingMapping.files.design;
    await assert.rejects(() => assess(missingMapping), { code: 'ASSET_CANDIDATE_SPEC_INVALID' });
    const missingEvidence = explicitNoncodeSpec(fixture.revision, 'design', { evidence: 'verification/missing.json' });
    const me = await assess(missingEvidence);
    assert.equal(me.status, 'INCOMPLETE');
    assert.equal(me.missing_requirements[0].role, 'evidence');
    const missingDoc = await assess(explicitNoncodeSpec(fixture.revision, 'logic', { logic: 'docs/missing.md' }));
    assert.equal(missingDoc.status, 'INCOMPLETE');
    assert.equal(missingDoc.missing_requirements[0].role, 'logic');
    const missingReadme = await assess(explicitNoncodeSpec(fixture.revision, 'logic', { readme: 'docs/missing.md' }));
    assert.equal(missingReadme.status, 'INCOMPLETE');
    assert.equal(missingReadme.missing_requirements[0].role, 'readme');
    await assert.rejects(() => assess(explicitNoncodeSpec(fixture.revision, 'logic', { readme: '../../outside.md' })), { code: 'ASSET_CANDIDATE_PATH_INVALID' });
    await assert.rejects(() => assess(explicitNoncodeSpec(fixture.revision, 'logic', { readme: 'docs/logic-note.md' })), { code: 'ASSET_CANDIDATE_SPEC_INVALID' });
    const legacyMissing = specFor(fixture.revision);
    delete legacyMissing.files.architecture;
    await assert.rejects(() => assess(legacyMissing), { code: 'ASSET_CANDIDATE_SPEC_INVALID' });
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
  }
});

test('noncode candidate may not manufacture PASS evidence before admission', async () => {
  const fixture = await makeRepository();
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'modulecatalog-noncode-bad-evidence-'));
  try {
    const evidence = path.join(fixture.repo, 'module', 'verification', 'evidence.json');
    await write(evidence, JSON.stringify({ normal: { passed: true, commands: ['normal-review'], expectedResults: ['PASS'] }, user: { passed: false, commands: ['user-review'], expectedResults: ['FAIL'] } }));
    git(fixture.repo, ['add', '-A']);
    git(fixture.repo, ['commit', '-m', 'failed review evidence']);
    const revision = git(fixture.repo, ['rev-parse', 'HEAD']);
    await assert.rejects(
      () => materializeRepositoryAssetCandidate(catalogRoot, { repoPath: fixture.repo, revision, assetRoot: 'module', spec: explicitNoncodeSpec(revision, 'design') }, path.join(outputRoot, 'candidate')),
      { code: 'UNVERIFIED_ASSET' }
    );
    await assert.rejects(fs.stat(path.join(outputRoot, 'candidate')));
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('normalized code and mixed code types retain the full strict candidate map', async () => {
  const fixture = await makeRepository();
  try {
    const assess = spec => assessRepositoryAssetCandidate({ repoPath: fixture.repo, revision: fixture.revision, assetRoot: 'module', spec });
    for (const types of [[' code '], ['design', ' code '], ['code', ' design ']]) {
      const complete = specFor(fixture.revision, { declaration: { reusableAssetTypes: types } });
      assert.equal((await assess(complete)).status, 'READY_TO_MATERIALIZE');
      for (const required of ['design', 'logic', 'architecture', 'source']) {
        const incomplete = specFor(fixture.revision, { declaration: { reusableAssetTypes: types } });
        delete incomplete.files[required];
        await assert.rejects(() => assess(incomplete), { code: 'ASSET_CANDIDATE_SPEC_INVALID' });
      }
    }
    const pure = explicitNoncodeSpec(fixture.revision, 'design');
    pure.declaration.reusableAssetTypes = [' design '];
    assert.deepEqual((await assess(pure)).mappings.map(file => file.role), ['design', 'evidence', 'normal_test', 'user_test']);
  } finally {
    await fs.rm(fixture.repo, { recursive: true, force: true });
  }
});
