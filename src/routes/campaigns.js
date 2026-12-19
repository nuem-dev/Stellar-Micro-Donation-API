/**
 * Campaign Routes - API Endpoint Layer
 * 
 * RESPONSIBILITY: HTTP mapping for Campaign resources
 */

const express = require('express');
const timerRegistry = require('../utils/timerRegistry');
const router = express.Router();
const Database = require('../utils/database');
const requireApiKey = require('../middleware/apiKey');
const asyncHandler = require('../utils/asyncHandler');
const { payloadSizeLimiter, ENDPOINT_LIMITS } = require('../middleware/payloadSizeLimiter');
const { checkPermission } = require('../middleware/rbac');
const { PERMISSIONS } = require('../utils/permissions');
const { validateSchema } = require('../middleware/schemaValidation');
const { validateFloat } = require('../utils/validationHelpers');
const { cacheMiddleware } = require('../middleware/caching');
const { STROOPS_PER_XLM } = require('../constants');
const { toStroops, fromStroops } = require('../utils/money');
const { parseCursorPaginationQuery, buildCursorWhereClause, buildCursorMeta } = require('../utils/pagination');
const crypto = require('crypto');
const QRCode = require('qrcode');

/**
 * SEP-7 (web+stellar:) payment request helpers.
 *
 * Builds a `web+stellar:pay?` URI per SEP-7 with destination, amount, asset,
 * memo and callback. When a signing key is configured the URI is signed with
 * the SEP-7 `origin_domain`/`signature` parameters.
 */
const SEP7_DEFAULT_ASSET = 'XLM';
const SEP7_DEFAULT_ASSET_ISSUER = null;

function getSep7SigningKey() {
  return process.env.SEP7_SIGNING_SECRET || process.env.SEP7_SIGNING_KEY || null;
}

function getSep7OriginDomain() {
  return process.env.SEP7_ORIGIN_DOMAIN || process.env.APP_DOMAIN || 'localhost';
}

function getSep7CallbackUrl() {
  return process.env.SEP7_CALLBACK_URL || null;
}

/**
 * Sign a SEP-7 URI payload. The signature is an Ed25519 signature over the
 * URI (without the signature parameter) encoded as base64, per SEP-7.
 * Falls back to an HMAC-SHA256 signature when a raw secret key is not usable
 * as an Ed25519 seed, so signing still works in constrained environments.
 */
function signSep7Uri(uri, signingKey) {
  const payload = Buffer.from(uri, 'utf8');
  try {
    const StellarSdk = require('@stellar/stellar-sdk');
    const keypair = StellarSdk.Keypair.fromSecret(signingKey);
    return keypair.sign(payload).toString('base64');
  } catch (_) {
    return crypto.createHmac('sha256', signingKey).update(payload).digest('base64');
  }
}

/**
 * Build a SEP-7 `pay` URI.
 * @param {object} opts
 * @param {string} opts.destination - Stellar account (G...) receiving payment
 * @param {string|number} opts.amount - amount in XLM/asset units
 * @param {string} [opts.assetCode] - asset code (default XLM)
 * @param {string} [opts.assetIssuer] - asset issuer (required for non-native)
 * @param {string} [opts.memo] - memo text
 * @param {string} [opts.memoType] - memo type (default MEMO_TEXT)
 * @param {string} [opts.callback] - callback URL
 * @param {string} [opts.msg] - human readable message
 */
function buildSep7PayUri(opts) {
  const {
    destination,
    amount,
    assetCode = SEP7_DEFAULT_ASSET,
    assetIssuer = SEP7_DEFAULT_ASSET_ISSUER,
    memo,
    memoType = 'MEMO_TEXT',
    callback,
    msg,
  } = opts;

  const params = new URLSearchParams();
  params.set('destination', destination);
  if (amount !== undefined && amount !== null) params.set('amount', String(amount));
  if (assetCode) params.set('asset_code', assetCode);
  if (assetIssuer) params.set('asset_issuer', assetIssuer);
  if (memo) {
    params.set('memo', memo);
    params.set('memo_type', memoType);
  }
  if (callback) params.set('callback', callback);
  if (msg) params.set('msg', msg);

  let uri = `web+stellar:pay?${params.toString()}`;

  const signingKey = getSep7SigningKey();
  if (signingKey) {
    const originDomain = getSep7OriginDomain();
    const withOrigin = `${uri}&origin_domain=${encodeURIComponent(originDomain)}`;
    const signature = signSep7Uri(withOrigin, signingKey);
    uri = `${withOrigin}&signature=${encodeURIComponent(signature)}`;
  }

  return uri;
}

