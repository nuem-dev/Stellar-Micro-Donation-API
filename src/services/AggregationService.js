'use strict';

/**
 * AggregationService
 *
 * Single aggregation module shared by stats, leaderboard and impact endpoints.
 * Owns all SQL used to compute totals so that the same question returns
 * identical numbers on every endpoint.
 *
 * Provides:
 *  - UTC time-window helpers (fixes #2127: windows were computed in server
 *    local time across several modules)
 *  - Shared caching (short TTL, keyed by query + window)
 *  - Per-endpoint projections (stats / leaderboard / impact)
 */

const { pool } = require('../config/database');
const logger = require('../utils/logger');

// ---------------------------------------------------------------------------
// Time-window helpers (all UTC)
// ---------------------------------------------------------------------------

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Supported window identifiers mapped to a number of days.
 * `all` means unbounded.
 */
const WINDOWS = {
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
  all: null,
};

/**
 * Normalize a window identifier. Accepts aliases like 'day', 'week', 'month',
 * 'year', 'all' and returns a canonical key, or null when unknown.
 */
function normalizeWindow(window) {
  if (window === undefined || window === null || window === '') return '30d';
  const key = String(window).trim().toLowerCase();
  const aliases = {
    day: '24h',
    '1d': '24h',
    '24h': '24h',
    week: '7d',
    '7d': '7d',
    month: '30d',
    '30d': '30d',
    quarter: '90d',
    '90d': '90d',
    year: '1y',
    '1y': '1y',
    '365d': '1y',
    all: 'all',
    alltime: 'all',
    'all-time': 'all',
  };
  const canonical = aliases[key];
  return canonical && Object.prototype.hasOwnProperty.call(WINDOWS, canonical)
    ? canonical
    : null;
}

/**
 * Compute the UTC start of a window relative to `now`.
 * Returns null for the unbounded `all` window.
 */
function getWindowStart(window, now = new Date()) {
  const canonical = normalizeWindow(window);
  if (!canonical) {
    throw new Error(`Unknown time window: ${window}`);
  }
  const days = WINDOWS[canonical];
  if (days === null) return null;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  return new Date(nowMs - days * MS_PER_DAY);
}

/**
 * Compute the UTC start of the previous equivalent window (for deltas).
 */
function getPreviousWindowStart(window, now = new Date()) {
  const canonical = normalizeWindow(window);
  const days = WINDOWS[canonical];
  if (days === null) return null;
  const start = getWindowStart(canonical, now);
  return new Date(start.getTime() - days * MS_PER_DAY);
}

/**
 * Return UTC day bucket expression for a column.
 */
function utcDayBucket(column) {
  return `date_trunc('day', ${column} AT TIME ZONE 'UTC')`;
}

// ---------------------------------------------------------------------------
// Shared cache
// ---------------------------------------------------------------------------

const DEFAULT_TTL_MS = 30 * 1000;
const MAX_CACHE_ENTRIES = 500;

const cache = new Map();

function cacheKey(namespace, params) {
  return `${namespace}:${JSON.stringify(params)}`;
}

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setCached(key, value, ttlMs = DEFAULT_TTL_MS) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    // Evict the oldest entry (Map preserves insertion order).
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

