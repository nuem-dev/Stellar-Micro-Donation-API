'use strict';

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const DEFAULT_APPROVAL_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_EXPIRE_SWEEP_INTERVAL_MS = 60 * 1000; // 1 minute

const DEFAULT_FOUR_EYES_OPERATIONS = [
  'backup.restore',
  'kek.rotate',
  'routing.change',
  'contract.invoke',
];

const STATUS = {
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  EXECUTED: 'executed',
  FAILED: 'failed',
};

class PendingAdminActionError extends Error {
  constructor(message, statusCode = 400, code = 'PENDING_ACTION_ERROR') {
    super(message);
    this.name = 'PendingAdminActionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function parseOperationList(raw) {
  if (raw === undefined || raw === null) {
    return [...DEFAULT_FOUR_EYES_OPERATIONS];
  }
  if (Array.isArray(raw)) {
    return raw.map((op) => String(op).trim()).filter(Boolean);
  }
  return String(raw)
    .split(',')
    .map((op) => op.trim())
    .filter(Boolean);
}

function parsePositiveInt(raw, fallback) {
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return fallback;
}

class PendingAdminActionService {
  /**
   * @param {object} deps
   * @param {object} deps.db - database client (knex-like or pg pool wrapper)
   * @param {object} [deps.auditLogService] - audit logging service
   * @param {object} [deps.timerRegistry] - registry for periodic timers
   * @param {object} [deps.logger] - logger
   * @param {object} [deps.config] - optional config overrides
   */
  constructor({ db, auditLogService, timerRegistry, logger, config } = {}) {
    if (!db) {
      throw new Error('PendingAdminActionService requires a db client');
    }

    this.db = db;
    this.auditLogService = auditLogService || null;
    this.timerRegistry = timerRegistry || null;
    this.logger = logger || console;
    this.config = config || {};

    const env = process.env;

    this.operations = parseOperationList(
      this.config.fourEyesOperations !== undefined
        ? this.config.fourEyesOperations
        : env.FOUR_EYES_OPERATIONS
    );

    this.approvalWindowMs = parsePositiveInt(
      this.config.approvalWindowMs !== undefined
        ? this.config.approvalWindowMs
        : env.FOUR_EYES_APPROVAL_WINDOW_MS,
      DEFAULT_APPROVAL_WINDOW_MS
    );

    this.expireSweepIntervalMs = parsePositiveInt(
      this.config.expireSweepIntervalMs !== undefined
        ? this.config.expireSweepIntervalMs
        : env.FOUR_EYES_EXPIRE_SWEEP_INTERVAL_MS,
      DEFAULT_EXPIRE_SWEEP_INTERVAL_MS
    );

    this.executors = new Map();
    this._timerHandle = null;
    this._timerRegistered = false;
  }

  /**
   * Returns the configured list of operations that require four-eyes approval.
   */
  getRequiredOperations() {
    return [...this.operations];
  }

  /**
   * Whether the given operation requires four-eyes approval.
   */
  requiresApproval(operation) {
    return this.operations.includes(operation);
  }

  /**
   * Register an executor callback for an operation.
   * The callback receives ({ action, payload, approverId, requesterId }) and
   * should return a result (or a promise resolving to one).
   */
  registerExecutor(operation, executor) {
    if (typeof executor !== 'function') {
      throw new Error('Executor must be a function');
    }
    this.executors.set(operation, executor);
    return this;
  }

  /**
   * Register a periodic timer that expires stale pending actions.
   * Safe to call multiple times.
   */
  startExpirySweeper() {
    if (this._timerRegistered) {
      return this;
    }
    this._timerRegistered = true;

    const sweep = async () => {
      try {
        await this.expireStale();
      } catch (err) {
        this.logger.error(
          { err, service: 'PendingAdminActionService' },
          'Failed to expire stale pending admin actions'
        );
      }
    };

    if (this.timerRegistry && typeof this.timerRegistry.register === 'function') {
      this._timerHandle = this.timerRegistry.register(
        'pending-admin-actions-expiry-sweeper',
        sweep,
        this.expireSweepIntervalMs
      );
    } else if (this.timerRegistry && typeof this.timerRegistry.add === 'function') {
      this._timerHandle = this.timerRegistry.add(
        'pending-admin-actions-expiry-sweeper',
        sweep,
        this.expireSweepIntervalMs
      );
    } else {
      this._timerHandle = setInterval(sweep, this.expireSweepIntervalMs);
      if (typeof this._timerHandle.unref === 'function') {
        this._timerHandle.unref();
      }
    }

    return this;
  }

