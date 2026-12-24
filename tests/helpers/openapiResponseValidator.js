'use strict';

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const SPEC_PATH = path.resolve(__dirname, '..', '..', 'docs', 'openapi.json');

let cachedSpec = null;
let cachedAjv = null;

/**
 * Load and cache the OpenAPI spec from disk.
 * @returns {object} the parsed OpenAPI document
 */
function loadSpec() {
  if (cachedSpec) {
    return cachedSpec;
  }
  const raw = fs.readFileSync(SPEC_PATH, 'utf8');
  cachedSpec = JSON.parse(raw);
  return cachedSpec;
}

/**
 * Reset the cached spec (useful in tests that mutate the spec file).
 */
function clearSpecCache() {
  cachedSpec = null;
  cachedAjv = null;
}

/**
 * Get a shared Ajv instance configured for OpenAPI-ish schemas.
 * @returns {import('ajv').default}
 */
function getAjv() {
  if (cachedAjv) {
    return cachedAjv;
  }
  cachedAjv = new Ajv({
    strict: false,
    allowUnionTypes: true,
    allErrors: true,
    validateFormats: false,
  });
  return cachedAjv;
}

/**
 * Resolve a JSON pointer (e.g. "#/components/schemas/Foo") against the spec.
 * @param {object} spec
 * @param {string} ref
 * @returns {*}
 */
function resolvePointer(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) {
    throw new Error(`Unsupported $ref: ${ref}`);
  }
  const parts = ref
    .slice(1)
    .split('/')
    .filter((p) => p.length > 0)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current = spec;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !(part in current)) {
      throw new Error(`Unable to resolve $ref: ${ref}`);
    }
    current = current[part];
  }
  return current;
}

/**
 * Recursively dereference all $ref pointers in a schema/object.
 * Handles circular references by returning the partially resolved object.
 * @param {object} spec
 * @param {*} node
 * @param {Set<string>} [seen]
 * @returns {*}
 */
function dereference(spec, node, seen = new Set()) {
  if (Array.isArray(node)) {
    return node.map((item) => dereference(spec, item, seen));
  }
  if (node === null || typeof node !== 'object') {
    return node;
  }
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (seen.has(ref)) {
      // Circular reference: return an empty schema to avoid infinite recursion.
      return {};
    }
    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    const target = resolvePointer(spec, ref);
    const resolved = dereference(spec, target, nextSeen);
    // Merge sibling keys (OpenAPI 3.1 allows siblings alongside $ref).
    const siblings = { ...node };
    delete siblings.$ref;
    if (Object.keys(siblings).length > 0 && resolved && typeof resolved === 'object') {
      return { ...resolved, ...siblings };
    }
    return resolved;
  }

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] = dereference(spec, value, seen);
  }
  return out;
}

/**
 * Normalize a path for matching: strip query strings and trailing slashes.
 * @param {string} p
 * @returns {string}
 */
function normalizePath(p) {
  if (!p) {
    return '/';
  }
  let result = p.split('?')[0];
  if (result.length > 1 && result.endsWith('/')) {
    result = result.replace(/\/+$/, '');
  }
  if (!result.startsWith('/')) {
    result = `/${result}`;
  }
  return result;
}

/**
 * Convert an OpenAPI path template (e.g. "/users/{id}") into a RegExp.
 * @param {string} template
 * @returns {RegExp}
 */