function clearCache(namespace) {
  if (!namespace) {
    cache.clear();
    return;
  }
  const prefix = `${namespace}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

/**
 * Execute `fn` with shared caching.
 */
async function withCache(namespace, params, fn, ttlMs = DEFAULT_TTL_MS) {
  const key = cacheKey(namespace, params);
  const cached = getCached(key);
  if (cached !== undefined) return cached;
  const value = await fn();
  return setCached(key, value, ttlMs);
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

function toNumber(value) {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Build a WHERE clause fragment for a time window on `column`.
 * Returns { clause, params } where params are positional ($n) placeholders.
 */
function buildWindowClause(column, window, startIndex = 1) {
  const start = getWindowStart(window);
  if (!start) return { clause: '', params: [] };
  return {
    clause: ` AND ${column} >= $${startIndex}`,
    params: [start],
  };
}

// ---------------------------------------------------------------------------
// Core totals (single source of truth)
// ---------------------------------------------------------------------------

/**
 * Compute the canonical totals for a time window.
 * All endpoints derive their numbers from this function.
 *
 * Returns:
 *  {
 *    window, start, end,
 *    totalUsers, activeUsers, newUsers,
 *    totalPosts, totalComments, totalVotes,
 *    totalReputation, totalImpact
 *  }
 */
async function getTotals(window = '30d', options = {}) {
  const canonical = normalizeWindow(window);
  if (!canonical) throw new Error(`Unknown time window: ${window}`);

  const { useCache = true, ttlMs = DEFAULT_TTL_MS } = options;

  const compute = async () => {
    const now = new Date();
    const start = getWindowStart(canonical, now);

    const params = [];
    let windowClause = '';
    if (start) {
      params.push(start);
      windowClause = ` AND created_at >= $${params.length}`;
    }

    const sql = `
      SELECT
        (SELECT COUNT(*) FROM users) AS total_users,
        (SELECT COUNT(DISTINCT user_id) FROM posts WHERE 1=1${windowClause}) AS active_users,
        (SELECT COUNT(*) FROM users WHERE 1=1${windowClause}) AS new_users,
        (SELECT COUNT(*) FROM posts WHERE 1=1${windowClause}) AS total_posts,
        (SELECT COUNT(*) FROM comments WHERE 1=1${windowClause}) AS total_comments,
        (SELECT COUNT(*) FROM votes WHERE 1=1${windowClause}) AS total_votes,
        (SELECT COALESCE(SUM(amount), 0) FROM reputation_events WHERE 1=1${windowClause}) AS total_reputation,
        (SELECT COALESCE(SUM(value), 0) FROM impact_metrics WHERE 1=1${windowClause}) AS total_impact
    `;

    // The window clause is reused for each subquery; duplicate params as needed.
    const expandedParams = [];
    const subqueryCount = 7;
    for (let i = 0; i < subqueryCount; i += 1) {
      if (start) expandedParams.push(start);
    }
    const expandedSql = sql.replace(/\$1/g, () => {
      const idx = expandedParams.length - subqueryCount + 1;
      return `$${idx}`;
    });

    // Simpler and safer: build each subquery with its own placeholder index.
    const parts = [];
    const allParams = [];
    const addSub = (expr, table, column = 'created_at') => {
      if (start) {
        allParams.push(start);
        parts.push(`(${expr} FROM ${table} WHERE ${column} >= $${allParams.length}) AS `);
      } else {
        parts.push(`(${expr} FROM ${table}) AS `);
      }
    };

    const selectParts = [];
    const pushSub = (alias, expr, table, column = 'created_at') => {
      if (start) {
        allParams.push(start);
        selectParts.push(`(${expr} FROM ${table} WHERE ${column} >= $${allParams.length}) AS ${alias}`);
      } else {
        selectParts.push(`(${expr} FROM ${table}) AS ${alias}`);
      }
    };

    pushSub('total_users', 'COUNT(*)', 'users', 'created_at');
    pushSub('active_users', 'COUNT(DISTINCT user_id)', 'posts', 'created_at');
    pushSub('new_users', 'COUNT(*)', 'users', 'created_at');
    pushSub('total_posts', 'COUNT(*)', 'posts', 'created_at');
    pushSub('total_comments', 'COUNT(*)', 'comments', 'created_at');
    pushSub('total_votes', 'COUNT(*)', 'votes', 'created_at');
    pushSub('total_reputation', 'COALESCE(SUM(amount), 0)', 'reputation_events', 'created_at');
    pushSub('total_impact', 'COALESCE(SUM(value), 0)', 'impact_metrics', 'created_at');

    const finalSql = `SELECT ${selectParts.join(', ')}`;

    let row;
    try {
      const result = await pool.query(finalSql, allParams);
      row = result.rows[0] || {};
    } catch (err) {
      logger.error('AggregationService.getTotals failed', { error: err.message, window: canonical });
      throw err;
    }

    return {
      window: canonical,
      start: start ? start.toISOString() : null,
      end: now.toISOString(),
      totalUsers: toNumber(row.total_users),
      activeUsers: toNumber(row.active_users),
      newUsers: toNumber(row.new_users),
      totalPosts: toNumber(row.total_posts),
      totalComments: toNumber(row.total_comments),
      totalVotes: toNumber(row.total_votes),
      totalReputation: toNumber(row.total_reputation),
      totalImpact: toNumber(row.total_impact),
    };
  };

  if (!useCache) return compute();
  return withCache('totals', { window: canonical }, compute, ttlMs);
}

// ---------------------------------------------------------------------------
// Time series
// ---------------------------------------------------------------------------

/**
 * Daily time series for a window (UTC day buckets).
 */
async function getTimeSeries(window = '30d', options = {}) {
  const canonical = normalizeWindow(window);
  if (!canonical) throw new Error(`Unknown time window: ${window}`);
  const { useCache = true, ttlMs = DEFAULT_TTL_MS } = options;

  const compute = async () => {
    const start = getWindowStart(canonical);
    const params = [];
    let where = '';
    if (start) {
      params.push(start);
      where = `WHERE created_at >= $1`;
    }

    const sql = `
      SELECT
        ${utcDayBucket('created_at')} AS day,
        COUNT(*) AS posts
      FROM posts
      ${where}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const result = await pool.query(sql, params);
    return result.rows.map((r) => ({
      day: r.day instanceof Date ? r.day.toISOString() : r.day,
      posts: toNumber(r.posts),
    }));
  };

  if (!useCache) return compute();
  return withCache('timeseries', { window: canonical }, compute, ttlMs);
}

