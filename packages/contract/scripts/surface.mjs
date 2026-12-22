// Dependency-free contract surface helpers shared by compat.mjs and snapshot.mjs.

export function readMessageList(source, name) {
  const match = source.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`));
  if (!match) throw new Error(`Could not read ${name} from generated/messages.ts`);
  return [...match[1].matchAll(/'([A-Za-z_]\w*)'/g)].map((entry) => entry[1]);
}

function dereference(document, node) {
  let value = node;
  const seen = new Set();
  while (value && typeof value === 'object' && typeof value.$ref === 'string' && value.$ref.startsWith('#/')) {
    if (seen.has(value.$ref)) throw new Error(`Cyclic OpenAPI reference ${value.$ref}`);
    seen.add(value.$ref);
    value = value.$ref.slice(2).split('/').reduce((current, part) => current?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], document);
  }
  return value;
}

function definitionName(document, schema) {
  return typeof schema?.$ref === 'string'
    ? schema.$ref.match(/^#\/components\/schemas\/([A-Za-z_]\w*)$/)?.[1] ?? null
    : null;
}

function toDefinitionRefs(value) {
  if (Array.isArray(value)) return value.map(toDefinitionRefs);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    key === '$ref' && typeof child === 'string' ? child.replace(/^#\/components\/schemas\//, '#/$defs/') : toDefinitionRefs(child)]));
}

export function parameterKey(parameter) {
  return `${parameter.in}:${parameter.in === 'header' ? parameter.name.toLowerCase() : parameter.name}`;
}

/** Effective path-item plus operation parameters. */
function collectParameters(openapi, item, operation) {
  const byKey = new Map();
  for (const raw of [...(item?.parameters ?? []), ...(operation?.parameters ?? [])]) {
    const parameter = dereference(openapi, raw);
    if (typeof parameter?.name !== 'string' || typeof parameter.in !== 'string') continue;
    byKey.set(parameterKey(parameter), {
      name: parameter.name,
      in: parameter.in,
      required: parameter.in === 'path' || parameter.required === true,
      schema: toDefinitionRefs(parameter.schema ?? true),
    });
  }
  return [...byKey.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, parameter]) => parameter);
}

/** Deterministically ordered, so released operations.json snapshots diff cleanly. */
export function collectOperations(openapi) {
  const operations = [];
  for (const [path, rawItem] of Object.entries(openapi.paths ?? {})) {
    const item = dereference(openapi, rawItem);
    for (const method of ['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace']) {
      const operation = item?.[method];
      if (!operation) continue;
      const request = operation.requestBody?.content?.['application/json']?.schema;
      const responses = Object.fromEntries(Object.entries(operation.responses ?? {}).map(([status, rawResponse]) => {
        const response = dereference(openapi, rawResponse);
        return [status, definitionName(openapi, response?.content?.['application/json']?.schema)];
      }).sort(([left], [right]) => left.localeCompare(right)));
      operations.push({ operationId: operation.operationId, method: method.toUpperCase(), path,
        parameters: collectParameters(openapi, item, operation),
        request: definitionName(openapi, request), responses });
    }
  }
  return operations.sort((left, right) => `${left.method} ${left.path}`.localeCompare(`${right.method} ${right.path}`));
}
