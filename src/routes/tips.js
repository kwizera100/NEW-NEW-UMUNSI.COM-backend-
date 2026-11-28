// Backend: "Dutere Inkunga" (Support Writer) tips route — MTN MoMo tips on articles.
// Config lives inside data/payment-config.json under `tipConfig`.
// Tip + withdrawal records live in data/tips.json (same style as article-payments.json).
const express = require('express');
const { body, validationResult } = require('express-validator');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

const prisma = new PrismaClient();
const router = express.Router();

const DATA_DIR = path.join(__dirname, '../../data');
const PAYMENT_CONFIG_FILE = path.join(DATA_DIR, 'payment-config.json');
const TIPS_FILE = path.join(DATA_DIR, 'tips.json');

const momoService = require('../services/momoService');

const DEFAULT_TIP_CONFIG = {
  enabled: true,
  price: 2000,
  currency: 'RWF',
  authorPercent: 50,
  minWithdraw: 7000,
};

// ---------- storage helpers ----------
function ensureFiles() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(TIPS_FILE)) {
    fs.writeFileSync(TIPS_FILE, JSON.stringify({ tips: {}, withdrawals: {} }, null, 2), 'utf8');
  }
}

function loadTips() {
  ensureFiles();
  try {
    const raw = JSON.parse(fs.readFileSync(TIPS_FILE, 'utf8') || '{}');
    return { tips: raw.tips || {}, withdrawals: raw.withdrawals || {} };
  } catch {
    return { tips: {}, withdrawals: {} };
  }
}

function saveTips(data) {
  ensureFiles();
  fs.writeFileSync(TIPS_FILE, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
}

function getTipConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(PAYMENT_CONFIG_FILE, 'utf8') || '{}');
    return { ...DEFAULT_TIP_CONFIG, ...(raw.tipConfig || {}) };
  } catch {
    return DEFAULT_TIP_CONFIG;
  }
}

const normalizeMsisdn = (raw) => {
  if (!raw) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('250')) return digits;
  if (digits.startsWith('0')) return `250${digits.slice(1)}`;
  if (digits.length === 9) return `250${digits}`;
  return digits;
};

function authorEarnings(authorId) {
  const { tips, withdrawals } = loadTips();
  // Authors only see successful payments — pending/failed attempts are admin-only.
  const authorTips = Object.values(tips).filter((t) => t.authorId === authorId && t.status === 'SUCCESS');
  const authorWithdrawals = Object.values(withdrawals).filter((w) => w.userId === authorId);
  const earned = authorTips.filter((t) => t.status === 'SUCCESS').reduce((s, t) => s + (t.authorShare || 0), 0);
  const pendingWithdraw = authorWithdrawals.filter((w) => w.status === 'PENDING').reduce((s, w) => s + (w.amount || 0), 0);
  const withdrawn = authorWithdrawals.filter((w) => w.status === 'PAID' || w.status === 'APPROVED').reduce((s, w) => s + (w.amount || 0), 0);
  return {
    earned,
    pendingWithdraw,
    withdrawn,
    available: Math.max(0, earned - pendingWithdraw - withdrawn),
    tips: authorTips.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
    withdrawals: authorWithdrawals.sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))),
  };
}

// ---------- public ----------

// GET /api/tips/config — public tip settings (price, enabled)
router.get('/config', (req, res) => {
  res.json({ success: true, tipConfig: getTipConfig() });
});

// POST /api/tips/mtn/requesttopay — reader sends a tip to the article's author
router.post('/mtn/requesttopay', [
  body('postId').notEmpty().isString(),
  body('msisdn').notEmpty().isString(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, error: 'Validation failed', details: errors.array() });
  }

  try {
    const cfg = getTipConfig();
    if (!cfg.enabled) {
      return res.status(400).json({ success: false, error: 'Tips are currently disabled' });
    }

    const msisdn = normalizeMsisdn(req.body.msisdn);
    const amount = Math.round(Number(cfg.price) || 0);
    if (!msisdn || !/^250[37]\d{8}$/.test(msisdn)) {
      return res.status(400).json({ success: false, error: 'Invalid phone number. Use MTN format 2507XXXXXXXX or 078XXXXXXX' });
    }
    if (!amount || amount < 100) {
      return res.status(400).json({ success: false, error: 'Invalid tip amount' });
    }

    const post = await prisma.post.findUnique({
      where: { id: req.body.postId },
      select: { id: true, title: true, authorId: true },
    });
    if (!post) return res.status(404).json({ success: false, error: 'Article not found' });

    const authorShare = Math.round(amount * (Number(cfg.authorPercent) || 50) / 100);
    const referenceId = momoService.generateReferenceId();

    await momoService.requestToPay({
      referenceId,
      amount,
      msisdn,
      externalId: post.id,
      payerMessage: `Dutere Inkunga — tip: ${(post.title || 'Umunsi.com').slice(0, 60)}`,
      payeeNote: 'Umunsi.com author tip',
    });

    const data = loadTips();
    data.tips[referenceId] = {
      referenceId,
      postId: post.id,
      postTitle: post.title || '',
      authorId: post.authorId,
      msisdn,
      amount,
      authorShare,
      platformShare: amount - authorShare,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
      paidAt: null,
    };
    saveTips(data);

    return res.json({ success: true, referenceId, status: 'PENDING', amount });
  } catch (error) {
    console.error('Tip requesttopay error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Payment request failed' });
  }
});