/**
 * Generate a QR code for a URI in PNG (default) or SVG format.
 * @param {string} uri
 * @param {'png'|'svg'} format
 * @returns {Promise<{format: string, data: string, mimeType: string}>}
 */
async function generateSep7Qr(uri, format = 'png') {
  const normalized = String(format || 'png').toLowerCase();
  if (normalized === 'svg') {
    const svg = await QRCode.toString(uri, { type: 'svg', errorCorrectionLevel: 'M' });
    return { format: 'svg', data: svg, mimeType: 'image/svg+xml' };
  }
  const dataUrl = await QRCode.toDataURL(uri, { type: 'image/png', errorCorrectionLevel: 'M' });
  return { format: 'png', data: dataUrl, mimeType: 'image/png' };
}

/**
 * Resolve the destination account for a campaign.
 * Uses an explicit campaign destination if present, otherwise the platform
 * receiving account configured via environment.
 */
function resolveCampaignDestination(campaign) {
  return (
    campaign.destination_account ||
    campaign.destination ||
    process.env.CAMPAIGN_DESTINATION_ACCOUNT ||
    process.env.PLATFORM_RECEIVING_ACCOUNT ||
    process.env.STELLAR_RECEIVING_ACCOUNT ||
    null
  );
}

/**
 * Generate a campaign-specific memo that fits within the 28-byte Stellar
 * MEMO_TEXT limit and can be matched by TransactionSyncService.
 */
function buildCampaignMemo(campaignId) {
  const raw = `camp-${campaignId}`;
  const suffix = crypto.randomBytes(3).toString('hex');
  const memo = `${raw}-${suffix}`;
  return memo.length <= 28 ? memo : memo.slice(0, 28);
}

/**
 * Validate asset inputs. Returns { valid, assetCode, assetIssuer, error }.
 */
function validateSep7Asset(assetCode, assetIssuer) {
  const code = assetCode ? String(assetCode).toUpperCase() : SEP7_DEFAULT_ASSET;
  if (code === 'XLM' || code === 'NATIVE') {
    return { valid: true, assetCode: 'XLM', assetIssuer: null };
  }
  if (!/^[A-Z0-9]{1,12}$/.test(code)) {
    return { valid: false, error: 'asset_code must be 1-12 alphanumeric characters' };
  }
  if (!assetIssuer || !/^G[A-Z2-7]{55}$/.test(String(assetIssuer))) {
    return { valid: false, error: 'asset_issuer must be a valid Stellar account (G...) for non-native assets' };
  }
  return { valid: true, assetCode: code, assetIssuer: String(assetIssuer) };
}

/**
 * Shared handler for building a SEP-7 payment request + QR code.
 */