  /**
   * Stop the periodic expiry sweeper.
   */
  stopExpirySweeper() {
    if (!this._timerRegistered) {
      return this;
    }
    this._timerRegistered = false;

    if (this.timerRegistry && typeof this.timerRegistry.unregister === 'function') {
      this.timerRegistry.unregister('pending-admin-actions-expiry-sweeper');
    } else if (this.timerRegistry && typeof this.timerRegistry.remove === 'function') {
      this.timerRegistry.remove('pending-admin-actions-expiry-sweeper');
    } else if (this._timerHandle) {
      clearInterval(this._timerHandle);
    }

    this._timerHandle = null;
    return this;
  }

  /**
   * Create a new pending admin action.
   *
   * @param {object} params
   * @param {string} params.operation
   * @param {object} [params.payload]
   * @param {string} params.requesterId
   * @param {number} [params.ttlMs] - optional override for approval window
   * @param {object} [params.metadata]
   */
  async create({ operation, payload = {}, requesterId, ttlMs, metadata = {} } = {}) {
    if (!operation || typeof operation !== 'string') {
      throw new PendingAdminActionError('operation is required', 400, 'INVALID_OPERATION');
    }
    if (!requesterId) {
      throw new PendingAdminActionError('requesterId is required', 400, 'INVALID_REQUESTER');
    }

    const now = new Date();
    const windowMs = parsePositiveInt(ttlMs, this.approvalWindowMs);
    const expiresAt = new Date(now.getTime() + windowMs);

    const record = {
      id: uuidv4(),
      operation,
      payload: JSON.stringify(payload ?? {}),
      requester_id: String(requesterId),
      status: STATUS.PENDING,
      expires_at: expiresAt,
      approved_by: null,
      metadata: JSON.stringify(metadata ?? {}),
      created_at: now,
      updated_at: now,
    };

    const [inserted] = await this.db('pending_admin_actions').insert(record).returning('*');
    const action = inserted || record;

    await this._audit('admin_action.pending.created', {
      actionId: action.id,
      operation,
      requesterId: String(requesterId),
      expiresAt: expiresAt.toISOString(),
      payload: this._safePayloadForAudit(payload),
    });

    return this._hydrate(action);
  }

