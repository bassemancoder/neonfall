import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { collectOperations, parameterKey, readMessageList } from './surface.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const contractDir = join(root, 'packages/contract');

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function readCurrentContract(baseDir = root) {
  const generated = join(baseDir, 'packages/contract/src/generated');
  const protocolSource = readFileSync(join(baseDir, 'packages/core/src/net/protocol.ts'), 'utf8');
  const protocolVersion = Number(protocolSource.match(/export const NETWORK_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/)?.[1]);
  const minProtocolVersion = Number(protocolSource.match(/export const MIN_NETWORK_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/)?.[1]);
  if (!Number.isInteger(protocolVersion)) throw new Error('Could not read NETWORK_PROTOCOL_VERSION');
  if (!Number.isInteger(minProtocolVersion)) throw new Error('Could not read MIN_NETWORK_PROTOCOL_VERSION');
  const openapi = readJson(join(generated, 'openapi.json'));
  const messagesSource = readFileSync(join(generated, 'messages.ts'), 'utf8');
  return {
    schema: readJson(join(generated, 'schema.json')),
    operations: collectOperations(openapi),
    clientMessages: readMessageList(messagesSource, 'clientMessages'),
    serverMessages: readMessageList(messagesSource, 'serverMessages'),
    protocolVersion,
    minProtocolVersion,
    apiVersion: openapi.info?.version,
  };
}