// ---------------------------------------------------------------------------
// Leaderboard
// ---------------------------------------------------------------------------

/**
 * Leaderboard rows for a window, ordered by score descending.
 */
async function getLeaderboard(window = '30d', options = {}) {
  const canonical = normalizeWindow(window);
  if (!canonical) throw new Error(`Unknown time window: ${window}`);
  const { limit = 50, offset = 0, useCache = true, ttlMs = DEFAULT_TTL_MS } = options;

  const compute = async () => {
    const start = getWindowStart(canonical);
    const params = [];
    let where = '';
    if (start) {
      params.push(start);
      where = `WHERE p.created_at >= $1`;
    }

    const sql = `
      SELECT
        u.id AS user_id,
        u.username,
        COUNT(p.id) AS post_count,
        COALESCE(SUM(p.score), 0) AS score
      FROM users u
      LEFT JOIN posts p ON p.user_id = u.id ${where}
      GROUP BY u.id, u.username
      ORDER BY score DESC, post_count DESC, u.id ASC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    const result = await pool.query(sql, [...params, limit, offset]);
    return result.rows.map((r, index) => ({
      rank: offset + index + 1,
      userId: r.user_id,
      username: r.username,
      postCount: toNumber(r.post_count),
      score: toNumber(r.score),
    }));
  };

  if (!useCache) return compute();
  return withCache('leaderboard', { window: canonical, limit, offset }, compute, ttlMs);
}

// ---------------------------------------------------------------------------
// Impact metrics
// ---------------------------------------------------------------------------

/**
 * Impact totals for a window.
 */
async function getImpact(window = '30d', options = {}) {
  const canonical = normalizeWindow(window);
  if (!canonical) throw new Error(`Unknown time window: ${window}`);
  const { useCache = true, ttlMs = DEFAULT_TTL_MS } = options;

  const compute = async () => {
    const start = getWindowStart(canonical);
    const params = [];
    let where = '';
    if (start) {
      params.push(start);
      where = `WHERE created_at >= $1`;
    }

    const sql = `
      SELECT
        COALESCE(SUM(value), 0) AS total_impact,
        COUNT(*) AS metric_count
      FROM impact_metrics
      ${where}
    `;

    const result = await pool.query(sql, params);
    const row = result.rows[0] || {};
    return {
      window: canonical,
      totalImpact: toNumber(row.total_impact),
      metricCount: toNumber(row.metric_count),
    };
  };

  if (!useCache) return compute();
  return withCache('impact', { window: canonical }, compute, ttlMs);
}

// ---------------------------------------------------------------------------
// Per-endpoint projections
// ---------------------------------------------------------------------------

/**
 * Projection for the stats endpoint.
 */
async function getStatsProjection(window = '30d', options = {}) {
  const totals = await getTotals(window, options);
  return {
    window: totals.window,
    start: totals.start,
    end: totals.end,
    users: {
      total: totals.totalUsers,
      active: totals.activeUsers,
      new: totals.newUsers,
    },
    content: {
      posts: totals.totalPosts,
      comments: totals.totalComments,
      votes: totals.totalVotes,
    },
    reputation: totals.totalReputation,
    impact: totals.totalImpact,
  };
}

/**
 * Projection for the leaderboard endpoint.
 */
async function getLeaderboardProjection(window = '30d', options = {}) {
  const [totals, entries] = await Promise.all([
    getTotals(window, options),
    getLeaderboard(window, options),
  ]);
  return {
    window: totals.window,
    start: totals.start,
    end: totals.end,
    totalUsers: totals.totalUsers,
    entries,
  };
}

/**
 * Projection for the impact endpoint.
 */
async function getImpactProjection(window = '30d', options = {}) {
  const [totals, impact] = await Promise.all([
    getTotals(window, options),
    getImpact(window, options),
  ]);
  return {
    window: totals.window,
    start: totals.start,
    end: totals.end,
    totalImpact: totals.totalImpact,
    metricCount: impact.metricCount,
  };
}

module.exports = {
  WINDOWS,
  normalizeWindow,
  getWindowStart,
  getPreviousWindowStart,
  utcDayBucket,
  buildWindowClause,
  getTotals,
  getTimeSeries,
  getLeaderboard,
  getImpact,
  getStatsProjection,
  getLeaderboardProjection,
  getImpactProjection,
  clearCache,
};