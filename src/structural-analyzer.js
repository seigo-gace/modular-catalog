import path from 'node:path';
import { Lang, parseAsync } from '@ast-grep/napi';
import { CatalogError } from './catalog.js';

const LANGUAGE_BY_EXTENSION = Object.freeze({
  '.js': Lang.JavaScript,
  '.mjs': Lang.JavaScript,
  '.cjs': Lang.JavaScript,
  '.ts': Lang.TypeScript,
  '.tsx': Lang.Tsx,
  '.jsx': Lang.Tsx
});

function bounded(value, maxLength = 1000) {
  const text = String(value ?? '');
  return text.length <= maxLength ? text : text.slice(0, maxLength);
}

function stripQuoted(value) {
  const text = String(value ?? '').trim();
  if (text.length >= 2 && ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"')) || (text.startsWith('`') && text.endsWith('`')))) return text.slice(1, -1);
  return text;
}

function rangeRecord(node) {
  const range = node.range();
  return Object.freeze({
    start_line: range.start.line + 1,
    start_column: range.start.column + 1,
    end_line: range.end.line + 1,
    end_column: range.end.column + 1
  });
}

function nodeRecord(kind, node, extra = {}) {
  return Object.freeze({ kind, ...extra, ...rangeRecord(node) });
}

function returnExpressions(node) {
  return node.findAll({ rule: { kind: 'return_statement' } })
    .slice(0, 20)
    .map((item) => bounded(item.text().replace(/^return\s*/, '').replace(/;\s*$/, '').trim(), 1000))
    .filter(Boolean);
}


// Exact failure-status evidence only from a returned object, never comments,
// unrelated strings, nested callback returns or inferred condition semantics.
const FAILURE_STATUS = new Set(['BLOCKED', 'REJECT', 'REJECTED', 'ERROR', 'INVALID', 'AMBIGUOUS', 'UNKNOWN']);
const FUNCTION_KINDS = new Set(['function_declaration', 'function_expression', 'arrow_function',
  'generator_function', 'generator_function_declaration', 'method_definition']);

function directNamedChildren(node) {
  return node.namedChildren().filter((child) => child.kind() !== 'comment');
}

function unwrap(node) {
  while (node?.kind() === 'parenthesized_expression') {
    const children = directNamedChildren(node);
    if (children.length !== 1) return null;
    node = children[0];
  }
  return node;
}

function exactFailureStatus(node) {
  node = unwrap(node);
  if (!node) return [];
  if (node.kind() === 'string') {
    const literal = node.text();
    if (!/^(?:'[A-Z_]+'|"[A-Z_]+")$/.test(literal)) return [];
    const status = stripQuoted(literal);
    return FAILURE_STATUS.has(status) ? [status] : [];
  }
  if (node.kind() === 'ternary_expression') {
    return [...new Set([...exactFailureStatus(node.field('consequence')), ...exactFailureStatus(node.field('alternative'))])];
  }
  return [];
}

function sameNode(a, b) {
  if (!a || !b || a.kind() !== b.kind()) return false;
  const left = a.range(); const right = b.range();
  return left.start.line === right.start.line && left.start.column === right.start.column
    && left.end.line === right.end.line && left.end.column === right.end.column;
}

function directFunctionReturn(item, owner) {
  for (let current = item.parent(); current; current = current.parent()) {
    if (sameNode(current, owner)) return true;
    if (FUNCTION_KINDS.has(current.kind())) return false;
  }
  return false;
}

function failureStatusReturns(owner) {
  const result = [];
  for (const item of owner.findAll({ rule: { kind: 'return_statement' } }).slice(0, 20)) {
    if (!directFunctionReturn(item, owner)) continue;
    const children = directNamedChildren(item);
    const object = children.length === 1 ? unwrap(children[0]) : null;
    if (object?.kind() !== 'object') continue;
    let statusValue = null; let ambiguous = false;
    for (const child of directNamedChildren(object)) {
      if (child.kind() === 'shorthand_property_identifier') {
        if (child.text() === 'status' || child.text().includes('\\')) ambiguous = true;
        continue;
      }
      // Spread, computed keys, methods or other shapes can override status.
      if (child.kind() !== 'pair') { ambiguous = true; break; }
      const key = child.field('key');
      if (!key || !['property_identifier', 'string', 'number'].includes(key.kind()) || key.text().includes('\\')) { ambiguous = true; break; }
      if (stripQuoted(key.text()) !== 'status') continue;
      if (statusValue !== null) { ambiguous = true; break; }
      statusValue = child.field('value');
      if (!statusValue) { ambiguous = true; break; }
    }
    if (ambiguous || !statusValue) continue;
    const statuses = exactFailureStatus(statusValue);
    const expression = object.text();
    // Never claim a truncated expression as exact source evidence.
    if (!statuses.length || !expression || expression.length > 1000) continue;
    result.push(Object.freeze({ expression, statuses, ...rangeRecord(object) }));
  }
  return result;
}

function collectFunctions(root) {
  const result = root.findAll({ rule: { kind: 'function_declaration' } }).map((node) => nodeRecord('function', node, {
    name: node.field('name')?.text() ?? null,
    parameters: bounded(node.field('parameters')?.text() ?? '', 1000),
    returns: returnExpressions(node),
    failure_status_returns: failureStatusReturns(node)
  }));

  for (const node of root.findAll({ rule: { kind: 'variable_declarator' } })) {
    const value = node.field('value');
    if (!value || !['arrow_function', 'function_expression', 'generator_function'].includes(value.kind())) continue;
    result.push(nodeRecord('function', node, {
      name: node.field('name')?.text() ?? null,
      parameters: bounded(value.field('parameters')?.text() ?? '', 1000),
      returns: returnExpressions(value),
      failure_status_returns: failureStatusReturns(value)
    }));
  }
  return result;
}

function collectClasses(root) {
  return root.findAll({ rule: { kind: 'class_declaration' } }).map((node) => nodeRecord('class', node, { name: node.field('name')?.text() ?? null }));
}

function collectImports(root) {
  return root.findAll({ rule: { kind: 'import_statement' } }).map((node) => nodeRecord('import', node, {
    source: stripQuoted(node.field('source')?.text() ?? '')
  })).filter((item) => item.source);
}

function requireSource(node) {
  const fn = node.field('function')?.text() ?? '';
  if (fn !== 'require') return null;
  const args = node.field('arguments')?.text() ?? '';
  const match = /^\(\s*(["'`])([^"'`]+)\1\s*\)$/.exec(args.trim());
  return match?.[2] ?? null;
}

function collectRequires(root) {
  return root.findAll({ rule: { kind: 'call_expression' } }).map((node) => {
    const source = requireSource(node);
    return source ? nodeRecord('require', node, { source }) : null;
  }).filter(Boolean);
}

function collectCalls(root) {
  return root.findAll({ rule: { kind: 'call_expression' } }).map((node) => nodeRecord('call', node, {
    target: bounded(node.field('function')?.text() ?? '', 512)
  })).filter((item) => item.target && item.target !== 'require');
}

function exportNamesFromObject(node) {
  const result = [];
  for (const child of node.namedChildren()) {
    if (['shorthand_property_identifier', 'shorthand_property_identifier_pattern'].includes(child.kind())) {
      result.push(child.text());
      continue;
    }
    const key = child.field('key')?.text() ?? child.field('name')?.text();
    if (key) result.push(stripQuoted(key));
  }
  return result.filter(Boolean);
}

// New status projection is deliberately narrower than general discovery.
function identifierName(node) {
  return node?.kind() === 'identifier' && /^[A-Za-z_$][\w$]*$/.test(node.text()) ? node.text() : null;
}
function directTopLevelAssignment(node) {
  return node.parent()?.kind() === 'expression_statement'
    && node.parent()?.parent()?.kind() === 'program';
}
function containsLocalWrite(node, name) {
  if (!node) return false;
  if (['identifier', 'shorthand_property_identifier_pattern', 'shorthand_property_identifier'].includes(node.kind()))
    return node.text() === name || node.text().includes('\\');
  return node.namedChildren().some((child) => containsLocalWrite(child, name));
}
function topLevelStableFunction(root, name, esm) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name || '')) return false;
  // No implicit aliases, nested function binding or dynamic evaluation.
  const matches = root.findAll({ rule: { kind: 'function_declaration' } }).filter((node) => identifierName(node.field('name')) === name);
  if (matches.length !== 1) return false;
  const fn = matches[0], owner = fn.parent();
  if (esm ? (owner?.kind() !== 'export_statement' || owner.parent()?.kind() !== 'program')
          : owner?.kind() !== 'program') return false;
  if (root.findAll({ rule: { kind: 'identifier' } }).some((id) => ['eval','Function'].includes(id.text()) || id.text().includes('\\'))) return false;
  if (root.findAll({ rule: { kind: 'with_statement' } }).length) return false;
  for (const [kind, field] of [['assignment_expression','left'], ['augmented_assignment_expression','left'],
    ['update_expression','argument'], ['for_in_statement','left'], ['variable_declarator','name']]) {
    if (root.findAll({ rule: { kind } }).some((node) => containsLocalWrite(node.field(field), name))) return false;
  }
  return true;
}
function onlyCommonJsExportReference(root, left) {
  if (root.findAll({ rule: { kind: 'export_statement' } }).length) return false;
  // A sole direct module/exports identity reference; no later overwrite,
  // alias capture, dynamic property mutation or mixed ESM/CJS authority.
  const all = root.findAll({ rule: { kind: 'identifier' } }).filter((n) => ['module','exports'].includes(n.text()));
  const own = [left, ...left.findAll({ rule: { kind: 'identifier' } })].filter((n) => n.kind() === 'identifier' && ['module','exports'].includes(n.text()));
  return all.length === 1 && own.length === 1 && sameNode(all[0], own[0]);
}
function exactCommonJsBindings(root, node, left, right) {
  const proven = new Set();
  if (!right || !/^(?:module\.exports(?:\.[A-Za-z_$][\w$]*)?|exports\.[A-Za-z_$][\w$]*)$/.test(left)
      || !directTopLevelAssignment(node) || !onlyCommonJsExportReference(root, node.field('left'))) return proven;
  function add(name, local) {
    if (name && name === local && topLevelStableFunction(root, local, false)) proven.add(name);
  }
  if (left === 'module.exports') {
    if (right.kind() !== 'object') { const local = identifierName(right); add(local, local); return proven; }
    const names = new Set(), pairs = [];
    for (const child of directNamedChildren(right)) {
      let name = null, local = null;
      if (child.kind() === 'shorthand_property_identifier') name = local = child.text();
      else if (child.kind() === 'pair') {
        const key = child.field('key');
        if (!key || !['property_identifier','string'].includes(key.kind()) || key.text().includes('\\')) return new Set();
        name = stripQuoted(key.text()); local = identifierName(child.field('value'));
      } else return new Set(); // spread, computed key, dynamic property
      if (!/^[A-Za-z_$][\w$]*$/.test(name || '') || names.has(name)) return new Set();
      names.add(name); pairs.push([name, local]);
    }
    for (const [name, local] of pairs) add(name, local);
  } else {
    const direct = /^(?:module\.exports|exports)\.([A-Za-z_$][\w$]*)$/.exec(left);
    if (direct) add(direct[1], identifierName(right));
  }
  return proven;
}
function exactEsmBinding(root, statement, declaration, name) {
  return !statement.field('source') && !statement.children().some((child) => child.kind() === 'default')
    && declaration.kind() === 'function_declaration'
    && identifierName(declaration.field('name')) === name
    && !root.findAll({ rule: { kind: 'identifier' } }).some((n) => ['module','exports'].includes(n.text()))
    && topLevelStableFunction(root,name,true);
}

function collectCommonJsExports(root) {
  const result = [];
  for (const node of root.findAll({ rule: { kind: 'assignment_expression' } })) {
    const left = node.field('left')?.text() ?? '';
    const right = node.field('right');
    const proven = exactCommonJsBindings(root, node, left, right);
    if (left === 'module.exports' && right) {
      if (right.kind() === 'object') {
        for (const name of exportNamesFromObject(right)) result.push(nodeRecord('export', node, { name, export_type: 'commonjs', failure_binding_proven: proven.has(name) }));
      } else if (/^[A-Za-z_$][\w$]*$/.test(right.text())) {
        result.push(nodeRecord('export', node, { name: right.text(), export_type: 'commonjs', failure_binding_proven: proven.has(right.text()) }));
      }
      continue;
    }
    const direct = /^(?:module\.exports|exports)\.([A-Za-z_$][\w$]*)$/.exec(left);
    if (direct) result.push(nodeRecord('export', node, { name: direct[1], export_type: 'commonjs', failure_binding_proven: proven.has(direct[1]) }));
  }
  return result;
}

function collectEsmExports(root) {
  const result = [];
  for (const node of root.findAll({ rule: { kind: 'export_statement' } })) {
    let named = false;
    for (const child of node.namedChildren()) {
      if (['function_declaration', 'class_declaration'].includes(child.kind())) {
        const name = child.field('name')?.text();
        if (name) {
          result.push(nodeRecord('export', node, { name, export_type: 'esm', failure_binding_proven: exactEsmBinding(root,node,child,name) }));
          named = true;
        }
      }
      if (child.kind() === 'export_clause') {
        for (const specifier of child.namedChildren()) {
          const name = specifier.field('alias')?.text() ?? specifier.field('name')?.text() ?? specifier.text();
          if (name) {
            result.push(nodeRecord('export', node, { name: bounded(name, 256), export_type: 'esm' }));
            named = true;
          }
        }
      }
    }
    if (!named) result.push(nodeRecord('export', node, { name: null, export_type: 'esm' }));
  }
  return result;
}

function stableFacts(facts) {
  const unique = new Map();
  for (const fact of facts) {
    const key = JSON.stringify([fact.kind, fact.name ?? null, fact.source ?? null, fact.target ?? null, fact.parameters ?? null, fact.start_line, fact.start_column]);
    if (!unique.has(key)) unique.set(key, fact);
  }
  return [...unique.values()].sort((left, right) =>
    left.start_line - right.start_line
    || left.start_column - right.start_column
    || left.kind.localeCompare(right.kind)
    || String(left.name ?? left.target ?? left.source ?? '').localeCompare(String(right.name ?? right.target ?? right.source ?? ''))
  );
}

export function supportedStructuralLanguage(sourcePath) {
  return LANGUAGE_BY_EXTENSION[path.extname(String(sourcePath ?? '')).toLowerCase()] ?? null;
}

export async function analyzeSourceFile({ sourcePath, content } = {}) {
  const normalizedPath = String(sourcePath ?? '').trim();
  if (!normalizedPath) throw new CatalogError('Structural analyzer sourcePath is required.', 'STRUCTURAL_INPUT_INVALID');
  if (typeof content !== 'string') throw new CatalogError(`Structural analyzer content must be text: ${normalizedPath}`, 'STRUCTURAL_INPUT_INVALID');
  const language = supportedStructuralLanguage(normalizedPath);
  if (!language) return Object.freeze({ source_path: normalizedPath, status: 'UNSUPPORTED_LANGUAGE', language: null, facts: [] });

  try {
    const syntax = await parseAsync(language, content);
    const root = syntax.root();
    const errors = root.findAll({ rule: { kind: 'ERROR' } });
    if (errors.length > 0) {
      return Object.freeze({
        source_path: normalizedPath,
        status: 'PARSE_ERROR',
        language: String(language),
        facts: [],
        parse_errors: errors.slice(0, 20).map((node) => rangeRecord(node))
      });
    }

    const facts = stableFacts([
      ...collectFunctions(root),
      ...collectClasses(root),
      ...collectImports(root),
      ...collectRequires(root),
      ...collectCalls(root),
      ...collectEsmExports(root),
      ...collectCommonJsExports(root)
    ]);

    return Object.freeze({ source_path: normalizedPath, status: 'ANALYZED', language: String(language), facts });
  } catch (error) {
    throw new CatalogError(`Structural extraction failed for ${normalizedPath}: ${error?.message ?? String(error)}`, 'STRUCTURAL_EXTRACTION_FAILED');
  }
}

export async function analyzeSourceFiles(files) {
  if (!Array.isArray(files)) throw new CatalogError('Structural analyzer files must be an array.', 'STRUCTURAL_INPUT_INVALID');
  const results = [];
  for (const file of [...files].sort((a, b) => String(a?.sourcePath ?? '').localeCompare(String(b?.sourcePath ?? '')))) results.push(await analyzeSourceFile(file));
  return Object.freeze(results);
}