export function findLatestBaseline(baseDir = root) {
  const released = join(baseDir, 'packages/contract/released');
  if (!existsSync(released)) return null;
  const versions = readdirSync(released, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .sort((left, right) => right - left);
  for (const version of versions) {
    const dir = join(released, String(version));
    const manifest = join(dir, 'manifest.json');
    const schema = join(dir, 'schema.json');
    const operations = join(dir, 'operations.json');
    const messages = join(dir, 'messages.json');
    if ([manifest, schema, operations, messages].every(existsSync)) {
      const metadata = readJson(manifest);
      return {
        ...metadata,
        schema: readJson(schema),
        operations: readJson(operations),
        ...readJson(messages),
        dir,
      };
    }
    throw new Error(`Released contract ${version} is incomplete in ${dir}`);
  }
  return null;
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function schemaFor(document, schema) {
  let current = schema;
  const names = [];
  while (current && typeof current === 'object' && !Array.isArray(current) && current.$ref) {
    const name = current.$ref.match(/^#\/\$defs\/([A-Za-z_]\w*)$/)?.[1];
    if (!name) return { schema: current, names };
    if (names.includes(name)) return { schema: current, names, cycle: name };
    names.push(name);
    current = document.$defs?.[name];
    if (current === undefined) return { schema: undefined, names };
  }
  return { schema: current, names };
}

function quotedPath(path, segment) {
  return `${path}/${String(segment).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function typeSet(schema) {
  if (schema === false) return new Set();
  if (!schema || typeof schema !== 'object' || schema.type === undefined) return null;
  return new Set(Array.isArray(schema.type) ? schema.type : [schema.type]);
}

function literals(schema) {
  if (schema === false) return new Set();
  if (!schema || typeof schema !== 'object') return null;
  if ('const' in schema) return new Set([stable(schema.const)]);
  if (Array.isArray(schema.enum)) return new Set(schema.enum.map(stable));
  return null;
}

function subset(left, right) {
  return [...left].every((value) => right.has(value));
}

function numberRelation(oldValue, newValue, lower, oldExclusive = false, newExclusive = false) {
  if (oldValue === undefined) return newValue === undefined ? 0 : 1;
  if (newValue === undefined) return -1;
  if (newValue !== oldValue) return lower ? Math.sign(newValue - oldValue) : Math.sign(oldValue - newValue);
  if (oldExclusive === newExclusive) return 0;
  return newExclusive ? 1 : -1;
}

function multipleRelation(oldValue, newValue) {
  if (oldValue === undefined) return newValue === undefined ? 0 : 1;
  if (newValue === undefined) return -1;
  if (oldValue === newValue) return 0;
  const ratio = newValue / oldValue;
  const reverse = oldValue / newValue;
  if (Number.isInteger(ratio)) return 1;
  if (Number.isInteger(reverse)) return -1;
  return 2;
}

function branchKey(document, branch, discriminator) {
  const resolved = schemaFor(document, branch).schema;
  if (discriminator && resolved && typeof resolved === 'object') {
    const tag = literals(resolved.properties?.[discriminator]);
    if (tag?.size) return `tag:${[...tag].sort().join('|')}`;
  }
  if (branch?.$ref) return `ref:${branch.$ref}`;
  return stable(resolved ?? branch);
}

function isAnnotation(key) {
  return key.startsWith('x-') || ['description', 'title', 'examples', 'deprecated', '$comment', 'default'].includes(key);
}

// Keys of these maps are property/definition names and literal data, never annotations.
const SCHEMA_MAP_KEYWORDS = new Set(['properties', 'patternProperties', '$defs', 'dependentSchemas']);
const LITERAL_KEYWORDS = new Set(['const', 'enum', 'required', 'discriminator']);

function withoutAnnotations(schema) {
  if (Array.isArray(schema)) return schema.map(withoutAnnotations);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema)
    .filter(([key]) => !isAnnotation(key))
    .map(([key, child]) => [key, LITERAL_KEYWORDS.has(key) ? child
      : SCHEMA_MAP_KEYWORDS.has(key) ? schemaMapWithoutAnnotations(child) : withoutAnnotations(child)]));
}

function schemaMapWithoutAnnotations(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return map;
  return Object.fromEntries(Object.entries(map).map(([name, schema]) => [name, withoutAnnotations(schema)]));
}

function contractSurface(contract) {
  return {
    definitions: schemaMapWithoutAnnotations(contract.schema?.$defs ?? {}),
    operations: [...(contract.operations ?? [])].map((operation) => ({
      ...operation,
      parameters: operation.parameters?.map((parameter) => ({ ...parameter, schema: withoutAnnotations(parameter.schema) })),
    })).sort((left, right) =>
      `${left.method} ${left.path}`.localeCompare(`${right.method} ${right.path}`)),
    clientMessages: contract.clientMessages ?? [],
    serverMessages: contract.serverMessages ?? [],
  };
}

export function contractsEqual(left, right) {
  return stable(contractSurface(left)) === stable(contractSurface(right));
}

export function selectCompatibilityBaseline(current, newest, minimum) {
  return contractsEqual(current, newest) ? minimum ?? newest : newest;
}

export function findCompatibilityBaseline(baseDir = root) {
  const newest = findLatestBaseline(baseDir);
  if (!newest) return null;
  const current = readCurrentContract(baseDir);
  if (!contractsEqual(current, newest)) return newest;
  const released = join(baseDir, 'packages/contract/released', String(current.minProtocolVersion));
  const minimum = current.minProtocolVersion === newest.protocolVersion
    ? newest
    : existsSync(released) ? readBaselineAt(current.minProtocolVersion, baseDir) : null;
  return selectCompatibilityBaseline(current, newest, minimum);
}

function readBaselineAt(version, baseDir) {
  const dir = join(baseDir, 'packages/contract/released', String(version));
  const files = ['manifest.json', 'schema.json', 'operations.json', 'messages.json'];
  if (!files.every((name) => existsSync(join(dir, name)))) {
    throw new Error(`Released contract ${version} is incomplete in ${dir}`);
  }
  return {
    ...readJson(join(dir, 'manifest.json')),
    schema: readJson(join(dir, 'schema.json')),
    operations: readJson(join(dir, 'operations.json')),
    ...readJson(join(dir, 'messages.json')),
    dir,
  };
}

function compareSchemaPair(oldDocument, newDocument, oldInput, newInput, direction, path, report, seen = new Set()) {
  const oldResolved = schemaFor(oldDocument, oldInput);
  const newResolved = schemaFor(newDocument, newInput);
  const oldSchema = oldResolved.schema;
  const newSchema = newResolved.schema;
  if (oldResolved.cycle || newResolved.cycle) {
    const cycleKey = `${oldResolved.cycle ?? ''}:${newResolved.cycle ?? ''}:${direction}`;
    if (seen.has(cycleKey)) return;
    seen.add(cycleKey);
    return;
  }
  const refs = `${oldResolved.names.join('.')}:${newResolved.names.join('.')}:${direction}`;
  if (oldResolved.names.length || newResolved.names.length) {
    if (seen.has(refs)) return;
    seen.add(refs);
  }
  const issue = (message, at = path, severity = 'breaking') => report(at, direction, message, severity);

  if (oldSchema === undefined || newSchema === undefined) {
    if (oldSchema !== newSchema) issue('referenced definition is missing');
    return;
  }
  if (oldSchema === false || newSchema === false) {
    if (oldSchema !== newSchema && (direction === 'inbound' ? newSchema === false : oldSchema === false)) {
      issue(direction === 'inbound' ? 'current schema newly forbids this value' : 'current schema widens a previously forbidden value');
    }
    return;
  }
  if (oldSchema === true || newSchema === true) {
    if (oldSchema !== newSchema && (direction === 'inbound' ? oldSchema === true : newSchema === true)) {
      issue(direction === 'inbound' ? 'current schema narrows an unconstrained value' : 'current schema widens an unconstrained value');
    }
    return;
  }

  const oldTypes = typeSet(oldSchema);
  const newTypes = typeSet(newSchema);
  if (oldTypes && newTypes && !subset(oldTypes, newTypes) && direction === 'inbound') issue('current type set is narrower');
  if (oldTypes && newTypes && !subset(newTypes, oldTypes) && direction === 'outbound') issue('current type set is wider');
  if (!oldTypes && newTypes && direction === 'inbound') issue('current type constraint narrows an unconstrained schema');
  if (oldTypes && !newTypes && direction === 'outbound') issue('current type constraint is wider than the released schema');

  const oldLiterals = literals(oldSchema);
  const newLiterals = literals(newSchema);
  if (oldLiterals && newLiterals && !subset(oldLiterals, newLiterals) && direction === 'inbound') issue('current enum/const accepts fewer values');
  if (oldLiterals && newLiterals && !subset(newLiterals, oldLiterals) && direction === 'outbound') issue('current enum/const accepts values unknown to released clients');
  if (!oldLiterals && newLiterals && direction === 'inbound') issue('current enum/const narrows an unconstrained schema');
  if (oldLiterals && !newLiterals && direction === 'outbound') issue('current enum/const widens the released schema');

  const oldBranches = oldSchema.oneOf ?? oldSchema.anyOf;
  const newBranches = newSchema.oneOf ?? newSchema.anyOf;
  if (Boolean(oldBranches) !== Boolean(newBranches) || (oldSchema.oneOf && newSchema.anyOf) || (oldSchema.anyOf && newSchema.oneOf)) {
    issue('oneOf/anyOf composition changed');
  } else if (oldBranches && newBranches) {
    const oldDiscriminator = oldSchema.discriminator?.propertyName;
    const newDiscriminator = newSchema.discriminator?.propertyName;
    if (stable(oldSchema.discriminator) !== stable(newSchema.discriminator)) issue('discriminator mapping changed');
    const oldByKey = new Map(oldBranches.map((branch) => [branchKey(oldDocument, branch, oldDiscriminator), branch]));
    const newByKey = new Map(newBranches.map((branch) => [branchKey(newDocument, branch, newDiscriminator), branch]));
    for (const [key, branch] of oldByKey) {
      if (!newByKey.has(key) && direction === 'inbound') issue(`current union removed branch ${key}`, quotedPath(path, 'oneOf'));
      if (newByKey.has(key)) compareSchemaPair(oldDocument, newDocument, branch, newByKey.get(key), direction,
        quotedPath(quotedPath(path, 'oneOf'), key), report, new Set(seen));
    }
    for (const key of newByKey.keys()) {
      if (!oldByKey.has(key) && direction === 'outbound') issue(`current union added branch ${key}`, quotedPath(path, 'oneOf'));
    }
  }

  const oldRequired = new Set(oldSchema.required ?? []);
  const newRequired = new Set(newSchema.required ?? []);
  const changedRequired = direction === 'inbound'
    ? [...newRequired].filter((name) => !oldRequired.has(name))
    : [...oldRequired].filter((name) => !newRequired.has(name));
  for (const name of changedRequired) {
    issue(direction === 'inbound' ? `property ${name} became required` : `required property ${name} became optional`, quotedPath(path, 'required'));
  }

  const oldProperties = oldSchema.properties ?? {};
  const newProperties = newSchema.properties ?? {};
  for (const [name, oldProperty] of Object.entries(oldProperties)) {
    const propertyPath = quotedPath(quotedPath(path, 'properties'), name);
    if (!(name in newProperties)) {
      if (direction === 'outbound') issue(`current output removed property ${name}`, propertyPath);
      else if (oldRequired.has(name)) issue(`required inbound property ${name} was removed` , propertyPath);
      else if (newSchema.additionalProperties && typeof newSchema.additionalProperties === 'object') {
        issue(`removed inbound property ${name} is now checked as an additional property`, propertyPath);
      } else issue(`optional inbound property ${name} was removed and will be stripped`, propertyPath, 'warning');
      continue;
    }
    compareSchemaPair(oldDocument, newDocument, oldProperty, newProperties[name], direction, propertyPath, report, new Set(seen));
  }
  if (direction === 'inbound') {
    for (const [name, newProperty] of Object.entries(newProperties)) {
      if (name in oldProperties) continue;
      const propertyPath = quotedPath(quotedPath(path, 'properties'), name);
      if (newRequired.has(name)) issue(`new inbound property ${name} is required`, propertyPath);
      // Released validators strip undeclared fields, so a new `false` property rejects input they accepted.
      else if (schemaFor(newDocument, newProperty).schema === false) issue(`new inbound property ${name} is forbidden`, propertyPath);
    }
  }

  for (const lower of [true, false]) {
    const valueKey = lower ? 'minimum' : 'maximum';
    const exclusiveKey = lower ? 'exclusiveMinimum' : 'exclusiveMaximum';
    const getBound = (schema) => {
      const candidates = [
        ...(schema[valueKey] === undefined ? [] : [{ value: schema[valueKey], exclusive: false, key: valueKey }]),
        ...(schema[exclusiveKey] === undefined ? [] : [{ value: schema[exclusiveKey], exclusive: true, key: exclusiveKey }]),
      ];
      return candidates.reduce((best, candidate) => {
        if (!best) return candidate;
        const relation = numberRelation(best.value, candidate.value, lower, best.exclusive, candidate.exclusive);
        return relation > 0 ? candidate : best;
      }, undefined);
    };
    const oldBound = getBound(oldSchema);
    const newBound = getBound(newSchema);
    const relation = numberRelation(oldBound?.value, newBound?.value, lower, oldBound?.exclusive, newBound?.exclusive);
    if ((direction === 'inbound' && relation > 0) || (direction === 'outbound' && relation < 0)) {
      issue(`${newBound?.key ?? oldBound?.key} ${direction === 'inbound' ? 'narrows' : 'widens'} the accepted range`,
        quotedPath(path, newBound?.key ?? oldBound?.key));
    }
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']) {
    if (!(key in oldSchema) && !(key in newSchema)) continue;
    const minimum = key.startsWith('min');
    const relation = numberRelation(oldSchema[key], newSchema[key], minimum);
    if ((direction === 'inbound' && relation > 0) || (direction === 'outbound' && relation < 0)) {
      issue(`${key} ${direction === 'inbound' ? 'narrows' : 'widens'} the accepted range`, quotedPath(path, key));
    }
  }
  const multiple = multipleRelation(oldSchema.multipleOf, newSchema.multipleOf);
  if ((direction === 'inbound' && multiple > 0) || (direction === 'outbound' && multiple < 0) || multiple === 2) {
    issue('multipleOf changed incompatibly or is not provably compatible', quotedPath(path, 'multipleOf'));
  }

  if (oldSchema.pattern !== newSchema.pattern &&
      ((direction === 'inbound' && newSchema.pattern !== undefined) || (direction === 'outbound' && oldSchema.pattern !== undefined))) {
    issue('pattern changed incompatibly', quotedPath(path, 'pattern'));
  }
  if (oldSchema.uniqueItems !== newSchema.uniqueItems &&
      ((direction === 'inbound' && newSchema.uniqueItems === true) || (direction === 'outbound' && oldSchema.uniqueItems === true))) {
    issue('uniqueItems became more restrictive', quotedPath(path, 'uniqueItems'));
  }

  for (const key of ['items', 'additionalProperties', 'propertyNames']) {
    const oldChild = oldSchema[key] ?? (key === 'additionalProperties' || key === 'items' || key === 'propertyNames' ? true : undefined);
    const newChild = newSchema[key] ?? (key === 'additionalProperties' || key === 'items' || key === 'propertyNames' ? true : undefined);
    if (oldChild !== undefined && newChild !== undefined) {
      compareSchemaPair(oldDocument, newDocument, oldChild, newChild, direction, quotedPath(path, key), report, new Set(seen));
    }
  }
  const oldPrefix = oldSchema.prefixItems ?? [];
  const newPrefix = newSchema.prefixItems ?? [];
  const prefixCount = Math.max(oldPrefix.length, newPrefix.length);
  for (let index = 0; index < prefixCount; index++) {
    if (index >= oldPrefix.length && direction === 'outbound') issue(`current tuple added position ${index}`, quotedPath(path, 'prefixItems'));
    else if (index >= newPrefix.length && direction === 'inbound') issue(`current tuple removed position ${index}`, quotedPath(path, 'prefixItems'));
    else if (index < oldPrefix.length && index < newPrefix.length) {
      compareSchemaPair(oldDocument, newDocument, oldPrefix[index], newPrefix[index], direction,
        quotedPath(quotedPath(path, 'prefixItems'), index), report, new Set(seen));
    }
  }

  const keys = new Set([...Object.keys(oldSchema), ...Object.keys(newSchema)]);
  for (const key of keys) {
    if (isAnnotation(key) || [
      '$ref', 'type', 'properties', 'required', 'additionalProperties', 'items', 'prefixItems', 'minItems', 'maxItems',
      'uniqueItems', 'enum', 'const', 'oneOf', 'anyOf', 'discriminator', 'minimum', 'maximum', 'exclusiveMinimum',
      'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'minProperties', 'maxProperties', 'propertyNames',
    ].includes(key)) continue;
    if (stable(oldSchema[key]) !== stable(newSchema[key])) issue(`unsupported schema keyword ${key} changed; compatibility is unknown`, quotedPath(path, key));
  }
}

function normalizeAllowPath(value) {
  return String(value).replace(/^\/+|\/+$/g, '').replace(/~1/g, '/').replace(/~0/g, '~');
}

function allowMatches(entryPath, diagnosticPath) {
  const normalized = normalizeAllowPath(entryPath);
  const path = normalizeAllowPath(diagnosticPath);
  const definitionName = path.match(/^definitions\/([^/]+)/)?.[1];
  return path === normalized || path.startsWith(`${normalized}/`) || normalized === definitionName || normalized === `definitions/${definitionName}`;
}

export function compareContracts(baseline, current, allowlist = []) {
  const diagnostics = [];
  const used = new Set();
  const entries = allowlist.map((entry, index) => {
    if (!entry || typeof entry.path !== 'string' || !['inbound', 'outbound'].includes(entry.direction) ||
        typeof entry.reason !== 'string' || !entry.reason.trim()) {
      diagnostics.push({ severity: 'breaking', direction: 'inbound', path: `allowlist/${index}`, message: 'invalid allowlist entry; path, direction, and non-empty reason are required' });
      return null;
    }
    return { ...entry, index };
  });
  const report = (path, direction, message, severity = 'breaking') => {
    const allow = entries.find((entry) => entry && entry.direction === direction && allowMatches(entry.path, path));
    if (allow) {
      used.add(allow.index);
      return;
    }
    diagnostics.push({ severity, direction, path, message });
  };
  const oldDefs = baseline.schema?.$defs ?? {};
  const newDefs = current.schema?.$defs ?? {};
  const compareNamedDefinitions = (oldName, newName, direction, path = `definitions/${oldName}`) => {
    if (!(oldName in oldDefs) || !(newName in newDefs)) {
      report(path, direction, `payload definition ${oldName === newName ? oldName : `${oldName} -> ${newName}`} is missing from ${oldName in oldDefs ? 'current' : 'released'} schema`);
      return;
    }
    compareSchemaPair(baseline.schema, current.schema, { $ref: `#/$defs/${oldName}` },
      { $ref: `#/$defs/${newName}` }, direction, path, report);
  };
  const compareDefinition = (name, direction) => compareNamedDefinitions(name, name, direction);

  if ('ClientMessage' in oldDefs && 'ClientMessage' in newDefs) compareDefinition('ClientMessage', 'inbound');
  if ('ServerMessage' in oldDefs && 'ServerMessage' in newDefs) compareDefinition('ServerMessage', 'outbound');
  for (const name of baseline.clientMessages ?? []) {
    if (!(current.clientMessages ?? []).includes(name)) report(`definitions/${name}`, 'inbound', `client message ${name} is no longer accepted`);
    compareDefinition(name, 'inbound');
  }
  for (const name of baseline.serverMessages ?? []) if (name in oldDefs && name in newDefs) compareDefinition(name, 'outbound');
  for (const name of current.serverMessages ?? []) {
    if (!(baseline.serverMessages ?? []).includes(name)) {
      report(`definitions/${name}`, 'outbound', `new server message ${name} may be unknown to released clients`);
    }
  }

  const oldOperations = new Map((baseline.operations ?? []).map((operation) => [`${operation.method} ${operation.path}`, operation]));
  const newOperations = new Map((current.operations ?? []).map((operation) => [`${operation.method} ${operation.path}`, operation]));
  for (const [key, oldOperation] of oldOperations) {
    const operationPath = `operations/${key}`;
    const newOperation = newOperations.get(key);
    if (!newOperation) {
      report(operationPath, 'inbound', 'released HTTP operation was removed');
      report(operationPath, 'outbound', 'released HTTP operation was removed');
      continue;
    }
    if (oldOperation.operationId !== newOperation.operationId) {
      report(operationPath, 'inbound', 'HTTP operationId changed');
      report(operationPath, 'outbound', 'HTTP operationId changed');
    }
    if (oldOperation.parameters === undefined) {
      report(`${operationPath}/parameters`, 'inbound', 'released operation has no parameter metadata; parameter compatibility is unchecked', 'warning');
    } else {
      const oldParameters = new Map(oldOperation.parameters.map((parameter) => [parameterKey(parameter), parameter]));
      const newParameters = new Map((newOperation.parameters ?? []).map((parameter) => [parameterKey(parameter), parameter]));
      for (const [key, oldParameter] of oldParameters) {
        const parameterPath = `${operationPath}/parameters/${key}`;
        const newParameter = newParameters.get(key);
        if (!newParameter) {
          report(parameterPath, 'inbound', `HTTP parameter ${key} was removed and will be ignored`, 'warning');
          continue;
        }
        if (!oldParameter.required && newParameter.required) report(parameterPath, 'inbound', `HTTP parameter ${key} became required`);
        compareSchemaPair(baseline.schema, current.schema, oldParameter.schema ?? true, newParameter.schema ?? true, 'inbound',
          parameterPath, report);
      }
      for (const [key, newParameter] of newParameters) {
        if (!oldParameters.has(key) && newParameter.required) {
          report(`${operationPath}/parameters/${key}`, 'inbound', `new HTTP parameter ${key} is required`);
        }
      }
    }
    if (newOperation.request && oldOperation.request) {
      compareNamedDefinitions(oldOperation.request, newOperation.request, 'inbound', `${operationPath}/request`);
    } else if (oldOperation.request && !newOperation.request) {
      report(`${operationPath}/request`, 'inbound', 'HTTP request body schema was removed; compatibility is unknown');
    } else if (newOperation.request && !oldOperation.request) {
      report(`${operationPath}/request`, 'inbound', 'HTTP operation added a request body');
      compareDefinition(newOperation.request, 'inbound');
    }
    const oldResponses = oldOperation.responses ?? {};
    const newResponses = newOperation.responses ?? {};
    for (const [status, oldName] of Object.entries(oldResponses)) {
      const responsePath = `${operationPath}/responses/${status}`;
      if (!(status in newResponses)) {
        report(responsePath, 'outbound', 'HTTP response status was removed');
      } else if (oldName && newResponses[status]) {
        compareNamedDefinitions(oldName, newResponses[status], 'outbound', responsePath);
      } else if (oldName && !newResponses[status]) {
        report(responsePath, 'outbound', 'HTTP response body was removed');
      } else if (!oldName && newResponses[status]) {
        report(responsePath, 'outbound', 'HTTP response body was added');
        compareDefinition(newResponses[status], 'outbound');
      }
    }
    for (const status of Object.keys(newResponses)) {
      if (!(status in oldResponses)) report(`${operationPath}/responses/${status}`, 'outbound', 'HTTP response status was added');
    }
  }

  for (const entry of entries) {
    if (entry && !used.has(entry.index)) diagnostics.push({ severity: 'breaking', direction: entry.direction,
      path: entry.path, message: `stale allowlist entry: ${entry.reason}` });
  }
  const unique = [...new Map(diagnostics.map((item) => [`${item.severity}:${item.direction}:${item.path}:${item.message}`, item])).values()];
  return {
    compatible: !unique.some((item) => item.severity === 'breaking'),
    diagnostics: unique,
  };
}

export function readAllowlist(file = join(contractDir, 'compat-allow.yaml')) {
  if (!existsSync(file)) return [];
  const document = parse(readFileSync(file, 'utf8'));
  if (document === null || document === undefined) return [];
  if (!Array.isArray(document)) throw new Error(`${file}: expected a YAML list`);
  return document;
}

function main() {
  const baseline = findCompatibilityBaseline(root);
  if (!baseline) {
    console.log('No released contract baseline exists; compatibility check skipped.');
    return;
  }
  const current = readCurrentContract(root);
  const result = compareContracts(baseline, current, readAllowlist());
  if (result.diagnostics.length) {
    for (const item of result.diagnostics) {
      console.error(`${item.severity.toUpperCase()} ${item.direction} ${item.path}: ${item.message}`);
    }
  }
  if (!result.compatible) {
    console.error(`Contract compatibility failed against protocol ${baseline.protocolVersion} (current ${current.protocolVersion}).`);
    process.exitCode = 1;
    return;
  }
  const warnings = result.diagnostics.filter((item) => item.severity === 'warning').length;
  console.log(`Contract compatible with protocol ${baseline.protocolVersion} (${current.protocolVersion} current); ${warnings} warning(s), ${result.diagnostics.length} diagnostic(s).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
