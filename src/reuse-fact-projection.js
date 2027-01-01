const EXPLICIT_FAILURE_STATEMENT = /^\s*(?:fail(?:[- ]?closed)?\b|reject(?:ed|ion)?\b|block(?:ed|ing)?\b)/i;
const DO_NOT_USE_PATTERN = /\b(?:do not use|must not be used|never use|not for use|forbidden to use)\b/i;
const SIDE_EFFECT_PATTERN = /(?:\bno\b.*\bside effects?\b|\bwithout\b.*\bside effects?\b|\bdo not execute side effects?\b)/i;
const GENERIC_SKILL_PURPOSE = /(?:reusable minimal skill|を1責務の独立skillとして提供する[。.]?$)/i;

function unique(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim()))];
}

function normalizeIdentity(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function isGenericPurpose(meta) {
  const purpose = String(meta?.purpose ?? '').trim();
  const name = String(meta?.name ?? '').trim();
  if (!purpose) return true;
  if (normalizeIdentity(purpose) === normalizeIdentity(name)) return true;
  return GENERIC_SKILL_PURPOSE.test(purpose);
}

function interfaceUseWhen(contractInputs, contractOutputs) {
  if (!contractInputs.length || !contractOutputs.length) return null;
  return `Use when the required call interface matches ${contractInputs.join('; ')}.`;
}

function sentences(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .flatMap((line) => line.replace(/^\s*#+\s*/, '').trim().split(/(?<=[.!?])\s+/))
    .map((value) => value.trim())
    .filter(Boolean);
}

function sourcedStatements(sections) {
  const result = [];
  for (const file of ['design.md', 'logic.md', 'architecture.md']) {
    for (const text of sentences(sections?.[file])) result.push({ text, source: file });
  }
  return result;
}

export function projectExplicitReuseFacts({ meta, sections, structure, evidence }) {
  const statements = sourcedStatements(sections);
  const constraintStatements = (meta.constraints ?? []).map((text) => ({ text: String(text).trim(), source: 'meta.json#/constraints' }));
  const allStatements = [...constraintStatements, ...statements].filter((entry) => entry.text);
  const explicitFailureStatements = allStatements.filter((entry) => EXPLICIT_FAILURE_STATEMENT.test(entry.text));
  const sourceFailureOutputs = unique(structure?.failureStatusOutputs ?? []);
  const failureStatusRefs = unique(structure?.failureStatusSourceRefs ?? []);
  const failureSource = ['explicit failure statements', ...(sourceFailureOutputs.length ? ['ast-grep exact returned status expressions' + (failureStatusRefs.length ? ': ' + failureStatusRefs.join(', ') : '')] : [])].join(' + ');
  const doNotUseStatements = allStatements.filter((entry) => DO_NOT_USE_PATTERN.test(entry.text));
  const sideEffectStatement = allStatements.find((entry) => SIDE_EFFECT_PATTERN.test(entry.text)) ?? null;

  const contractInputs = unique(structure?.contractInputs ?? []);
  const contractOutputs = unique(structure?.contractOutputs ?? []);
  const interfaceObserved = contractInputs.length > 0 && contractOutputs.length > 0;
  const verificationPassed = evidence?.normal?.passed === true && evidence?.user?.passed === true;
  const explicitFailureTexts = unique(explicitFailureStatements.map((entry) => entry.text));
  const failureConditions = unique([...explicitFailureTexts, ...sourceFailureOutputs]);
  const genericPurpose = isGenericPurpose(meta);
  const interfaceCondition = interfaceUseWhen(contractInputs, contractOutputs);
  const useWhen = genericPurpose
    ? (interfaceCondition ? [interfaceCondition] : [])
    : (meta.purpose?.trim() ? [meta.purpose.trim()] : []);

  const applicability = {
    use_when: useWhen,
    do_not_use_when: unique(doNotUseStatements.map((entry) => entry.text)),
    preconditions: unique(meta.dependencies ?? []),
    required_context: contractInputs,
    failure_conditions: failureConditions
  };

  const contract = {
    status: interfaceObserved && verificationPassed ? 'known' : 'unknown',
    inputs: contractInputs,
    outputs: contractOutputs,
    error_behavior: failureConditions.length ? failureConditions.join(' | ') : null,
    side_effects: sideEffectStatement?.text ?? null
  };

  const derived_fields = [
    { field: 'contract.required_fields', type: 'not-recorded', source: 'current structural projection does not infer field requiredness', verified: false },
    { field: 'contract.optional_fields', type: 'not-recorded', source: 'current structural projection does not infer field optionality', verified: false }
  ];
  if (applicability.use_when.length) {
    derived_fields.push({
      field: 'applicability.use_when',
      type: 'deterministic-derived',
      source: genericPurpose ? 'ast-grep observed input interface because meta.purpose is generic' : 'meta.purpose',
      verified: false
    });
  }
  if (applicability.do_not_use_when.length) derived_fields.push({ field: 'applicability.do_not_use_when', type: 'deterministic-derived', source: 'explicit do-not-use statements from meta/design/logic/architecture', verified: false });
  if (applicability.preconditions.length) derived_fields.push({ field: 'applicability.preconditions', type: 'deterministic-derived', source: 'meta.dependencies', verified: false });
  if (applicability.required_context.length) derived_fields.push({ field: 'applicability.required_context', type: 'deterministic-derived', source: 'ast-grep exported function signatures', verified: false });
  if (applicability.failure_conditions.length) derived_fields.push({ field: 'applicability.failure_conditions', type: 'deterministic-derived', source: failureSource, verified: false });
  if (contract.status === 'known') derived_fields.push({ field: 'contract.status', type: 'deterministic-derived', source: 'ast-grep observed input/output interface + normal/user evidence PASS', verified: false });
  if (contract.error_behavior) derived_fields.push({ field: 'contract.error_behavior', type: 'deterministic-derived', source: failureSource, verified: false });
  if (contract.side_effects) derived_fields.push({ field: 'contract.side_effects', type: 'deterministic-derived', source: sideEffectStatement.source, verified: false });

  return Object.freeze({ applicability, contract, derived_fields });
}