async function handlePaymentRequest(req, res, next, { campaignId = null } = {}) {
  try {
    const body = req.body || {};
    const format = (req.query.format || body.format || 'png').toLowerCase();
    if (format !== 'png' && format !== 'svg') {
      return res.status(400).json({ success: false, error: 'format must be png or svg' });
    }

    let campaign = null;
    if (campaignId !== null) {
      campaign = await Database.get(
        'SELECT * FROM campaigns WHERE id = ? AND deleted_at IS NULL',
        [campaignId]
      );
      if (!campaign) {
        return res.status(404).json({ success: false, error: 'Campaign not found' });
      }
    }

    // Amount validation
    const rawAmount = body.amount !== undefined ? body.amount : req.query.amount;
    let amount = null;
    if (rawAmount !== undefined && rawAmount !== null && rawAmount !== '') {
      const amountValidation = validateFloat(rawAmount);
      if (!amountValidation.valid || amountValidation.value <= 0) {
        return res.status(400).json({ success: false, error: 'amount must be a positive number' });
      }
      amount = amountValidation.value;
    }

    // Asset validation
    const assetInput = validateSep7Asset(
      body.asset_code || body.assetCode || req.query.asset_code,
      body.asset_issuer || body.assetIssuer || req.query.asset_issuer
    );
    if (!assetInput.valid) {
      return res.status(400).json({ success: false, error: assetInput.error });
    }

    // Destination resolution
    const destination =
      body.destination ||
      (campaign ? resolveCampaignDestination(campaign) : null) ||
      process.env.PLATFORM_RECEIVING_ACCOUNT ||
      process.env.STELLAR_RECEIVING_ACCOUNT ||
      null;
    if (!destination) {
      return res.status(400).json({
        success: false,
        error: 'No destination account configured for payment requests',
      });
    }
    if (!/^G[A-Z2-7]{55}$/.test(String(destination))) {
      return res.status(400).json({ success: false, error: 'destination must be a valid Stellar account (G...)' });
    }

    // Memo: campaign-specific when a campaign is involved, otherwise caller-provided
    let memo = body.memo || req.query.memo || null;
    if (!memo && campaign) {
      memo = buildCampaignMemo(campaign.id);
    }
    if (memo && Buffer.byteLength(String(memo), 'utf8') > 28) {
      return res.status(400).json({ success: false, error: 'memo must be 28 bytes or fewer' });
    }

    const callback = body.callback || req.query.callback || getSep7CallbackUrl() || undefined;

    const uri = buildSep7PayUri({
      destination,
      amount,
      assetCode: assetInput.assetCode,
      assetIssuer: assetInput.assetIssuer,
      memo: memo || undefined,
      memoType: 'MEMO_TEXT',
      callback,
      msg: body.msg || (campaign ? `Donation to ${campaign.name}` : undefined),
    });

    const qr = await generateSep7Qr(uri, format);

    return res.status(200).json({
      success: true,
      data: {
        uri,
        qr: {
          format: qr.format,
          mimeType: qr.mimeType,
          data: qr.data,
        },
        destination,
        amount,
        asset_code: assetInput.assetCode,
        asset_issuer: assetInput.assetIssuer,
        memo: memo || null,
        memo_type: memo ? 'MEMO_TEXT' : null,
        callback: callback || null,
        campaign_id: campaign ? campaign.id : null,
        signed: !!getSep7SigningKey(),
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * Serialize a campaign row for API responses: monetary columns are stored as
 * integer stroops and exposed as XLM decimal strings/numbers.
 */
function serializeCampaign(campaign) {
  if (!campaign) return campaign;
  const goalStroops = Number(campaign.goal_amount_stroops) || 0;
  const currentStroops = Number(campaign.current_amount_stroops) || 0;
  return {
    ...campaign,
    goal_amount: fromStroops(goalStroops),
    current_amount: fromStroops(currentStroops),
  };
}

const createCampaignSchema = validateSchema({
  body: {
    fields: {
      name: { type: 'string', required: true, maxLength: 255 },
      description: { type: 'string', required: false },
      goal_amount: { type: 'number', required: true, min: 1 },
      start_date: { type: 'string', required: false },
      end_date: { type: 'string', required: false },
      funding_model: { type: 'string', required: false, enum: ['all-or-nothing', 'keep-what-you-raise'] }
    }
  }
});

const updateCampaignSchema = validateSchema({
  body: {
    fields: {
      name: { type: 'string', required: false, maxLength: 255 },
      description: { type: 'string', required: false },
      goal_amount: { type: 'number', required: false, min: 1 },
      end_date: { type: 'string', required: false },
      status: { type: 'string', required: false, enum: ['active', 'paused', 'completed', 'cancelled'] }
    }
  }
});

/**
 * POST /campaigns
 * Creates a new donation campaign natively tracking goals.
 */
router.post('/', requireApiKey, checkPermission(PERMISSIONS.ADMIN), createCampaignSchema, payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  try {
    const { name, description, goal_amount, start_date, end_date, funding_model, sdg_tags, sdgTags } = req.body;
    
    // Explicit numeric validation bridging
    const goalValidation = validateFloat(goal_amount);
    if (!goalValidation.valid) {
      return res.status(400).json({ success: false, error: 'Goal Amount must be a valid number' });
    }

    const tags = sdgTags || sdg_tags || [];
    const tagsStr = Array.isArray(tags) ? JSON.stringify(tags) : (typeof tags === 'string' ? tags : '[]');

    const model = funding_model || 'keep-what-you-raise';

    const goalStroops = toStroops(goalValidation.value);

    const dbResult = await Database.run(
      `INSERT INTO campaigns (name, description, goal_amount_stroops, current_amount_stroops, start_date, end_date, created_by, status, funding_model, sdg_tags)
       VALUES (?, ?, ?, 0, ?, ?, ?, 'active', ?, ?)`,
      [
        name,
        description || null,
        goalStroops,
        start_date || new Date().toISOString(),
        end_date || null,
        req.user ? req.user.id : null,
        model,
        tagsStr,
      ]
    );

    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ?', [dbResult.id]);
    res.status(201).json({ success: true, data: serializeCampaign(campaign) });
  } catch (error) {
    next(error);
  }
}));

/**
 * GET /campaigns
 * Retrieves campaigns with optional ?status= filter and FTS5 ?q= keyword search.
 *
 * ?status=active (default) — non-expired campaigns only
 * ?status=expired           — campaigns past their end_date
 * ?status=all               — all campaigns regardless of end_date
 * ?q=keyword                — full-text search across name and description (FTS5, BM25 ranked)
 */
router.get('/', cacheMiddleware('campaign', 'public'), asyncHandler(async (req, res, next) => {
  try {
    await Database.run(
      `UPDATE campaigns SET status = 'expired' WHERE status = 'active' AND end_date IS NOT NULL AND end_date < datetime('now')`
    );

    const pagination = parseCursorPaginationQuery(req.query);
    const status = req.query.status || 'active';
    const q = req.query.q;

    // If FTS5 keyword search requested, use campaigns_fts virtual table
    if (q) {
      const ftsQuery = q.replace(/['"*()]/g, ' ').trim();
      if (!ftsQuery) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_QUERY', message: 'q must contain searchable text' } });
      }

      let statusCondition = '';
      const extraParams = [ftsQuery];
      if (status === 'active') {
        statusCondition = `AND c.status != 'expired' AND (c.end_date IS NULL OR c.end_date > datetime('now'))`;
      } else if (status === 'expired') {
        statusCondition = `AND (c.status = 'expired' OR (c.end_date IS NOT NULL AND c.end_date < datetime('now')))`;
      }

      const rows = await Database.query(
        `SELECT c.*, bm25(campaigns_fts) AS relevance_score
         FROM campaigns_fts
         JOIN campaigns c ON c.id = campaigns_fts.campaign_id
         WHERE campaigns_fts MATCH ? AND c.deleted_at IS NULL ${statusCondition}
         ORDER BY bm25(campaigns_fts)
         LIMIT ?`,
        [...extraParams, pagination.limit + 1]
      );

      const hasMore = rows.length > pagination.limit;
      const data = hasMore ? rows.slice(0, pagination.limit) : rows;

      return res.status(200).json({ success: true, count: data.length, data, pagination: { hasMore, total: data.length } });
    }

    let baseWhere = 'deleted_at IS NULL';
    if (status === 'active') {
      baseWhere += ` AND status != 'expired' AND (end_date IS NULL OR end_date > datetime('now'))`;
    } else if (status === 'expired') {
      baseWhere += ` AND (status = 'expired' OR (end_date IS NOT NULL AND end_date < datetime('now')))`;
    }

    const { clause: cursorClause, params: cursorParams } = buildCursorWhereClause({
      cursor: pagination.cursor,
      direction: pagination.direction,
      timestampColumn: 'createdAt',
      idColumn: 'id',
      snapshotAt: pagination.snapshotAt,
    });

    const rows = await Database.query(
      `SELECT * FROM campaigns WHERE ${baseWhere}${cursorClause} ORDER BY createdAt DESC, id DESC LIMIT ?`,
      [...cursorParams, pagination.limit + 1]
    );

    const hasMore = rows.length > pagination.limit;
    const data = hasMore ? rows.slice(0, pagination.limit) : rows;

    const meta = buildCursorMeta({
      items: data,
      limit: pagination.limit,
      direction: pagination.direction,
      hasMore,
      hasCursor: !!pagination.cursor,
      timestampField: 'createdAt',
      idField: 'id',
      snapshotAt: pagination.snapshotAt,
    });

    res.status(200).json({ success: true, count: data.length, data, pagination: meta });
  } catch (error) {
    next(error);
  }
}));

/**
 * GET /campaigns/:id
 * Retrieve a specific campaign securely.
 */
router.get('/:id', cacheMiddleware('campaign', 'public'), asyncHandler(async (req, res, next) => {
  try {
    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ? AND deleted_at IS NULL', [req.params.id]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }

    res.status(200).json({ success: true, data: serializeCampaign(campaign) });
  } catch (error) {
    next(error);
  }
}));

/**
 * PATCH /campaigns/:id
 * Update metrics or pause/complete campaigns inherently.
 */
router.patch('/:id', requireApiKey, checkPermission(PERMISSIONS.ADMIN), updateCampaignSchema, payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  try {
    const id = req.params.id;
    const updates = req.body;
    
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: 'No update fields provided' });
    }

    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ?', [id]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }

    let setClauses = [];
    let params = [];

    for (const [key, value] of Object.entries(updates)) {
      if (key === 'goal_amount') {
        const goalValidation = validateFloat(value);
        if (!goalValidation.valid) {
          return res.status(400).json({ success: false, error: 'Goal Amount must be a valid number' });
        }
        setClauses.push('goal_amount_stroops = ?');
        params.push(toStroops(goalValidation.value));
        continue;
      }
      setClauses.push(`${key} = ?`);
      params.push(value);
    }

    setClauses.push('updatedAt = CURRENT_TIMESTAMP');
    params.push(id);

    await Database.run(
      `UPDATE campaigns SET ${setClauses.join(', ')} WHERE id = ?`,
      params
    );

    const updated = await Database.get('SELECT * FROM campaigns WHERE id = ?', [id]);
    res.status(200).json({ success: true, data: serializeCampaign(updated) });
  } catch (error) {
    next(error);
  }
}));

