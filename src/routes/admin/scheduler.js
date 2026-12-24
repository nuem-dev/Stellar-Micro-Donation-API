const { bestEffort } = require('../../utils/bestEffort');
/**
 * Admin Scheduler Routes
 *
 * RESPONSIBILITY: Admin endpoints for scheduler status and control
 * OWNER: Backend Team
 */

const express = require('express');
const router = express.Router();
const { checkPermission } = require('../../middleware/rbac');
const { PERMISSIONS } = require('../../utils/permissions');
const asyncHandler = require('../../utils/asyncHandler');
const { payloadSizeLimiter, ENDPOINT_LIMITS } = require('../../middleware/payloadSizeLimiter');
const AuditLogService = require('../../services/AuditLogService');
const { requireApproval, requireDifferentApprover } = require('../../middleware/rbac');
const PendingActionService = require('../../services/PendingActionService');

/**
 * GET /admin/scheduler/status
 * Returns detailed scheduler status including running state, last tick info, and next execution time.
 */
router.get('/status', checkPermission(PERMISSIONS.ADMIN_ALL), asyncHandler(async (req, res, next) => {
  try {
    const serviceContainer = require('../../config/serviceContainer');
    const recurringDonationScheduler = serviceContainer.getRecurringDonationScheduler();
    const status = recurringDonationScheduler.getDetailedStatus();
    
    res.json({
      success: true,
      data: status,
    });
  } catch (err) {
    next(err);
  }
}));

/**
 * POST /admin/scheduler/pause
 * Pause the scheduler (stops executing ticks) without stopping the server process.
 * Idempotent - pausing an already-paused scheduler returns success.
 */
router.post('/pause', checkPermission(PERMISSIONS.ADMIN_ALL), payloadSizeLimiter(ENDPOINT_LIMITS.admin), asyncHandler(async (req, res, next) => {
  try {
    const serviceContainer = require('../../config/serviceContainer');
    const recurringDonationScheduler = serviceContainer.getRecurringDonationScheduler();
    
    const wasPaused = recurringDonationScheduler.isPaused();
    recurringDonationScheduler.pause();
    
    // Audit log
    AuditLogService.log({
      category: AuditLogService.CATEGORY.SYSTEM,
      action: 'SCHEDULER_PAUSED',
      severity: AuditLogService.SEVERITY.MEDIUM,
      result: 'SUCCESS',
      requestId: req.id,
      ipAddress: req.ip,
      resource: '/admin/scheduler/pause',
      details: {
        wasPaused,
      },
    }).catch(bestEffort('src/routes/admin/scheduler.js:60'));

    res.json({
      success: true,
      data: {
        paused: true,
        message: wasPaused ? 'Scheduler was already paused' : 'Scheduler paused successfully',
      },
    });
  } catch (err) {
    next(err);
  }
}));

/**
 * POST /admin/scheduler/resume
 * Resume a paused scheduler.
 * Idempotent - resuming a running scheduler returns success.
 */
router.post('/resume', checkPermission(PERMISSIONS.ADMIN_ALL), payloadSizeLimiter(ENDPOINT_LIMITS.admin), asyncHandler(async (req, res, next) => {
  try {
    const serviceContainer = require('../../config/serviceContainer');
    const recurringDonationScheduler = serviceContainer.getRecurringDonationScheduler();
    
    const wasPaused = recurringDonationScheduler.isPaused();
    recurringDonationScheduler.resume();
    
    // Audit log
    AuditLogService.log({
      category: AuditLogService.CATEGORY.SYSTEM,
      action: 'SCHEDULER_RESUMED',
      severity: AuditLogService.SEVERITY.MEDIUM,
      result: 'SUCCESS',
      requestId: req.id,
      ipAddress: req.ip,
      resource: '/admin/scheduler/resume',
      details: {
        wasPaused,
      },
    }).catch(bestEffort('src/routes/admin/scheduler.js:99'));

    res.json({
      success: true,
      data: {
        resumed: true,
        message: wasPaused ? 'Scheduler resumed successfully' : 'Scheduler was already running',
      },
    });
  } catch (err) {
    next(err);
  }
}));

/**
 * GET /admin/pending-actions
 * List pending admin actions awaiting a second approver.
 * Expired actions are marked as expired and audit-logged.
 */
router.get('/pending-actions', checkPermission(PERMISSIONS.ADMIN_ALL), asyncHandler(async (req, res, next) => {
  try {
    const pendingActions = await PendingActionService.listPending({ expireStale: true });

    res.json({
      success: true,
      data: pendingActions,
    });
  } catch (err) {
    next(err);
  }
}));

/**
 * POST /admin/pending-actions/:id/approve
 * Approve a pending admin action as a different admin, then execute it.
 */
router.post(
  '/pending-actions/:id/approve',
  checkPermission(PERMISSIONS.ADMIN_ALL),
  requireDifferentApprover,
  payloadSizeLimiter(ENDPOINT_LIMITS.admin),
  asyncHandler(async (req, res, next) => {
    try {
      const result = await PendingActionService.approve(req.params.id, {
        approverId: req.admin ? req.admin.id : req.user && req.user.id,
        requestId: req.id,
        ipAddress: req.ip,
      });

      res.json({
        success: true,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  })
);

/**
 * POST /admin/pending-actions/:id/reject
 * Reject a pending admin action as a different admin.
 */
router.post(
  '/pending-actions/:id/reject',
  checkPermission(PERMISSIONS.ADMIN_ALL),
  requireDifferentApprover,
  payloadSizeLimiter(ENDPOINT_LIMITS.admin),
  asyncHandler(async (req, res, next) => {
    try {
      const result = await PendingActionService.reject(req.params.id, {
        approverId: req.admin ? req.admin.id : req.user && req.user.id,
        reason: req.body && req.body.reason,
        requestId: req.id,
        ipAddress: req.ip,
      });

      res.json({
        success: true,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  })
);

/**
 * POST /admin/kek/rotate
 * Queue a KEK rotation pending action requiring a second admin's approval.
 */
router.post(
  '/kek/rotate',
  checkPermission(PERMISSIONS.ADMIN_ALL),
  requireApproval('kek_rotation'),
  payloadSizeLimiter(ENDPOINT_LIMITS.admin),
  asyncHandler(async (req, res, next) => {
    try {
      const pendingAction = await PendingActionService.create({
        operation: 'kek_rotation',
        requestedBy: req.admin ? req.admin.id : req.user && req.user.id,
        payload: req.body || {},
        requestId: req.id,
        ipAddress: req.ip,
      });

      res.status(202).json({
        success: true,
        data: pendingAction,
      });
    } catch (err) {
      next(err);
    }
  })
);

// Register executor for the KEK rotation pending action.
PendingActionService.registerExecutor('kek_rotation', async (action) => {
  const serviceContainer = require('../../config/serviceContainer');
  const kekService = serviceContainer.getKekService
    ? serviceContainer.getKekService()
    : require('../../services/KekService');
  return kekService.rotateKek(action.payload || {});
});

module.exports = router;
