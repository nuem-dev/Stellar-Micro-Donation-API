'use strict';

/**
 * Health Route Handlers
 *
 * Full health, liveness and readiness handlers. They depend on service
 * instances resolved at startup, so this module exports a factory instead of
 * a router; src/bootstrap/routes.js mounts the handlers (#1780).
 */

const asyncHandler = require('../utils/asyncHandler');
const log = require('../utils/log');
const HealthCheckService = require('../services/HealthCheckService');
const state = require('../bootstrap/state');
const { getStellarMode } = require('../config/stellarMode');
const stellarConfig = require('../config/stellar');
const { getStoreStatus } = require('../models/transaction');
const pkg = require('../../package.json');

const APP_VERSION = process.env.APP_VERSION || pkg.version || 'unknown';
const GIT_COMMIT = process.env.GIT_COMMIT || 'unknown';

/**
 * Add optional routers that failed to mount at startup to a health result
 * (#2213). Under OPTIONAL_ROUTE_MOUNT_POLICY=degraded a healthy result is
 * downgraded to "degraded".
 *
 * @param {object} result - HealthCheckService.getFullHealth() result (mutated)
 * @returns {object} result
 */
function applyRouteMountFailures(result) {
  const failures = state.routeMountFailures || [];
  if (failures.length === 0) return result;
  result.routeMountFailures = failures.map((f) => ({ ...f }));
  if (state.routeMountDegraded && result.status === 'healthy') {
    result.status = 'degraded';
  }
  return result;
}

/**
 * Build the health handlers for the given services.
 *
 * @param {object} services
 * @param {object} [services.stellarService]
 * @param {object} [services.networkStatusService]
 * @param {object} [services.recurringDonationScheduler]
 * @param {object} [services.transactionSyncScheduler]
 * @param {object} [services.serviceAccountBalanceMonitor]
 * @returns {{ health: Function, live: Function, ready: Function }}
 */
function createHealthHandlers(services = {}) {
  const health = asyncHandler(async (req, res) => {
    try {
      const isAdmin = req.apiKey?.role === 'admin' || req.user?.role === 'admin';
      const verbose = req.query.verbose === 'true' && isAdmin;

      const result = await HealthCheckService.getFullHealth(
        services.stellarService,
        services.networkStatusService,
        services.recurringDonationScheduler,
        verbose
      );
      applyRouteMountFailures(result);

      // #2118: anonymous callers only get status and per-dependency status.
      // #2213: failed optional mounts are listed by name only.
      if (!isAdmin) {
        const publicHealth = HealthCheckService.toPublicHealth(result);
        publicHealth.version = APP_VERSION;
        publicHealth.commit = GIT_COMMIT;
        if (result.routeMountFailures) {
          publicHealth.routeMountFailures = result.routeMountFailures.map((f) => f.name);
        }
        return res.status(result.status === 'healthy' ? 200 : 503).json(publicHealth);
      }

      result.version = APP_VERSION;
      result.commit = GIT_COMMIT;
      result.stellarMode = getStellarMode();
      result.stellarEnvironment = stellarConfig.environment || 'testnet';
      result.stellarNetwork = stellarConfig.network || 'testnet';
      result.requestId = req.id;
      if (services.transactionSyncScheduler) {
        result.transactionSync = services.transactionSyncScheduler.getSyncStatus();
      }
      if (services.serviceAccountBalanceMonitor) {
        result.serviceAccountBalance = services.serviceAccountBalanceMonitor.getStatus();
      }
      return res.status(result.status === 'healthy' ? 200 : 503).json(result);
    } catch (err) {
      log.error('HEALTH', 'Health check failed', { error: err.message });
      return res.status(503).json({
        success: false,
        status: 'unhealthy',
        version: APP_VERSION,
        commit: GIT_COMMIT,
        error: { code: 'HEALTH_CHECK_ERROR', message: 'Health check failed' },
      });
    }
  });

  // Liveness probe — process-only, no dependency checks.
  const live = (req, res) => res.status(200).json(HealthCheckService.getLiveness());

  const ready = asyncHandler(async (req, res) => {
    if (state.isShuttingDown) {
      return res.status(503).json({ status: 'not_ready', reason: 'server is shutting down' });
    }
    if (!state.isInitialized) {
      const initErr = state.initializationError;
      return res.status(503).json({
        status: 'not_ready',
        reason: initErr ? `initialization failed: ${initErr}` : 'server still initializing',
      });
    }
    const donationStore = getStoreStatus();
    if (!donationStore.loaded) {
      return res.status(503).json({
        status: 'not_ready',
        reason: donationStore.error
          ? `donation store failed to load: ${donationStore.error}`
          : 'donation store not loaded',
      });
    }
    try {
      const readiness = await HealthCheckService.getReadiness(
        services.stellarService,
        services.networkStatusService,
        services.recurringDonationScheduler,
        services.signingProvider
      );
      if (readiness.ready) {
        const payload = { status: 'ready', timestamp: readiness.timestamp };
        if (readiness.degraded) {
          payload.degraded = true;
          payload.degradedDependencies = readiness.degradedDependencies || [];
        }
        // #2213: still ready, but say which optional routers are missing.
        if (state.routeMountFailures && state.routeMountFailures.length > 0) {
          payload.degraded = true;
          payload.routeMountFailures = state.routeMountFailures.map((f) => f.name);
        }
        return res.status(200).json(payload);
      }
      const reason = readiness.reason
        || (readiness.status === 'unhealthy'
          ? 'one or more critical dependencies are unavailable'
          : `service is ${readiness.status}`);
      return res.status(503).json({ status: 'not_ready', reason, timestamp: readiness.timestamp });
    } catch (err) {
      log.error('HEALTH', 'Readiness check failed', { error: err.message });
      return res.status(503).json({ status: 'not_ready', reason: 'readiness check failed' });
    }
  });

  return { health, live, ready };
}

module.exports = { createHealthHandlers, applyRouteMountFailures };