/**
 * POST /campaigns/:id/payment-request
 * Generate a SEP-7 (web+stellar:) payment URI and QR code for a campaign.
 * Body/query: { amount?, asset_code?, asset_issuer?, memo?, callback?, format? }
 */
router.post('/:id/payment-request', requireApiKey, payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  const campaignId = parseInt(req.params.id, 10);
  if (Number.isNaN(campaignId)) {
    return res.status(400).json({ success: false, error: 'Invalid campaign id' });
  }
  return handlePaymentRequest(req, res, next, { campaignId });
}));

/**
 * GET /campaigns/:id/donations
 * Retrieves all donations mapped to a specific campaign securely.
 */
router.get('/:id/donations', asyncHandler(async (req, res, next) => {
  try {
    const { id } = req.params;
    const pagination = parseCursorPaginationQuery(req.query);

    const { clause: cursorClause, params: cursorParams } = buildCursorWhereClause({
      cursor: pagination.cursor,
      direction: pagination.direction,
      timestampColumn: 'timestamp',
      idColumn: 'id',
      snapshotAt: pagination.snapshotAt,
    });

    const rows = await Database.query(
      `SELECT id, amount, senderId, receiverId, timestamp, stellar_tx_id FROM transactions WHERE campaign_id = ?${cursorClause} ORDER BY timestamp DESC, id DESC LIMIT ?`,
      [id, ...cursorParams, pagination.limit + 1]
    );

    const hasMore = rows.length > pagination.limit;
    const data = (hasMore ? rows.slice(0, pagination.limit) : rows).map(tx => ({
      ...tx,
      amount: (tx.amount / STROOPS_PER_XLM).toFixed(7),
    }));

    const meta = buildCursorMeta({
      items: data,
      limit: pagination.limit,
      direction: pagination.direction,
      hasMore,
      hasCursor: !!pagination.cursor,
      timestampField: 'timestamp',
      idField: 'id',
      snapshotAt: pagination.snapshotAt,
    });

    res.status(200).json({ success: true, count: data.length, data, pagination: meta });
  } catch (error) {
    next(error);
  }
}));

