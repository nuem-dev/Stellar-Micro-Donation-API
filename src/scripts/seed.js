#!/usr/bin/env node
'use strict';

/**
 * Seed script for local development databases.
 *
 * Usage:
 *   npm run seed
 *   npm run seed -- --donations 100000 --wallets 500
 *
 * Safety:
 *   - Refuses to run unless MOCK_STELLAR=true
 *   - Refuses to run against non-local / production databases
 */

const path = require('path');
const fs = require('fs');

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const DEFAULT_COUNTS = {
  wallets: 50,
  donations: 500,
  campaigns: 10,
  schedules: 20,
  apiKeys: 10,
};

const FLAG_MAP = {
  '--wallets': 'wallets',
  '--donations': 'donations',
  '--campaigns': 'campaigns',
  '--schedules': 'schedules',
  '--api-keys': 'apiKeys',
  '--apiKeys': 'apiKeys',
};

function parseArgs(argv) {
  const counts = { ...DEFAULT_COUNTS };
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }

    let flag = arg;
    let value;

    const eqIndex = arg.indexOf('=');
    if (eqIndex !== -1) {
      flag = arg.slice(0, eqIndex);
      value = arg.slice(eqIndex + 1);
    }

    const key = FLAG_MAP[flag];
    if (!key) {
      throw new Error(`Unknown option: ${arg}`);
    }

    if (value === undefined) {
      value = argv[i + 1];
      i += 1;
    }

    if (value === undefined || value === '') {
      throw new Error(`Missing value for ${flag}`);
    }

    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
      throw new Error(`Invalid value for ${flag}: ${value} (expected a non-negative integer)`);
    }

    counts[key] = parsed;
  }

  return { counts, help };
}

function printHelp() {
  console.log(`
Seed a local development database with realistic demo data.

Usage:
  npm run seed [-- options]

Options:
  --wallets N      Number of wallets to create (default: ${DEFAULT_COUNTS.wallets})
  --donations N    Number of donations to create (default: ${DEFAULT_COUNTS.donations})
  --campaigns N    Number of campaigns to create (default: ${DEFAULT_COUNTS.campaigns})
  --schedules N    Number of recurring schedules to create (default: ${DEFAULT_COUNTS.schedules})
  --api-keys N     Number of API keys to create (default: ${DEFAULT_COUNTS.apiKeys})
  -h, --help       Show this help message

Requirements:
  - MOCK_STELLAR=true must be set
  - The database must be local (localhost / 127.0.0.1 / sqlite file) and not production
`);
}

// ---------------------------------------------------------------------------
// Safety checks
// ---------------------------------------------------------------------------

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', 'host.docker.internal']);

function isLocalDatabaseUrl(url) {
  if (!url) return false;

  // SQLite file / in-memory
  if (url.startsWith('file:') || url.startsWith('sqlite:') || url.endsWith('.sqlite') || url.endsWith('.db')) {
    return true;
  }

  try {
    const parsed = new URL(url);
    const host = (parsed.hostname || '').toLowerCase();
    if (LOCAL_HOSTS.has(host)) return true;
    if (host.startsWith('127.')) return true;
    return false;
  } catch (_err) {
    // Not a URL; treat as a local file path if it looks like one
    return !url.includes('://');
  }
}

