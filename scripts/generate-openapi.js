#!/usr/bin/env node
'use strict';

/**
 * Generate docs/openapi.json and docs/openapi.yaml from route JSDoc annotations.
 * Run this after modifying route annotations and commit the result.
 * 
 * Guarantees byte-stable (deterministic) output so the committed spec is meaningful
 * and CI staleness detection is non-flaky.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { spec, publicSpec, sortObjectKeys } = require('../src/config/openapi');
const schemaRegistry = require('../src/middleware/schemaRegistry');

/**
 * Convert a JSON Schema (draft-07 style, as used by ajv) into an OpenAPI 3.0
 * compatible schema. OpenAPI 3.0 does not support `$schema`, `$id`, or
 * `nullable`-less `type: ['string', 'null']` unions, so we normalise the
 * common cases while preserving structure.
 *
 * @param {*} schema
 * @returns {*}
 */
function toOpenApiSchema(schema) {
  if (Array.isArray(schema)) {
    return schema.map(toOpenApiSchema);
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === '$id') {
      continue;
    }
    if (key === 'type' && Array.isArray(value)) {
      const nonNull = value.filter((t) => t !== 'null');
      if (value.includes('null')) {
        out.nullable = true;
      }
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (nonNull.length > 1) {
        out.type = nonNull;
      }
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object') {
      const props = {};
      for (const propName of Object.keys(value).sort()) {
        props[propName] = toOpenApiSchema(value[propName]);
      }
      out.properties = props;
      continue;
    }
    if (key === 'items' || key === 'additionalProperties' || key === 'not') {
      out[key] = typeof value === 'object' ? toOpenApiSchema(value) : value;
      continue;
    }
    if (['allOf', 'anyOf', 'oneOf'].includes(key) && Array.isArray(value)) {
      out[key] = value.map(toOpenApiSchema);
      continue;
    }
    if (key === 'required' && Array.isArray(value)) {
      out.required = [...value].sort();
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Collect all registered schemas from the schema registry, keyed by name.
 * The registry may expose either a Map or a plain object depending on version.
 *
 * @returns {Object<string, object>}
 */
function collectRegisteredSchemas() {
  const collected = {};
  const candidates = [];

  if (schemaRegistry && typeof schemaRegistry.getAllSchemas === 'function') {
    candidates.push(schemaRegistry.getAllSchemas());
  }
  if (schemaRegistry && typeof schemaRegistry.getSchemas === 'function') {
    candidates.push(schemaRegistry.getSchemas());
  }
  if (schemaRegistry && schemaRegistry.schemas) {
    candidates.push(schemaRegistry.schemas);
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate instanceof Map) {
      for (const [name, schema] of candidate.entries()) {
        if (schema && typeof schema === 'object') {
          collected[name] = schema;
        }
      }
    } else if (typeof candidate === 'object') {
      for (const [name, schema] of Object.entries(candidate)) {
        if (schema && typeof schema === 'object') {
          collected[name] = schema;
        }
      }
    }
  }

  return collected;
}

/**
 * Merge registered ajv schemas into the OpenAPI spec as reusable components
 * and attach them to matching operations (body/query/params) where the route
 * declares a schema name via `x-schema` or `x-request-schema`.
 *
 * @param {object} openApiSpec
 * @returns {object}
 */
function attachRegisteredSchemas(openApiSpec) {
  const registered = collectRegisteredSchemas();
  const names = Object.keys(registered).sort();
  if (names.length === 0) {
    return openApiSpec;
  }

  openApiSpec.components = openApiSpec.components || {};
  openApiSpec.components.schemas = openApiSpec.components.schemas || {};

  for (const name of names) {
    openApiSpec.components.schemas[name] = toOpenApiSchema(registered[name]);
  }

  const paths = openApiSpec.paths || {};
  for (const pathKey of Object.keys(paths)) {
    const pathItem = paths[pathKey];
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const method of Object.keys(pathItem)) {
      const operation = pathItem[method];
      if (!operation || typeof operation !== 'object') continue;

      const schemaRefs = operation['x-request-schema'] || operation['x-schema'];
      if (!schemaRefs || typeof schemaRefs !== 'object') continue;

      const applyRef = (target, schemaName) => {
        if (!schemaName || !registered[schemaName]) return;
        target.schema = { $ref: `#/components/schemas/${schemaName}` };
      };

      if (schemaRefs.body && operation.requestBody && operation.requestBody.content) {
        for (const mediaType of Object.keys(operation.requestBody.content)) {
          applyRef(operation.requestBody.content[mediaType], schemaRefs.body);
        }
      }
      if (schemaRefs.query && Array.isArray(operation.parameters)) {
        for (const param of operation.parameters) {
          if (param && param.in === 'query') {
            applyRef(param, schemaRefs.query);
          }
        }
      }
      if (schemaRefs.params && Array.isArray(operation.parameters)) {
        for (const param of operation.parameters) {
          if (param && param.in === 'path') {
            applyRef(param, schemaRefs.params);
          }
        }
      }

      delete operation['x-request-schema'];
      delete operation['x-schema'];
    }
  }

  return openApiSpec;
}

/**
 * Convert the generated OpenAPI spec into a Postman collection and write it
 * deterministically to examples/Stellar-Micro-Donation-API.postman_collection.json.
 *
 * @param {object} openapiSpec - The deterministically sorted OpenAPI spec object.
 * @returns {Promise<void>}
 */