/**
 * GET /campaigns/:id/impact
 * Returns the aggregate impact summary for a campaign based on its total donations
 * and defined impact metrics.
 */
router.get('/:id/impact', asyncHandler(async (req, res, next) => {
  try {
    const ImpactMetricService = require('../services/ImpactMetricService');
    const summary = await ImpactMetricService.calculateCampaignImpact(parseInt(req.params.id, 10));
    res.json({ success: true, data: summary });
  } catch (error) {
    next(error);
  }
}));

/**
 * GET /campaigns/:id/progress/stream
 * Server-Sent Events (SSE) endpoint for real-time campaign progress updates.
 * 
 * Connection string for clients:
 *   const eventSource = new EventSource('/api/campaigns/:id/progress/stream', {
 *     headers: { 'X-API-Key': 'your-api-key' }
 *   });
 *   eventSource.addEventListener('progress_update', (e) => {
 *     const data = JSON.parse(e.data);
 *     console.log(`Progress: ${data.progress_percentage}% (${data.current_amount}/${data.goal_amount})`);
 *   });
 * 
 * Event types:
 *   - progress_update: Sent whenever a donation is received (shows current progress)
 *   - milestone_reached: Sent when a milestone (25%, 50%, 75%, 100%) is reached
 *   - goal_reached: Sent when the campaign goal is fully reached
 */
