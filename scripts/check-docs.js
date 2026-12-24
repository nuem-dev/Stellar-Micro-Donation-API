#!/usr/bin/env node
'use strict';

/**
 * check-docs.js
 *
 * Documentation integrity gate. Fails (exit 1) when:
 *  - README.md is longer than MAX_README_LINES
 *  - a relative Markdown link in README.md, CONTRIBUTING.md, SECURITY.md or docs/**\/*.md points to a missing file
 *  - any checked Markdown file references a repository path (scripts/, src/, docs/, ...) that does not exist
 *  - any checked Markdown file runs an `npm run <script>` / `npm <script>` that is not defined in package.json
 *  - any checked Markdown file references an UPPER_SNAKE_CASE env var not declared in src/config/envSchema.js
 *  - README.md or docs/quickstart.md shows an unversioned API path (use /api/v1)
 *  - docs/adr/ contains two ADR files sharing the same numeric prefix
 *
 * Usage: node scripts/check-docs.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MAX_README_LINES = 250;
const REPO_DIRS = ['scripts', 'src', 'docs', 'examples', 'monitoring', 'tests', 'deploy', 'sdk'];
// npm built-ins that are valid without a matching package.json script.
const NPM_BUILTINS = new Set(['install', 'ci', 'start', 'test', 'run', 'i', 'audit']);
// Paths that were valid API routes before the /api/v1 prefix was mandatory.
const UNVERSIONED_API = /(?:localhost:\d+|\b(?:GET|POST|PUT|PATCH|DELETE)\s+)\/(?:donations|wallets|stream|stats|transactions|health)\b/;
// UPPER_SNAKE_CASE tokens that look like env vars but are not.
const NON_ENV_TOKENS = new Set([
  'README', 'TODO', 'FIXME', 'NOTE', 'WARNING', 'IMPORTANT', 'CAUTION', 'TIP',
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
  'HTTP', 'HTTPS', 'JSON', 'YAML', 'SQL', 'URL', 'URI', 'API', 'CLI', 'CI', 'CD',
  'PR', 'PRS', 'OK', 'ID', 'UUID', 'UTC', 'ISO', 'JWT', 'CORS', 'CSRF', 'XSS',
  'SSE', 'SDK', 'UI', 'UX', 'DB', 'OS', 'CPU', 'RAM', 'TTL', 'EOF', 'NUL', 'NULL',
  'TRUE', 'FALSE', 'NONE', 'ALL', 'ANY', 'AND', 'OR', 'NOT', 'IF', 'ELSE', 'END',
  'STDIN', 'STDOUT', 'STDERR', 'PID', 'SIGINT', 'SIGTERM', 'SIGKILL',
  'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'PATH', 'HOME', 'PWD', 'SHELL', 'USER',
  'TZ', 'LANG', 'LC_ALL', 'TERM', 'CI_NODE_INDEX', 'GITHUB_ACTIONS',
]);
// Env vars that are provided by the runtime/CI rather than the app schema.
const RUNTIME_ENV_VARS = new Set([
  'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'PATH', 'HOME', 'PWD', 'SHELL', 'USER',
  'TZ', 'LANG', 'LC_ALL', 'TERM', 'CI', 'GITHUB_ACTIONS', 'GITHUB_TOKEN',
  'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_REPOSITORY', 'GITHUB_WORKSPACE',
  'GITHUB_EVENT_NAME', 'GITHUB_RUN_ID', 'GITHUB_RUN_NUMBER', 'GITHUB_ACTOR',
  'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'VERCEL', 'VERCEL_ENV', 'VERCEL_URL',
]);

const errors = [];
const fail = (file, message) => errors.push(`${file}: ${message}`);

function walkMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkMarkdown(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

function checkLinks(file, content) {
  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1].trim().split(/\s+/)[0].replace(/^<|>$/g, '');
    if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) continue;
    const target = raw.split(/[?#]/, 1)[0];
    if (!target || /(?:^|\/)(?:issues|pulls|discussions)$/.test(target)) continue;
    const resolved = path.resolve(path.dirname(file), decodeURIComponent(target));
    if (!fs.existsSync(resolved)) {
      fail(path.relative(ROOT, file), `broken link -> ${raw}`);
    }
  }
}

function loadPackageScripts() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return pkg.scripts || {};
}

function checkNpmScripts(file, content, scripts) {
  const rel = path.relative(ROOT, file);
  for (const match of content.matchAll(/\bnpm (?:run )?([a-z][a-z0-9:_-]*)/g)) {
    const name = match[1];
    if (!NPM_BUILTINS.has(name) && !Object.prototype.hasOwnProperty.call(scripts, name)) {
      fail(rel, `references "npm run ${name}" which is not defined in package.json`);
    }
  }
}

function checkRepoPaths(file, content) {
  const rel = path.relative(ROOT, file);
  const pathPattern = new RegExp(`(?<![\\w./-])((?:${REPO_DIRS.join('|')})/[A-Za-z0-9_./-]*[A-Za-z0-9_])`, 'g');
  for (const match of content.matchAll(pathPattern)) {
    const repoPath = match[1];
    if (!fs.existsSync(path.join(ROOT, repoPath))) {
      fail(rel, `references missing path ${repoPath}`);
    }
  }
}

function checkInlineCodePaths(file, content) {
  const rel = path.relative(ROOT, file);
  const codeSpan = /`([^`\n]+)`/g;
  const pathPattern = new RegExp(`(?<![\\w./-])((?:${REPO_DIRS.join('|')})/[A-Za-z0-9_./-]*[A-Za-z0-9_])`, 'g');
  for (const span of content.matchAll(codeSpan)) {
    for (const match of span[1].matchAll(pathPattern)) {
      const repoPath = match[1];
      if (!fs.existsSync(path.join(ROOT, repoPath))) {
        fail(rel, `inline code references missing path ${repoPath}`);
      }
    }
  }
}

function loadDeclaredEnvVars() {
  const schemaPath = path.join(ROOT, 'src', 'config', 'envSchema.js');
  if (!fs.existsSync(schemaPath)) return null;
  const names = new Set();
  try {
    const mod = require(schemaPath);
    const candidates = [];
    if (Array.isArray(mod)) candidates.push(...mod);
    if (mod && typeof mod === 'object') {
      for (const value of Object.values(mod)) {
        if (Array.isArray(value)) candidates.push(...value);
      }
    }
    for (const entry of candidates) {
      if (entry && typeof entry === 'object' && typeof entry.name === 'string') {
        names.add(entry.name);
      }
    }
  } catch (_) {
    // fall through to regex scan
  }
  if (names.size === 0) {
    const source = fs.readFileSync(schemaPath, 'utf8');
    for (const match of source.matchAll(/name:\s*['"]([A-Z][A-Z0-9_]*)['"]/g)) {
      names.add(match[1]);
    }
  }
  return names;
}

function checkEnvVars(file, content, declared) {
  if (!declared) return;
  const rel = path.relative(ROOT, file);
  const reported = new Set();
  for (const match of content.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) {
    const name = match[1];
    if (reported.has(name)) continue;
    if (NON_ENV_TOKENS.has(name) || RUNTIME_ENV_VARS.has(name)) continue;
    if (declared.has(name)) continue;
    reported.add(name);
    fail(rel, `references undeclared env var ${name}`);
  }
}

function checkReadme(readmePath) {
  const content = fs.readFileSync(readmePath, 'utf8');
  const lineCount = content.split('\n').length;
  if (lineCount > MAX_README_LINES) {
    fail('README.md', `${lineCount} lines; keep it under ${MAX_README_LINES} and link to docs/ for details`);
  }

  const scripts = loadPackageScripts();
  checkNpmScripts(readmePath, content, scripts);
  checkRepoPaths(readmePath, content);
}

function checkUnversioned(file, content) {
  content.split('\n').forEach((line, index) => {
    if (UNVERSIONED_API.test(line)) {
      fail(`${file}:${index + 1}`, 'unversioned API path; use /api/v1');
    }
  });
}

function checkAdrNumbers(adrDir) {
  if (!fs.existsSync(adrDir)) return;
  const seen = new Map();
  for (const entry of fs.readdirSync(adrDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const match = /^(\d{3,4})-/.exec(entry.name);
    if (!match) continue;
    const number = match[1];
    if (!seen.has(number)) {
      seen.set(number, []);
    }
    seen.get(number).push(entry.name);
  }
  for (const [number, files] of seen) {
    if (files.length > 1) {
      fail('docs/adr', `duplicate ADR number ${number} (${files.join(', ')})`);
    }
  }
}

function main() {
  const readme = path.join(ROOT, 'README.md');
  const quickstart = path.join(ROOT, 'docs', 'quickstart.md');
  // Root-level docs are link-checked too (#2116); the docs/ tree is walked recursively.
  const rootDocs = ['CONTRIBUTING.md', 'SECURITY.md']
    .map((name) => path.join(ROOT, name))
    .filter((file) => fs.existsSync(file));
  const markdownFiles = [readme, ...rootDocs, ...walkMarkdown(path.join(ROOT, 'docs'))];
  const scripts = loadPackageScripts();
  const declaredEnv = loadDeclaredEnvVars();

  for (const file of markdownFiles) {
    const content = fs.readFileSync(file, 'utf8');
    checkLinks(file, content);
    checkInlineCodePaths(file, content);
    checkNpmScripts(file, content, scripts);
    checkEnvVars(file, content, declaredEnv);
  }

  checkReadme(readme);
  checkUnversioned('README.md', fs.readFileSync(readme, 'utf8'));
  if (fs.existsSync(quickstart)) {
    checkUnversioned('docs/quickstart.md', fs.readFileSync(quickstart, 'utf8'));
  }
  checkAdrNumbers(path.join(ROOT, 'docs', 'adr'));

  if (errors.length > 0) {
    console.error(`check-docs: ${errors.length} problem(s) found`);
    for (const error of errors) console.error(`  ✗ ${error}`);
    process.exit(1);
  }
  console.log(`check-docs: passed (${markdownFiles.length} files checked)`);
}

if (require.main === module) {
  main();
}

module.exports = {
  checkLinks,
  checkReadme,
  checkUnversioned,
  checkAdrNumbers,
  checkInlineCodePaths,
  checkNpmScripts,
  checkEnvVars,
  loadDeclaredEnvVars,
  MAX_README_LINES,
};