async function generatePostmanCollection(openapiSpec) {
  const converter = require('openapi-to-postmanv2');
  const collectionPath = path.join(
    __dirname,
    '../examples/Stellar-Micro-Donation-API.postman_collection.json'
  );

  const conversionResult = await new Promise((resolve, reject) => {
    converter.convert(
      { type: 'json', data: openapiSpec },
      { schemaFaker: true, requestNameSource: 'Fallback' },
      (err, result) => {
        if (err) return reject(err);
        resolve(result);
      }
    );
  });

  if (!conversionResult || conversionResult.result === false) {
    const reason = conversionResult && conversionResult.reason
      ? conversionResult.reason
      : 'unknown error';
    throw new Error(`Failed to convert OpenAPI spec to Postman collection: ${reason}`);
  }

  const collection = conversionResult.output[0].data;
  // Normalize volatile fields so output is byte-stable across runs.
  if (collection.info) {
    delete collection.info._postman_id;
    delete collection.info.updatedAt;
  }
  const stableCollection = sortObjectKeys(collection);
  fs.writeFileSync(collectionPath, JSON.stringify(stableCollection, null, 2) + '\n');
  console.log('✓ Generated examples/Stellar-Micro-Donation-API.postman_collection.json');
}

/**
 * Attempt to locate the source file and line for a YAML parse error.
 *
 * swagger-jsdoc parses each route file's @openapi block individually, but the
 * resulting error message only contains a line number relative to the block.
 * We scan route files for @openapi blocks and try to parse each one so we can
 * report the offending file path and the absolute line number.
 *
 * @param {Error} err - The error thrown during spec generation.
 * @returns {string|null} A human-readable location string, or null if unknown.
 */
function locateYamlError(err) {
  const message = String((err && err.message) || err || '');
  const lineMatch = message.match(/at line (\d+), column (\d+)/i);
  if (!lineMatch) {
    return null;
  }
  const targetLine = parseInt(lineMatch[1], 10);

  const routesDir = path.join(__dirname, '../src/routes');
  let files = [];
  try {
    files = collectJsFiles(routesDir);
  } catch (e) {
    return null;
  }

  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (e) {
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!/@openapi\b/.test(lines[i])) {
        continue;
      }
      // Collect the JSDoc block starting at this line.
      const blockLines = [];
      let j = i;
      // Find the start of the comment block (walk back to the opening /**).
      let start = i;
      while (start > 0 && !/\/\*\*/.test(lines[start])) {
        start--;
      }
      // Collect until the closing */.
      let end = start;
      while (end < lines.length && !/\*\//.test(lines[end])) {
        end++;
      }
      // Extract the YAML portion (strip leading " * ").
      const yamlLines = [];
      let yamlStartLine = -1;
      for (let k = start; k <= end && k < lines.length; k++) {
        const stripped = lines[k].replace(/^\s*\*\s?/, '');
        if (yamlStartLine === -1 && /@openapi\b/.test(lines[k])) {
          yamlStartLine = k;
          continue;
        }
        if (yamlStartLine !== -1) {
          yamlLines.push(stripped);
        }
      }
      if (yamlStartLine === -1) {
        continue;
      }
      const yamlText = yamlLines.join('\n');
      try {
        yaml.load(yamlText);
      } catch (parseErr) {
        const blockLineMatch = String(parseErr.message || '').match(/at line (\d+), column (\d+)/i);
        if (blockLineMatch) {
          const blockLine = parseInt(blockLineMatch[1], 10);
          // The YAML text starts on the line after @openapi.
          const absoluteLine = yamlStartLine + blockLine + 1;
          return `${file}:${absoluteLine} (${parseErr.message.split('\n')[0]})`;
        }
      }
    }
  }

  return null;
}

/**
 * Recursively collect .js files under a directory.
 * @param {string} dir
 * @returns {string[]}
 */
function collectJsFiles(dir) {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

const publicFlag = process.argv.indexOf('--public');
if (publicFlag !== -1) {
  const output = process.argv[publicFlag + 1];
  if (!output || output.startsWith('-')) throw new Error('Usage: generate-openapi.js --public <output.json>');
  fs.writeFileSync(output, JSON.stringify(sortObjectKeys(attachRegisteredSchemas(publicSpec)), null, 2) + '\n');
  return;
}

// Ensure deterministic output by sorting all object keys
let stableSpec;
try {
  stableSpec = sortObjectKeys(attachRegisteredSchemas(spec));
} catch (err) {
  const location = locateYamlError(err);
  if (location) {
    console.error(`ERROR: Failed to generate OpenAPI spec. YAML parse error in ${location}`);
  } else {
    console.error(`ERROR: Failed to generate OpenAPI spec: ${err && err.message ? err.message : err}`);
  }
  process.exit(1);
}

const jsonPath = path.join(__dirname, '../docs/openapi.json');
const yamlPath = path.join(__dirname, '../docs/openapi.yaml');

fs.writeFileSync(jsonPath, JSON.stringify(stableSpec, null, 2));
console.log(`✓ Generated docs/openapi.json (${Object.keys(stableSpec.paths || {}).length} paths, deterministically sorted)`);

fs.writeFileSync(yamlPath, yaml.dump(stableSpec, { lineWidth: 120 }));
console.log(`✓ Generated docs/openapi.yaml`);

generatePostmanCollection(stableSpec).catch((err) => {
  console.error(`ERROR: Failed to generate Postman collection: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