  /**
   * Approve a pending action and execute it.
   *
   * @param {string} actionId
   * @param {string} approverId
   * @param {object} [options]
   */
  async approve(actionId, approverId, options = {}) {
    if (!actionId) {
      throw new PendingAdminActionError('actionId is required', 400, 'INVALID_ACTION_ID');
    }
    if (!approverId) {
      throw new PendingAdminActionError('approverId is required', 400, 'INVALID_APPROVER');
    }

    // Ensure stale actions are expired before we look at this one.
    await this.expireStale();

    const action = await this._findById(actionId);
    if (!action) {
      throw new PendingAdminActionError('Pending action not found', 404, 'NOT_FOUND');
    }

    if (action.status !== STATUS.PENDING) {
      const statusCode = action.status === STATUS.EXPIRED ? 410 : 409;
      throw new PendingAdminActionError(
        `Pending action is not awaiting approval (status: ${action.status})`,
        statusCode,
        'INVALID_STATE'
      );
    }

    if (String(action.requester_id) === String(approverId)) {
      await this._audit('admin_action.pending.self_approval_rejected', {
        actionId: action.id,
        operation: action.operation,
        requesterId: String(action.requester_id),
        approverId: String(approverId),
      });
      throw new PendingAdminActionError(
        'Self-approval is not permitted; a different admin must approve this action',
        403,
        'SELF_APPROVAL_FORBIDDEN'
      );
    }

    const now = new Date();
    if (action.expires_at && new Date(action.expires_at).getTime() <= now.getTime()) {
      await this._markExpired(action);
      throw new PendingAdminActionError(
        'Pending action has expired',
        410,
        'ACTION_EXPIRED'
      );
    }

    // Atomically claim the action for approval to prevent double execution.
    const updated = await this.db('pending_admin_actions')
      .where({ id: action.id, status: STATUS.PENDING })
      .update({
        status: STATUS.APPROVED,
        approved_by: String(approverId),
        updated_at: now,
      })
      .returning('*');

    const claimed = Array.isArray(updated) ? updated[0] : updated;
    if (!claimed) {
      throw new PendingAdminActionError(
        'Pending action could not be approved (already processed)',
        409,
        'CONFLICT'
      );
    }

    await this._audit('admin_action.pending.approved', {
      actionId: action.id,
      operation: action.operation,
      requesterId: String(action.requester_id),
      approverId: String(approverId),
    });

    const executor = this.executors.get(action.operation);
    if (!executor) {
      await this.db('pending_admin_actions')
        .where({ id: action.id })
        .update({ status: STATUS.FAILED, updated_at: new Date() });

      await this._audit('admin_action.pending.execution_failed', {
        actionId: action.id,
        operation: action.operation,
        approverId: String(approverId),
        reason: 'no_executor_registered',
      });

      throw new PendingAdminActionError(
        `No executor registered for operation: ${action.operation}`,
        500,
        'NO_EXECUTOR'
      );
    }

    const parsedPayload = this._parseJson(action.payload, {});

    let result;
    try {
      result = await executor({
        action: this._hydrate(claimed),
        payload: parsedPayload,
        approverId: String(approverId),
        requesterId: String(action.requester_id),
        options,
      });
    } catch (err) {
      await this.db('pending_admin_actions')
        .where({ id: action.id })
        .update({ status: STATUS.FAILED, updated_at: new Date() });

      await this._audit('admin_action.pending.execution_failed', {
        actionId: action.id,
        operation: action.operation,
        approverId: String(approverId),
        error: err && err.message ? err.message : String(err),
      });

      throw err;
    }

    const executed = await this.db('pending_admin_actions')
      .where({ id: action.id })
      .update({ status: STATUS.EXECUTED, updated_at: new Date() })
      .returning('*');

    const finalRow = Array.isArray(executed) ? executed[0] : executed;

    await this._audit('admin_action.pending.executed', {
      actionId: action.id,
      operation: action.operation,
      requesterId: String(action.requester_id),
      approverId: String(approverId),
    });

    return {
      action: this._hydrate(finalRow || claimed),
      result,
    };
  }

  /**
   * Reject a pending action.
   *
   * @param {string} actionId
   * @param {string} rejecterId
   * @param {string} [reason]
   */
  async reject(actionId, rejecterId, reason = null) {
    if (!actionId) {
      throw new PendingAdminActionError('actionId is required', 400, 'INVALID_ACTION_ID');
    }
    if (!rejecterId) {
      throw new PendingAdminActionError('rejecterId is required', 400, 'INVALID_REJECTER');
    }

    await this.expireStale();

    const action = await this._findById(actionId);
    if (!action) {
      throw new PendingAdminActionError('Pending action not found', 404, 'NOT_FOUND');
    }

    if (action.status !== STATUS.PENDING) {
      const statusCode = action.status === STATUS.EXPIRED ? 410 : 409;
      throw new PendingAdminActionError(
        `Pending action is not awaiting approval (status: ${action.status})`,
        statusCode,
        'INVALID_STATE'
      );
    }

    const updated = await this.db('pending_admin_actions')
      .where({ id: action.id, status: STATUS.PENDING })
      .update({
        status: STATUS.REJECTED,
        approved_by: String(rejecterId),
        updated_at: new Date(),
      })
      .returning('*');

    const row = Array.isArray(updated) ? updated[0] : updated;
    if (!row) {
      throw new PendingAdminActionError(
        'Pending action could not be rejected (already processed)',
        409,
        'CONFLICT'
      );
    }

    await this._audit('admin_action.pending.rejected', {
      actionId: action.id,
      operation: action.operation,
      requesterId: String(action.requester_id),
      rejecterId: String(rejecterId),
      reason,
    });

    return this._hydrate(row);
  }

  /**
   * List pending actions, optionally filtered.
   *
   * @param {object} [filters]
   * @param {string} [filters.status]
   * @param {string} [filters.operation]
   * @param {string} [filters.requesterId]
   * @param {number} [filters.limit]
   * @param {number} [filters.offset]
   */
  async list(filters = {}) {
    await this.expireStale();

    const query = this.db('pending_admin_actions').select('*');

    if (filters.status) {
      query.where('status', filters.status);
    }
    if (filters.operation) {
      query.where('operation', filters.operation);
    }
    if (filters.requesterId) {
      query.where('requester_id', String(filters.requesterId));
    }

    const limit = parsePositiveInt(filters.limit, 100);
    const offset = Number.isFinite(Number(filters.offset)) && Number(filters.offset) >= 0
      ? Number(filters.offset)
      : 0;

    query.orderBy('created_at', 'desc').limit(limit).offset(offset);

    const rows = await query;
    return rows.map((row) => this._hydrate(row));
  }