// GET /api/tips/mtn/status/:referenceId — poll tip payment status
router.get('/mtn/status/:referenceId', async (req, res) => {
  try {
    const { referenceId } = req.params;
    const data = loadTips();
    const record = data.tips[referenceId];
    if (!record) return res.status(404).json({ success: false, error: 'Payment not found' });

    if (record.status !== 'SUCCESS') {
      const mtn = await momoService.checkPaymentStatus(referenceId);
      record.status = mtn.status;
      if (mtn.status === 'SUCCESS') record.paidAt = new Date().toISOString();
      data.tips[referenceId] = record;
      saveTips(data);
    }

    return res.json({ success: true, status: record.status, reason: null, amount: record.amount });
  } catch (error) {
    console.error('Tip status error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Status check failed' });
  }
});

// ---------- author ----------

// GET /api/tips/author/earnings — logged-in author's earnings summary
router.get('/author/earnings', authenticateToken, (req, res) => {
  try {
    const cfg = getTipConfig();
    const summary = authorEarnings(req.user.id);
    res.json({ success: true, minWithdraw: cfg.minWithdraw, ...summary });
  } catch (error) {
    console.error('Author earnings error:', error);
    res.status(500).json({ success: false, error: 'Failed to load earnings' });
  }
});

// POST /api/tips/author/withdraw — request a payout (minWithdraw required)
router.post('/author/withdraw', authenticateToken, async (req, res) => {
  try {
    const cfg = getTipConfig();
    const summary = authorEarnings(req.user.id);

    const msisdn = normalizeMsisdn(req.body?.msisdn || '');
    if (!msisdn || !/^250[37]\d{8}$/.test(msisdn)) {
      return res.status(400).json({ success: false, error: 'Shyiramo numero ya MTN MoMo (2507XXXXXXXX)' });
    }
    if (summary.available < cfg.minWithdraw) {
      return res.status(400).json({ success: false, error: `Withdrawal requires at least ${cfg.minWithdraw} RWF` });
    }

    const data = loadTips();
    const id = crypto.randomUUID();
    data.withdrawals[id] = {
      id,
      userId: req.user.id,
      userName: [req.user.firstName, req.user.lastName].filter(Boolean).join(' ') || req.user.username || req.user.email,
      msisdn,
      amount: summary.available,
      status: 'PENDING',
      requestedAt: new Date().toISOString(),
      resolvedAt: null,
      note: '',
    };
    saveTips(data);

    res.json({ success: true, withdrawal: data.withdrawals[id] });
  } catch (error) {
    console.error('Withdraw error:', error);
    res.status(500).json({ success: false, error: 'Failed to request withdrawal' });
  }
});

// ---------- admin ----------

// GET /api/tips/admin/attempts — every payment attempt (incl. failed/pending) with payer phone — admin only
router.get('/admin/attempts', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { tips } = loadTips();
    const list = Object.values(tips)
      .map((t) => ({
        referenceId: t.referenceId,
        postId: t.postId,
        postTitle: t.postTitle,
        authorId: t.authorId,
        msisdn: t.msisdn,
        amount: t.amount,
        authorShare: t.authorShare,
        platformShare: t.platformShare,
        status: t.status,
        createdAt: t.createdAt,
        paidAt: t.paidAt,
      }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json({ success: true, attempts: list });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to load attempts' });
  }
});

// GET /api/tips/admin/summary — platform totals
router.get('/admin/summary', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { tips } = loadTips();
    const all = Object.values(tips).filter((t) => t.status === 'SUCCESS');
    res.json({
      success: true,
      totalTips: all.length,
      totalAmount: all.reduce((s, t) => s + (t.amount || 0), 0),
      platformShare: all.reduce((s, t) => s + (t.platformShare || 0), 0),
      authorShare: all.reduce((s, t) => s + (t.authorShare || 0), 0),
    });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to load summary' });
  }
});

// GET /api/tips/admin/withdrawals — list all withdrawal requests
router.get('/admin/withdrawals', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { withdrawals } = loadTips();
    const list = Object.values(withdrawals).sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
    res.json({ success: true, withdrawals: list });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to load withdrawals' });
  }
});

// PUT /api/tips/admin/withdrawals/:id — approve (mark paid) or reject
router.put('/admin/withdrawals/:id', authenticateToken, requireAdmin, (req, res) => {
  try {
    const { status, note } = req.body || {};
    if (!['PAID', 'REJECTED'].includes(String(status))) {
      return res.status(400).json({ success: false, error: 'status must be PAID or REJECTED' });
    }
    const data = loadTips();
    const w = data.withdrawals[req.params.id];
    if (!w) return res.status(404).json({ success: false, error: 'Withdrawal not found' });
    w.status = status;
    w.note = note || w.note || '';
    w.resolvedAt = new Date().toISOString();
    data.withdrawals[req.params.id] = w;
    saveTips(data);
    res.json({ success: true, withdrawal: w });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to update withdrawal' });
  }
});

module.exports = router;