function pathTemplateToRegExp(template) {
  const normalized = normalizePath(template);
  const escaped = normalized
    .split('/')
    .map((segment) => {
      if (/^\{[^}]+\}$/.test(segment)) {
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${escaped}$`);
}

/**
 * Find the OpenAPI operation matching a method + concrete path.
 * @param {object} spec
 * @param {string} method
 * @param {string} requestPath
 * @returns {{ operation: object, pathItem: object, template: string } | null}
 */
function findOperation(spec, method, requestPath) {
  const paths = spec.paths || {};
  const normalized = normalizePath(requestPath);
  const upperMethod = String(method).toLowerCase();

  // Prefer exact matches first, then templated matches.
  const candidates = Object.keys(paths).sort((a, b) => {
    const aHasParams = a.includes('{');
    const bHasParams = b.includes('{');
    if (aHasParams === bHasParams) {
      return 0;
    }
    return aHasParams ? 1 : -1;
  });

  for (const template of candidates) {
    const pathItem = paths[template];
    if (!pathItem || typeof pathItem !== 'object') {
      continue;
    }
    const operation = pathItem[upperMethod];
    if (!operation) {
      continue;
    }
    if (normalizePath(template) === normalized) {
      return { operation, pathItem, template };
    }
    const regex = pathTemplateToRegExp(template);
    if (regex.test(normalized)) {
      return { operation, pathItem, template };
    }
  }
  return null;
}

/**
 * Pick the response definition for a given status code.
 * Falls back to "default" if no exact match exists.
 * @param {object} operation
 * @param {number|string} status
 * @returns {{ key: string, response: object } | null}
 */
function findResponseDefinition(operation, status) {
  const responses = operation.responses || {};
  const statusKey = String(status);

  if (responses[statusKey]) {
    return { key: statusKey, response: responses[statusKey] };
  }

  // Handle ranges like "2XX".
  const rangeKey = `${statusKey.charAt(0)}XX`;
  if (responses[rangeKey]) {
    return { key: rangeKey, response: responses[rangeKey] };
  }
  if (responses[`${statusKey.charAt(0)}xx`]) {
    return { key: `${statusKey.charAt(0)}xx`, response: responses[`${statusKey.charAt(0)}xx`] };
  }

  if (responses.default) {
    return { key: 'default', response: responses.default };
  }

  return null;
}

/**
 * Determine the JSON schema for a response, if any.
 * @param {object} spec
 * @param {object} responseDef
 * @returns {object|null}
 */
function getResponseJsonSchema(spec, responseDef) {
  if (!responseDef || typeof responseDef !== 'object') {
    return null;
  }
  const content = responseDef.content || {};
  const jsonContent = content['application/json'] || content['application/*+json'];
  if (!jsonContent || !jsonContent.schema) {
    return null;
  }
  return dereference(spec, jsonContent.schema);
}

/**
 * Extract the concrete request path from a supertest response object.
 * @param {object} res
 * @returns {string}
 */
function extractRequestPath(res) {
  if (res && res.req) {
    if (typeof res.req.path === 'string' && res.req.path.length > 0) {
      return res.req.path;
    }
    if (typeof res.req.url === 'string' && res.req.url.length > 0) {
      return res.req.url;
    }
  }
  if (res && typeof res.path === 'string') {
    return res.path;
  }
  return null;
}

/**
 * Extract the request method from a supertest response object.
 * @param {object} res
 * @returns {string|null}
 */
function extractRequestMethod(res) {
  if (res && res.req && typeof res.req.method === 'string') {
    return res.req.method;
  }
  if (res && typeof res.method === 'string') {
    return res.method;
  }
  return null;
}

/**
 * Validate a supertest response against the OpenAPI spec.
 *
 * @param {object} res - supertest response
 * @param {string} [method] - HTTP method (defaults to res.req.method)
 * @param {string} [requestPath] - concrete request path (defaults to res.req.path)
 * @param {object} [options]
 * @param {boolean} [options.skipUndocumentedStatus=false] - skip validation when the status is not documented
 * @param {boolean} [options.skipBodyValidation=false] - skip JSON body schema validation
 * @returns {true}
 * @throws {Error} when the response does not match the spec
 */
function expectValidOpenApiResponse(res, method, requestPath, options = {}) {
  const spec = loadSpec();
  const resolvedMethod = method || extractRequestMethod(res);
  const resolvedPath = requestPath || extractRequestPath(res);

  if (!res) {
    throw new Error('expectValidOpenApiResponse: response object is required');
  }
  if (!resolvedMethod) {
    throw new Error('expectValidOpenApiResponse: unable to determine request method');
  }
  if (!resolvedPath) {
    throw new Error('expectValidOpenApiResponse: unable to determine request path');
  }

  const match = findOperation(spec, resolvedMethod, resolvedPath);
  if (!match) {
    throw new Error(
      `OpenAPI validation failed: no operation found for ${resolvedMethod.toUpperCase()} ${resolvedPath}`
    );
  }

  const { operation, template } = match;
  const status = res.status;
  const responseDef = findResponseDefinition(operation, status);

  if (!responseDef) {
    if (options.skipUndocumentedStatus) {
      return true;
    }
    const documented = Object.keys(operation.responses || {}).join(', ') || '(none)';
    throw new Error(
      `OpenAPI validation failed: status ${status} is not documented for ` +
        `${resolvedMethod.toUpperCase()} ${template} (documented: ${documented})`
    );
  }

  if (options.skipBodyValidation) {
    return true;
  }

  const schema = getResponseJsonSchema(spec, responseDef.response);
  if (!schema) {
    // No JSON schema declared for this response; nothing to validate.
    return true;
  }

  const ajv = getAjv();
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    throw new Error(
      `OpenAPI validation failed: unable to compile schema for ` +
        `${resolvedMethod.toUpperCase()} ${template} (${status}): ${err.message}`
    );
  }

  const body = res.body;
  const valid = validate(body);
  if (!valid) {
    const violations = (validate.errors || [])
      .map((e) => {
        const location = e.instancePath || e.schemaPath || '(root)';
        return `  - ${location}: ${e.message}`;
      })
      .join('\n');
    throw new Error(
      `OpenAPI validation failed: response body for ` +
        `${resolvedMethod.toUpperCase()} ${template} (${status}) does not match schema:\n${violations}`
    );
  }

  return true;
}

module.exports = {
  expectValidOpenApiResponse,
  loadSpec,
  clearSpecCache,
  findOperation,
  findResponseDefinition,
  dereference,
  resolvePointer,
  normalizePath,
};