function assertSafeEnvironment() {
  if (process.env.MOCK_STELLAR !== 'true') {
    throw new Error(
      'Refusing to seed: MOCK_STELLAR must be set to "true". ' +
        'This script only runs against mock Stellar in local development.'
    );
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed: NODE_ENV is set to "production".');
  }

  const candidates = [
    process.env.DATABASE_URL,
    process.env.DB_URL,
    process.env.POSTGRES_URL,
    process.env.PGHOST,
  ].filter(Boolean);

  if (candidates.length === 0) {
    // Fall back to a default local sqlite path if the project uses one.
    const defaultSqlite = path.resolve(process.cwd(), 'data', 'dev.sqlite');
    if (!fs.existsSync(path.dirname(defaultSqlite))) {
      // No DB configured at all — still allow if a local default is implied.
    }
    return;
  }

  for (const value of candidates) {
    if (!isLocalDatabaseUrl(value)) {
      throw new Error(
        `Refusing to seed: database target "${value}" does not look local. ` +
          'Only localhost / 127.0.0.1 / sqlite databases are allowed.'
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tryRequire(modulePath) {
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    return require(modulePath);
  } catch (_err) {
    return null;
  }
}

function pickBuilder(builders, names) {
  for (const name of names) {
    if (builders && typeof builders[name] === 'function') {
      return builders[name];
    }
  }
  return null;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomDateBetween(start, end) {
  const startMs = start.getTime();
  const endMs = end.getTime();
  return new Date(startMs + Math.random() * (endMs - startMs));
}

function randomChoice(list) {
  return list[Math.floor(Math.random() * list.length)];
}

const CURRENCIES = ['XLM', 'USDC', 'EURC', 'BTC', 'ETH'];
const API_KEY_ROLES = ['admin', 'read', 'write', 'read_write', 'service'];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const { counts, help } = parseArgs(process.argv.slice(2));

  if (help) {
    printHelp();
    return;
  }

  assertSafeEnvironment();

  // Load builders from tests/builders
  const buildersPath = path.resolve(__dirname, '..', '..', 'tests', 'builders');
  const builders = tryRequire(buildersPath) || {};

  const buildWallet = pickBuilder(builders, ['buildWallet', 'walletBuilder', 'createWallet']);
  const buildDonation = pickBuilder(builders, ['buildDonation', 'donationBuilder', 'createDonation']);
  const buildCampaign = pickBuilder(builders, ['buildCampaign', 'campaignBuilder', 'createCampaign']);
  const buildMilestone = pickBuilder(builders, ['buildMilestone', 'milestoneBuilder', 'createMilestone']);
  const buildSchedule = pickBuilder(builders, ['buildRecurringSchedule', 'buildSchedule', 'scheduleBuilder', 'createSchedule']);
  const buildApiKey = pickBuilder(builders, ['buildApiKey', 'apiKeyBuilder', 'createApiKey']);

  if (!buildWallet || !buildDonation || !buildCampaign || !buildSchedule || !buildApiKey) {
    throw new Error(
      'Could not load required builders from tests/builders. ' +
        'Expected buildWallet, buildDonation, buildCampaign, buildSchedule and buildApiKey.'
    );
  }

  // Run migrations if a migration runner is available.
  const migrationCandidates = [
    path.resolve(__dirname, '..', '..', 'src', 'db', 'migrate'),
    path.resolve(__dirname, '..', '..', 'src', 'database', 'migrate'),
    path.resolve(__dirname, '..', '..', 'src', 'migrations', 'index'),
  ];

  for (const candidate of migrationCandidates) {
    const migrationModule = tryRequire(candidate);
    if (migrationModule && typeof migrationModule.runMigrations === 'function') {
      await migrationModule.runMigrations();
      break;
    }
    if (migrationModule && typeof migrationModule.migrate === 'function') {
      await migrationModule.migrate();
      break;
    }
    if (migrationModule && typeof migrationModule === 'function') {
      await migrationModule();
      break;
    }
  }

  const summary = {
    wallets: 0,
    donations: 0,
    campaigns: 0,
    milestones: 0,
    schedules: 0,
    apiKeys: 0,
  };

  // --- Wallets -------------------------------------------------------------
  const wallets = [];
  for (let i = 0; i < counts.wallets; i += 1) {
    const wallet = await buildWallet({
      index: i,
      createdAt: randomDateBetween(new Date('2023-01-01'), new Date()),
    });
    wallets.push(wallet);
    summary.wallets += 1;
  }

  // --- Campaigns with milestones ------------------------------------------
  const campaigns = [];
  for (let i = 0; i < counts.campaigns; i += 1) {
    const campaign = await buildCampaign({
      index: i,
      createdAt: randomDateBetween(new Date('2023-01-01'), new Date()),
    });
    campaigns.push(campaign);
    summary.campaigns += 1;

    const milestoneCount = randomInt(1, 4);
    for (let m = 0; m < milestoneCount; m += 1) {
      if (buildMilestone) {
        await buildMilestone({
          campaignId: campaign && campaign.id,
          index: m,
          createdAt: randomDateBetween(new Date('2023-01-01'), new Date()),
        });
        summary.milestones += 1;
      }
    }
  }

  // --- Donations across currencies and dates ------------------------------
  const donationStart = new Date('2023-01-01');
  const donationEnd = new Date();

  for (let i = 0; i < counts.donations; i += 1) {
    const wallet = wallets.length > 0 ? randomChoice(wallets) : undefined;
    const campaign = campaigns.length > 0 ? randomChoice(campaigns) : undefined;

    await buildDonation({
      index: i,
      walletId: wallet && wallet.id,
      campaignId: campaign && campaign.id,
      currency: randomChoice(CURRENCIES),
      amount: randomInt(1, 100000) / 100,
      createdAt: randomDateBetween(donationStart, donationEnd),
    });
    summary.donations += 1;
  }

  // --- Recurring schedules (including paused ones) ------------------------
  for (let i = 0; i < counts.schedules; i += 1) {
    const wallet = wallets.length > 0 ? randomChoice(wallets) : undefined;
    const campaign = campaigns.length > 0 ? randomChoice(campaigns) : undefined;
    const paused = i % 3 === 0;

    await buildSchedule({
      index: i,
      walletId: wallet && wallet.id,
      campaignId: campaign && campaign.id,
      currency: randomChoice(CURRENCIES),
      amount: randomInt(1, 10000) / 100,
      status: paused ? 'paused' : 'active',
      paused,
      createdAt: randomDateBetween(new Date('2023-01-01'), new Date()),
    });
    summary.schedules += 1;
  }

  // --- API keys with different roles --------------------------------------
  for (let i = 0; i < counts.apiKeys; i += 1) {
    await buildApiKey({
      index: i,
      role: API_KEY_ROLES[i % API_KEY_ROLES.length],
      createdAt: randomDateBetween(new Date('2023-01-01'), new Date()),
    });
    summary.apiKeys += 1;
  }

  // --- Summary -------------------------------------------------------------
  console.log('\nSeed complete. Inserted:');
  console.log(`  wallets:    ${summary.wallets}`);
  console.log(`  donations:  ${summary.donations}`);
  console.log(`  campaigns:  ${summary.campaigns}`);
  console.log(`  milestones: ${summary.milestones}`);
  console.log(`  schedules:  ${summary.schedules}`);
  console.log(`  api keys:   ${summary.apiKeys}`);
}

main().catch((err) => {
  console.error(`\nSeed failed: ${err.message}`);
  process.exitCode = 1;
});