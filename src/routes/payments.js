const express = require('express');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { authenticateToken } = require('../middleware/auth');
const momoService = require('../services/momoService');

const router = express.Router();
const prisma = new PrismaClient();

const PREMIUM_SUPPORT_AMOUNT_RWF = Number(process.env.PREMIUM_SUPPORT_AMOUNT_RWF || 500);
const PREMIUM_DURATION_DAYS = Number(process.env.PREMIUM_DURATION_DAYS || 30);

const normalizeMsisdn = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `250${digits.slice(1)}`;
  if (digits.length === 9) digits = `250${digits}`;
  return digits;
};

// Grant premium access to a user after successful payment
const grantPremium = async (userId) => {
  const premiumUntil = new Date(Date.now() + PREMIUM_DURATION_DAYS * 24 * 60 * 60 * 1000);
  return prisma.user.update({
    where: { id: userId },
    data: { isPremium: true, premiumSince: new Date(), premiumUntil },
    select: { id: true, isPremium: true, premiumSince: true, premiumUntil: true },
  });
};

// POST /api/payments/mtn/initialize — authenticated user pays premium support via MTN
router.post('/mtn/initialize', authenticateToken, async (req, res) => {
  let paymentRecord = null;
  try {
    const amount = Math.round(Number(req.body?.amount || PREMIUM_SUPPORT_AMOUNT_RWF));
    const msisdn = normalizeMsisdn(req.body?.msisdn);

    if (!msisdn || !/^250[37]\d{8}$/.test(msisdn)) {
      return res.status(400).json({ success: false, error: 'Invalid phone number. Use 2507XXXXXXXX' });
    }
    if (!Number.isFinite(amount) || amount < 100) {
      return res.status(400).json({ success: false, error: 'Invalid amount' });
    }

    const referenceId = momoService.generateReferenceId();

    paymentRecord = await prisma.supportPayment.create({
      data: {
        userId: req.user.id,
        provider: 'MTN_MOMO',
        purpose: 'PREMIUM_SUPPORT',
        amount,
        currency: 'RWF',
        status: 'PENDING',
        txRef: referenceId,
        customerEmail: req.user.email,
      },
    });

    await momoService.requestToPay({
      referenceId,
      amount,
      msisdn,
      externalId: paymentRecord.id,
      payerMessage: `Umunsi.com premium ${amount} RWF`,
      payeeNote: 'Umunsi.com premium support',
    });

    return res.json({
      success: true,
      message: 'Payment request sent. Approve on your phone.',
      data: { paymentId: paymentRecord.id, referenceId, amount, currency: 'RWF', status: 'PENDING' },
    });
  } catch (error) {
    console.error('MTN initialize error:', error);
    if (paymentRecord?.id) {
      await prisma.supportPayment.update({
        where: { id: paymentRecord.id },
        data: { status: 'FAILED', errorMessage: error.message },
      }).catch(() => null);
    }
    return res.status(500).json({ success: false, error: error.message || 'Payment failed' });
  }
});

// GET /api/payments/mtn/verify/:referenceId — poll MTN status, grant premium on success
router.get('/mtn/verify/:referenceId', authenticateToken, async (req, res) => {
  try {
    const payment = await prisma.supportPayment.findFirst({
      where: { txRef: req.params.referenceId, userId: req.user.id },
    });
    if (!payment) return res.status(404).json({ success: false, error: 'Payment not found' });
    if (payment.status === 'SUCCESS') {
      const user = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { isPremium: true, premiumUntil: true },
      });
      return res.json({ success: true, data: { payment, premium: user } });
    }

    const mtn = await momoService.checkPaymentStatus(payment.txRef);
    const updated = await prisma.supportPayment.update({
      where: { id: payment.id },
      data: {
        status: mtn.status,
        providerStatus: mtn.mtnStatus,
        flwTransactionId: mtn.financialTransactionId || payment.flwTransactionId,
        paidAt: mtn.status === 'SUCCESS' ? new Date() : null,
      },
    });

    let premium = null;
    if (mtn.status === 'SUCCESS') premium = await grantPremium(req.user.id);

    return res.json({
      success: true,
      message: mtn.status === 'SUCCESS' ? 'Payment verified, premium activated'
        : mtn.status === 'PENDING' ? 'Payment still pending' : 'Payment failed',
      data: { payment: updated, premium },
    });
  } catch (error) {
    console.error('MTN verify error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Verify failed' });
  }
});

router.get('/me', authenticateToken, async (req, res) => {
  try {
    const [user, payments] = await Promise.all([
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { id: true, email: true, isPremium: true, premiumSince: true, premiumUntil: true },
      }),
      prisma.supportPayment.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, provider: true, purpose: true, amount: true, currency: true, status: true, txRef: true, paidAt: true, createdAt: true },
      }),
    ]);
    return res.json({ success: true, data: { user, payments } });
  } catch (error) {
    console.error('Payment profile error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch payment history' });
  }
});

module.exports = router;