  /**
   * Mark all expired pending actions as 'expired' and audit-log them.
   * Returns the number of actions expired.
   */
  async expireStale() {
    const now = new Date();

    const stale = await this.db('pending_admin_actions')
      .where('status', STATUS.PENDING)
      .andWhere('expires_at', '<=', now)
      .select('*');

    if (!stale || stale.length === 0) {
      return 0;
    }

    let expiredCount = 0;
    for (const action of stale) {
      const updated = await this.db('pending_admin_actions')
        .where({ id: action.id, status: STATUS.PENDING })
        .update({ status: STATUS.EXPIRED, updated_at: now })
        .returning('*');

      const row = Array.isArray(updated) ? updated[0] : updated;
      if (!row) {
        continue;
      }

      expiredCount += 1;

      await this._audit('admin_action.pending.expired', {
        actionId: action.id,
        operation: action.operation,
        requesterId: String(action.requester_id),
        expiresAt: action.expires_at ? new Date(action.expires_at).toISOString() : null,
      });
    }

    return expiredCount;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  async _findById(actionId) {
    const row = await this.db('pending_admin_actions').where({ id: actionId }).first();
    return row || null;
  }

  async _markExpired(action) {
    const updated = await this.db('pending_admin_actions')
      .where({ id: action.id, status: STATUS.PENDING })
      .update({ status: STATUS.EXPIRED, updated_at: new Date() })
      .returning('*');

    const row = Array.isArray(updated) ? updated[0] : updated;
    if (row) {
      await this._audit('admin_action.pending.expired', {
        actionId: action.id,
        operation: action.operation,
        requesterId: String(action.requester_id),
        expiresAt: action.expires_at ? new Date(action.expires_at).toISOString() : null,
      });
    }
    return row || null;
  }

  _hydrate(row) {
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      operation: row.operation,
      payload: this._parseJson(row.payload, {}),
      metadata: this._parseJson(row.metadata, {}),
      requesterId: row.requester_id,
      status: row.status,
      expiresAt: row.expires_at,
      approvedBy: row.approved_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _parseJson(value, fallback) {
    if (value === null || value === undefined) {
      return fallback;
    }
    if (typeof value === 'object') {
      return value;
    }
    try {
      return JSON.parse(value);
    } catch (_err) {
      return fallback;
    }
  }

  _safePayloadForAudit(payload) {
    if (!payload || typeof payload !== 'object') {
      return payload;
    }
    const redacted = {};
    const sensitiveKeys = ['secret', 'password', 'token', 'key', 'privateKey', 'apiKey'];
    for (const [k, v] of Object.entries(payload)) {
      if (sensitiveKeys.some((s) => k.toLowerCase().includes(s.toLowerCase()))) {
        redacted[k] = '[REDACTED]';
      } else {
        redacted[k] = v;
      }
    }
    return redacted;
  }

  async _audit(action, details) {
    if (!this.auditLogService) {
      return;
    }
    try {
      if (typeof this.auditLogService.log === 'function') {
        await this.auditLogService.log({
          action,
          resourceType: 'pending_admin_action',
          resourceId: details.actionId || null,
          details,
          timestamp: new Date().toISOString(),
        });
      } else if (typeof this.auditLogService.record === 'function') {
        await this.auditLogService.record(action, details);
      }
    } catch (err) {
      this.logger.error(
        { err, action, details },
        'Failed to write audit log for pending admin action'
      );
    }
  }
}

PendingAdminActionService.STATUS = STATUS;
PendingAdminActionService.PendingAdminActionError = PendingAdminActionError;
PendingAdminActionService.DEFAULT_FOUR_EYES_OPERATIONS = DEFAULT_FOUR_EYES_OPERATIONS;

module.exports = PendingAdminActionService;
module.exports.PendingAdminActionService = PendingAdminActionService;
module.exports.PendingAdminActionError = PendingAdminActionError;
module.exports.STATUS = STATUS;