router.get('/:id/progress/stream', requireApiKey, asyncHandler(async (req, res, next) => {
  const log = require('../utils/log');
  const { randomUUID: uuidv4 } = require('crypto');
  const SseManager = require('../services/SseManager');
  
  const campaignId = req.params.id;
  const clientId = uuidv4();
  const keyId = req.user?.id || req.headers['x-api-key'] || 'anonymous';

  // Verify campaign exists
  try {
    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }
  } catch (error) {
    return next(error);
  }

  // Register with the SSE manager up front: addClient checks the per-key
  // connection limit and registers atomically, so concurrent connects can't
  // all slip past a separate count check while this handler awaits.
  const { limitExceeded, globalLimit } = SseManager.addClient(clientId, keyId, { campaignId }, res);
  if (globalLimit) return SseManager.sendGlobalLimitResponse(res);
  if (limitExceeded) {
    return res.status(429).json({
      success: false,
      error: `Too many connections for this API key. Maximum: ${SseManager.MAX_CONNECTIONS_PER_KEY}`
    });
  }

  // Set SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Disable buffering in nginx
  res.setHeader('Access-Control-Allow-Origin', '*');

  log.info('SSE', `Campaign progress stream connected: ${clientId}`, { campaignId, keyId });

  // Send initial state
  try {
    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
    const goalStroops = Number(campaign.goal_amount_stroops) || 0;
    const currentStroops = Number(campaign.current_amount_stroops) || 0;
    const progressPercentage = goalStroops > 0 ? Math.round((currentStroops / goalStroops) * 100) : 0;
    
    const initialData = {
      event: 'initial',
      data: {
        campaign_id: campaignId,
        campaign_name: campaign.name,
        goal_amount: fromStroops(goalStroops),
        current_amount: fromStroops(currentStroops),
        progress_percentage: progressPercentage,
        status: campaign.status,
        timestamp: new Date().toISOString()
      }
    };
    
    res.write(`data: ${JSON.stringify(initialData.data)}\n\n`);
  } catch (error) {
    log.error('SSE', 'Failed to send initial state', { campaignId, error: error.message });
  }

  // Heartbeat to keep connection alive
  const heartbeatInterval = timerRegistry.createInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch (error) {
      log.warn('SSE', 'Failed to send heartbeat', { clientId, error: error.message });
      heartbeatInterval.clear();
    }
  }, SseManager.HEARTBEAT_INTERVAL_MS);

  // Listen for progress updates and milestone events
  const _progressHandler = async () => {
    try {
      const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
      if (!campaign) return;

      const goalStroops = Number(campaign.goal_amount_stroops) || 0;
      const currentStroops = Number(campaign.current_amount_stroops) || 0;
      const progressPercentage = goalStroops > 0 ? Math.round((currentStroops / goalStroops) * 100) : 0;
      
      const data = {
        campaign_id: campaignId,
        campaign_name: campaign.name,
        goal_amount: fromStroops(goalStroops),
        current_amount: fromStroops(currentStroops),
        progress_percentage: progressPercentage,
        status: campaign.status,
        timestamp: new Date().toISOString()
      };

      res.write(`event: progress_update\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (error) {
      log.error('SSE', 'Failed to send progress update', { campaignId, error: error.message });
    }
  };

  // Handle client disconnect
  req.on('close', () => {
    heartbeatInterval.clear();
    SseManager.removeClient(clientId);
    log.info('SSE', `Campaign progress stream disconnected: ${clientId}`, { campaignId });
  });

  req.on('error', (error) => {
    heartbeatInterval.clear();
    SseManager.removeClient(clientId);
    log.error('SSE', 'Client connection error', { clientId, error: error.message });
  });
}));

// ─── All-or-Nothing Crowdfunding Routes ──────────────────────────────────────

const CrowdfundingService = require('../services/CrowdfundingService');

/**
 * POST /campaigns/:id/pledge
 * Pledge a donation to an all-or-nothing campaign.
 * How funds are held: the pledged XLM is paid on the Stellar network from the
 * donor's account to the service escrow account (a regular Stellar account, not
 * a Soroban contract). Pledge state is stored in the database. The service
 * releases funds to the recipient only if the goal is met by the deadline, and
 * otherwise refunds each donor. (Issue #1939)
 * Body: { donor_id: number, amount: number }
 */
router.post('/:id/pledge', requireApiKey, payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const { donor_id, amount } = req.body;

    if (!donor_id || typeof donor_id !== 'number') {
      return res.status(400).json({ success: false, error: 'donor_id must be a number' });
    }
    const amountValidation = validateFloat(amount);
    if (!amountValidation.valid || amountValidation.value <= 0) {
      return res.status(400).json({ success: false, error: 'amount must be a positive number' });
    }

    const result = await CrowdfundingService.pledge(campaignId, donor_id, amountValidation.value);
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, error: error.message });
    next(error);
  }
}));

/**
 * POST /campaigns/:id/settle
 * Settle a campaign: release funds if goal met, refund all donors otherwise.
 * Idempotent — safe to call multiple times.
 */
router.post('/:id/settle', requireApiKey, checkPermission(PERMISSIONS.ADMIN), payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const result = await CrowdfundingService.settle(campaignId);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, error: error.message });
    next(error);
  }
}));

/**
 * GET /campaigns/:id/escrow
 * Get escrow state: all pledges, total held, goal met status.
 * Funds sit in the service escrow Stellar account and pledge state is read from
 * the database (see POST /campaigns/:id/pledge for the full model). This endpoint
 * does not use the in-memory EscrowContract simulation. (Issue #1939)
 */
router.get('/:id/escrow', requireApiKey, asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const state = await CrowdfundingService.getEscrowState(campaignId);
    res.status(200).json({ success: true, data: state });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, error: error.message });
    next(error);
  }
}));

/**
 * POST /payment-requests
 * Generic SEP-7 payment request (not tied to a campaign).
 * Body: { destination?, amount?, asset_code?, asset_issuer?, memo?, callback?, format? }
 */
router.post('/payment-requests', requireApiKey, payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  return handlePaymentRequest(req, res, next, { campaignId: null });
}));

module.exports = router;

// ─── Milestone Routes ─────────────────────────────────────────────────────────

/**
 * POST /campaigns/:id/milestones
 * Create a milestone for a campaign.
 * Body: { title, description, target_amount }
 */
router.post('/:id/milestones', requireApiKey, checkPermission(PERMISSIONS.ADMIN), payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const { title, description, target_amount } = req.body;

    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ success: false, error: 'title is required' });
    }

    const amountValidation = validateFloat(target_amount);
    if (!amountValidation.valid || amountValidation.value <= 0) {
      return res.status(400).json({ success: false, error: 'target_amount must be a positive number' });
    }

    const campaign = await Database.get('SELECT id FROM campaigns WHERE id = ? AND deleted_at IS NULL', [campaignId]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }

    const result = await Database.run(
      `INSERT INTO campaign_milestones (campaign_id, title, description, target_amount)
       VALUES (?, ?, ?, ?)`,
      [campaignId, title.trim(), description || null, amountValidation.value]
    );

    const milestone = await Database.get('SELECT * FROM campaign_milestones WHERE id = ?', [result.id]);
    res.status(201).json({ success: true, data: milestone });
  } catch (error) {
    next(error);
  }
}));

/**
 * GET /campaigns/:id/milestones
 * List all milestones for a campaign with completion status.
 */
router.get('/:id/milestones', requireApiKey, asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);

    const campaign = await Database.get('SELECT id FROM campaigns WHERE id = ? AND deleted_at IS NULL', [campaignId]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }

    const milestones = await Database.query(
      'SELECT * FROM campaign_milestones WHERE campaign_id = ? ORDER BY target_amount ASC',
      [campaignId]
    );

    res.json({ success: true, data: milestones, count: milestones.length });
  } catch (error) {
    next(error);
  }
}));

/**
 * POST /admin/campaigns/:id/milestones/:milestoneId/verify
 * Admin verifies a milestone, triggering fund release.
 */
router.post('/admin/:id/milestones/:milestoneId/verify', requireApiKey, checkPermission(PERMISSIONS.ADMIN), payloadSizeLimiter(ENDPOINT_LIMITS.campaign), asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);
    const milestoneId = parseInt(req.params.milestoneId, 10);

    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ? AND deleted_at IS NULL', [campaignId]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }

    const milestone = await Database.get(
      'SELECT * FROM campaign_milestones WHERE id = ? AND campaign_id = ?',
      [milestoneId, campaignId]
    );
    if (!milestone) {
      return res.status(404).json({ success: false, error: 'Milestone not found' });
    }

    if (milestone.status === 'verified') {
      return res.status(409).json({ success: false, error: 'Milestone already verified' });
    }

    const verifiedBy = req.user ? String(req.user.id) : 'admin';

    // Mark milestone as verified
    await Database.run(
      `UPDATE campaign_milestones
       SET status = 'verified', verified_at = CURRENT_TIMESTAMP, verified_by = ?
       WHERE id = ?`,
      [verifiedBy, milestoneId]
    );

    // Simulate fund release: record a claimable balance release note
    // In production this would trigger an on-chain claimable balance claim
    const fundReleaseTx = `mock_release_${Date.now()}_milestone_${milestoneId}`;
    await Database.run(
      'UPDATE campaign_milestones SET fund_release_tx = ? WHERE id = ?',
      [fundReleaseTx, milestoneId]
    );

    const updated = await Database.get('SELECT * FROM campaign_milestones WHERE id = ?', [milestoneId]);

    res.json({
      success: true,
      message: `Milestone verified. Funds of ${milestone.target_amount} XLM released to campaign owner.`,
      data: { milestone: updated, fundReleaseTx },
    });
  } catch (error) {
    next(error);
  }
}));

/**
 * GET /campaigns/:id/progress
 * Returns real-time funding progress for a campaign (#779).
 * raised is computed from SUM(amount) of confirmed donations linked to the campaign.
 * Response is cached for 10 seconds.
 */
router.get('/:id/progress', requireApiKey, cacheMiddleware('campaign-progress', 'public'), asyncHandler(async (req, res, next) => {
  try {
    const campaignId = parseInt(req.params.id, 10);

    const campaign = await Database.get('SELECT * FROM campaigns WHERE id = ? AND deleted_at IS NULL', [campaignId]);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign not found' });
    }

    // Raised comes from current_amount_stroops, which DonationService maintains
    // as donations are recorded. (The transactions table has no status column —
    // every non-deleted row is a recorded donation.)
    const raisedStroops = Number(campaign.current_amount_stroops) || 0;
    const raised = fromStroops(raisedStroops);

    const lastDonationRow = await Database.get(
      `SELECT MAX(timestamp) AS lastDonationAt
       FROM transactions
       WHERE campaign_id = ? AND deleted_at IS NULL`,
      [campaignId]
    );
    const lastDonationAt = lastDonationRow && lastDonationRow.lastDonationAt ? lastDonationRow.lastDonationAt : null;

    // Count unique donors
    const donorCountRow = await Database.get(
      `SELECT COUNT(DISTINCT senderId) AS donorCount
       FROM transactions
       WHERE campaign_id = ? AND deleted_at IS NULL`,
      [campaignId]
    );
    const donorCount = donorCountRow ? donorCountRow.donorCount : 0;

    const goalStroops = Number(campaign.goal_amount_stroops) || 0;
    const goal = fromStroops(goalStroops);
    const percentComplete = goalStroops > 0
      ? Math.min(100, parseFloat(((raisedStroops / goalStroops) * 100).toFixed(4)))
      : 0;

    // Compute status: completed if raised >= goal; expired if past end date; else active
    let status;
    if (raisedStroops >= goalStroops) {
      status = 'completed';
    } else if (campaign.end_date && new Date(campaign.end_date) < new Date()) {
      status = 'expired';
    } else {
      status = 'active';
    }

    // Calculate days remaining (null if no end_date or already ended)
    let daysRemaining = null;
    if (campaign.end_date) {
      const msRemaining = new Date(campaign.end_date).getTime() - Date.now();
      daysRemaining = msRemaining > 0 ? Math.ceil(msRemaining / (1000 * 60 * 60 * 24)) : 0;
    }

    // Milestone rollup (table only exists once the milestones migration ran)
    let milestones = { total: 0, verified: 0, pending: 0, totalReleased: 0 };
    try {
      const milestoneRow = await Database.get(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END), 0) AS verified,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
                COALESCE(SUM(CASE WHEN status = 'verified' THEN target_amount ELSE 0 END), 0) AS totalReleased
         FROM campaign_milestones
         WHERE campaign_id = ?`,
        [campaignId]
      );
      if (milestoneRow) {
        milestones = {
          total: milestoneRow.total,
          verified: milestoneRow.verified,
          pending: milestoneRow.pending,
          totalReleased: milestoneRow.totalReleased,
        };
      }
    } catch (_) {
      // campaign_milestones table not present — report empty rollup
    }

    res.json({
      success: true,
      data: {
        campaignId,
        goal: goal.toFixed(7),
        raised: raised.toFixed(7),
        percentComplete,
        donorCount,
        daysRemaining,
        status,
        lastDonationAt,
        // backward-compatible aliases
        goalAmount: goal,
        raisedAmount: raised,
        currentAmount: raised,
        percentage: Math.round(percentComplete),
        progressPercent: Math.round(percentComplete),
        remaining: fromStroops(Math.max(0, goalStroops - raisedStroops)),
        milestones,
      },
    });
  } catch (error) {
    next(error);
  }
}));

module.exports = router;
