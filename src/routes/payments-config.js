// Backend: Payment & Ad config route
const express = require('express');
const { body, validationResult } = require('express-validator');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const router = express.Router();

const DATA_DIR = path.join(__dirname, '../../data');
const PAYMENT_CONFIG_FILE = path.join(DATA_DIR, 'payment-config.json');

// ==================== PAYMENT CONFIG ====================
const DEFAULT_PAYMENT_CONFIG = {
  updatedAt: new Date().toISOString(),
  packages: {
    weekly: { enabled: true, price: 1000, currency: 'RWF', label: 'Icyumweru (Weekly)' },
    monthly: { enabled: true, price: 3000, currency: 'RWF', label: 'Ukwezi (Monthly)' },
    yearly: { enabled: true, price: 25000, currency: 'RWF', label: 'Umwaka (Yearly)' },
  },
  paymentMethods: {
    mtn: { enabled: true, label: 'MTN Mobile Money', comingSoon: true },
    airtel: { enabled: true, label: 'Airtel Money', comingSoon: true },
    bank: {
      enabled: true,
      label: 'Bank Account',
      comingSoon: false,
      bankName: 'Bank of Kigali',
      accountName: 'Umunsi Media Ltd',
      accountNumber: '000-000-000000-00',
      swiftCode: 'BKRWRWRX',
    },
  },
  adConfig: {
    globalAdsense: true,
    globalAdsterra: true,
    defaultShowAds: true,
  },
  umunsiMediaSignupUrl: 'https://writer.umunsi.com/signup',
  thankYouMessage: "Murakoze kuba umugenerwabikorwa wa Umunsi.com! Ubu mushyize mu itsinda ry'abizera Umunsi Media. Twabayeje kuri email yawe ibyangombwa byo kwinjira ku murongo wa Umunsi Media.",
};

function ensureConfigFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PAYMENT_CONFIG_FILE)) {
    fs.writeFileSync(PAYMENT_CONFIG_FILE, JSON.stringify(DEFAULT_PAYMENT_CONFIG, null, 2), 'utf8');
  }
}

function getPaymentConfig() {
  ensureConfigFile();
  try {
    const raw = fs.readFileSync(PAYMENT_CONFIG_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return DEFAULT_PAYMENT_CONFIG;
  }
}

function savePaymentConfig(config) {
  ensureConfigFile();
  const merged = { ...getPaymentConfig(), ...config, updatedAt: new Date().toISOString() };
  fs.writeFileSync(PAYMENT_CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

// Mailtrap sender
const getMailtrapApiHost = () => process.env.MAILTRAP_API_HOST || 'send.api.mailtrap.io';

const sendViaMailtrapApi = async ({ token, from, to, subject, text, html, category }) => {
  const payload = JSON.stringify({ from, to: to.map((email) => ({ email })), subject, text, html, category });
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: getMailtrapApiHost(),
        path: '/api/send',
        method: 'POST',
        timeout: 15000,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(true);
          else reject(new Error(`Mailtrap API error (${res.statusCode}): ${body}`));
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Mailtrap API timeout')));
    req.write(payload);
    req.end();
  });
};

// ==================== ROUTES ====================

// GET /api/payment/config — public, returns packages + payment methods (no sensitive bank details for public)
router.get('/config', (req, res) => {
  const config = getPaymentConfig();
  res.json({
    success: true,
    packages: config.packages,
    paymentMethods: {
      mtn: { enabled: config.paymentMethods.mtn.enabled, label: config.paymentMethods.mtn.label, comingSoon: config.paymentMethods.mtn.comingSoon },
      airtel: { enabled: config.paymentMethods.airtel.enabled, label: config.paymentMethods.airtel.label, comingSoon: config.paymentMethods.airtel.comingSoon },
      bank: {
        enabled: config.paymentMethods.bank.enabled,
        label: config.paymentMethods.bank.label,
        comingSoon: config.paymentMethods.bank.comingSoon,
        bankName: config.paymentMethods.bank.bankName,
        accountName: config.paymentMethods.bank.accountName,
        accountNumber: config.paymentMethods.bank.accountNumber,
        swiftCode: config.paymentMethods.bank.swiftCode,
      },
    },
    adConfig: config.adConfig,
    umunsiMediaSignupUrl: config.umunsiMediaSignupUrl,
  });
});

// GET /api/payment/admin/config — admin, returns full config
router.get('/admin/config', (req, res) => {
  if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
  res.json({ success: true, config: getPaymentConfig() });
});

// PUT /api/payment/admin/config — admin, updates config
router.put('/admin/config', (req, res) => {
  if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const updated = savePaymentConfig(req.body);
    res.json({ success: true, config: updated, message: 'Ibyo wishyuye byabitswe neza' });
  } catch (error) {
    console.error('Error saving payment config:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});

// POST /api/payment/subscribe — user pays for subscription (bank transfer for now)
router.post('/subscribe', [
  body('package').isIn(['weekly', 'monthly', 'yearly', 'monthly500', 'quarterly', 'lifetime']).withMessage('Package ntabwo ari yo'),
  body('paymentMethod').isIn(['mtn', 'airtel', 'bank', 'card']).withMessage('Payment method ntabwo ari yo'),
  body('name').trim().isLength({ min: 2, max: 100 }).withMessage('Amazina agomba kuba hagati ya 2 na 100'),
  body('email').isEmail().normalizeEmail().withMessage('Email ntabwo ari yo'),
  body('phone').trim().isLength({ min: 5, max: 20 }).withMessage('Telefoni ntabwo ari yo'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: 'Validation Error', details: errors.array().map((e) => ({ field: e.path, message: e.msg })) });
  }

  try {
    const { package: pkg, paymentMethod, name, email, phone } = req.body;
    const config = getPaymentConfig();

    // Check if payment method is coming soon
    if (config.paymentMethods[paymentMethod]?.comingSoon) {
      return res.status(200).json({
        success: false,
        comingSoon: true,
        message: 'Iyi nzira y\'ishyura baza vuba cyane. Tugiye kuyishyira ku murongo!',
      });
    }

    // For bank: record subscription request and send email
    const token = process.env.MAILTRAP_API_TOKEN;
    const senderEmail = process.env.MAILTRAP_SENDER_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER;
    const senderName = process.env.MAILTRAP_SENDER_NAME || 'Umunsi.com';

    const packageInfo = config.packages[pkg];
    const bankInfo = config.paymentMethods.bank;

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <img src="https://www.umunsi.com/images/umunsi-logo.jpg" alt="Umunsi.com" style="height: 50px;" />
        </div>
        <h2 style="color: #e5b60d;">Murakoze kwishyura ku bijyanye n'Umunsi.com!</h2>
        <p>Yewe <strong>${name}</strong>,</p>
        <p>Wahisemo package ya <strong>${packageInfo.label}</strong> kuri <strong>${packageInfo.price} ${packageInfo.currency}</strong>.</p>
        <p>Kwishyura, ohereza amafaranga kuri konti yacu:</p>
        <div style="background: #f9f9f9; border-left: 4px solid #e5b60d; padding: 15px; margin: 20px 0; border-radius: 4px;">
          <p style="margin: 5px 0;"><strong>Bank:</strong> ${bankInfo.bankName}</p>
          <p style="margin: 5px 0;"><strong>Konti:</strong> ${bankInfo.accountName}</p>
          <p style="margin: 5px 0;"><strong>Numero ya konti:</strong> ${bankInfo.accountNumber}</p>
          <p style="margin: 5px 0;"><strong>Swift Code:</strong> ${bankInfo.swiftCode}</p>
          <p style="margin: 5px 0;"><strong>Amfaranga:</strong> ${packageInfo.price} ${packageInfo.currency}</p>
        </div>
        <p>Nyuma y'uko wishyuye, twemeza kwishyura kwawe hano: ${config.umunsiMediaSignupUrl}</p>
        <p>${config.thankYouMessage}</p>
        <p>Komeza usure <a href="https://www.umunsi.com" style="color: #e5b60d;">Umunsi.com</a> — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.</p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
        <p style="font-size: 12px; color: #999; text-align: center;">Umunsi.com — Menya amakuru yose haba mu Rwanda no mu mahanga, ubuzima n'urukundo mu mbere.</p>
      </div>
    `;

    if (token && senderEmail) {
      try {
        await sendViaMailtrapApi({
          token,
          from: { email: senderEmail, name: senderName },
          to: [email],
          subject: 'Kwishyura kwawe kwa Umunsi.com — Amakuru',
          text: `Murakoze kwishyura! Package: ${packageInfo.label} - ${packageInfo.price} ${packageInfo.currency}. Bank: ${bankInfo.bankName}, Konti: ${bankInfo.accountName}, Numero: ${bankInfo.accountNumber}. ${config.thankYouMessage}`,
          html,
          category: 'Payment Subscription',
        });
      } catch (err) {
        console.error('Payment email error:', err.message);
      }
    }

    res.json({
      success: true,
      message: "Twabayeje kuri email yawe amakuru y'ishyura. Reba email yawe ushize!",
      bankInfo: {
        bankName: bankInfo.bankName,
        accountName: bankInfo.accountName,
        accountNumber: bankInfo.accountNumber,
        swiftCode: bankInfo.swiftCode,
        amount: packageInfo.price,
        currency: packageInfo.currency,
      },
    });
  } catch (error) {
    console.error('Error in subscribe:', error);
    res.status(500).json({ error: 'Habayemo ikibazo. Gerageza nyuma.' });
  }
});

// ==================== ARTICLE AD CONFIG ====================
// GET /api/payment/article-ad-config/:postId — returns ad config for a specific article
router.get('/article-ad-config/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { id: true, isPremium: true, tags: true },
    });
    if (!post) {
      return res.status(404).json({ error: 'Inkuru ntabwo yabonetse' });
    }

    // Parse ad config from tags field (JSON stored in tags)
    let adConfig = { showAdsense: true, showAdsterra: true, isPremium: post.isPremium, sponsorName: '', sponsorUrl: '' };
    try {
      if (post.tags) {
        const parsed = JSON.parse(post.tags);
        if (parsed && typeof parsed === 'object') {
          adConfig = { ...adConfig, ...parsed.adConfig, isPremium: post.isPremium };
        }
      }
    } catch {
      // tags is not JSON, use defaults
    }

    const config = getPaymentConfig();
    // Apply global ad config defaults
    if (!config.adConfig.globalAdsense) adConfig.showAdsense = false;
    if (!config.adConfig.globalAdsterra) adConfig.showAdsterra = false;

    res.json({ success: true, adConfig });
  } catch (error) {
    console.error('Error fetching article ad config:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});

// PUT /api/payment/admin/article-ad-config/:postId — admin updates ad config for an article
router.put('/admin/article-ad-config/:postId', async (req, res) => {
  if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { postId } = req.params;
    const { showAdsense, showAdsterra, isPremium, sponsorName, sponsorUrl } = req.body;

    // Get existing tags
    const post = await prisma.post.findUnique({ where: { id: postId }, select: { tags: true } });
    if (!post) return res.status(404).json({ error: 'Inkuru ntabwo yabonetse' });

    let tagsData = {};
    try {
      if (post.tags) tagsData = JSON.parse(post.tags);
      if (typeof tagsData !== 'object' || Array.isArray(tagsData)) tagsData = {};
    } catch {
      tagsData = {};
    }

    tagsData.adConfig = {
      showAdsense: showAdsense !== undefined ? !!showAdsense : true,
      showAdsterra: showAdsterra !== undefined ? !!showAdsterra : true,
      sponsorName: sponsorName || '',
      sponsorUrl: sponsorUrl || '',
    };

    await prisma.post.update({
      where: { id: postId },
      data: {
        isPremium: !!isPremium,
        tags: JSON.stringify(tagsData),
      },
    });

    res.json({ success: true, message: 'Ibyo wishyuye byabitswe neza', adConfig: { ...tagsData.adConfig, isPremium: !!isPremium } });
  } catch (error) {
    console.error('Error updating article ad config:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});


// ==================== MTN MOMO ARTICLE PAYMENTS ====================
const momoService = require('../services/momoService');
const { createPayment, getPayment, updatePaymentStatus, isPaidForPost, attachUser } = require('../utils/articlePayments');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { authenticateToken } = require('../middleware/auth');

const normalizeMsisdn = (raw) => {
  if (!raw) return '';
  let digits = String(raw).replace(/\D/g, '');
  if (digits.startsWith('250')) return digits;
  if (digits.startsWith('0')) return `250${digits.slice(1)}`;
  if (digits.length === 9) return `250${digits}`;
  return digits;
};

// POST /api/payment/mtn/requesttopay — reader pays for a premium article
// Body: { postId, msisdn, amount }
router.post('/mtn/requesttopay', [
  body('postId').notEmpty().isString(),
  body('msisdn').notEmpty().isString(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ success: false, error: 'Validation failed', details: errors.array() });
  }

  try {
    const { postId } = req.body;
    const msisdn = normalizeMsisdn(req.body.msisdn);
    const amount = Math.round(Number(req.body.amount) || 0);

    if (!msisdn || !/^250[37]\d{8}$/.test(msisdn)) {
      return res.status(400).json({ success: false, error: 'Invalid phone number. Use MTN format 2507XXXXXXXX or 078XXXXXXX' });
    }
    if (!amount || amount < 100) {
      return res.status(400).json({ success: false, error: 'Invalid amount' });
    }

    // "subscription" = site-wide ad-free subscription (no post lookup)
    const isSubscription = postId === 'subscription';
    let post = null;
    if (!isSubscription) {
      post = await prisma.post.findUnique({ where: { id: postId }, select: { id: true, title: true, isPremium: true } });
      if (!post) {
        return res.status(404).json({ success: false, error: 'Article not found' });
      }
    }

    const referenceId = momoService.generateReferenceId();

    await momoService.requestToPay({
      referenceId,
      amount,
      msisdn,
      externalId: postId,
      payerMessage: isSubscription ? `Umunsi.com subscription ${amount} RWF` : `Premium article: ${(post.title || 'Umunsi.com').slice(0, 60)}`,
      payeeNote: isSubscription ? 'Umunsi.com ad-free subscription' : 'Umunsi.com premium article',
    });

    createPayment({ referenceId, postId, msisdn, amount });

    return res.json({
      success: true,
      referenceId,
      status: 'PENDING',
      message: 'Payment request sent. Please approve on your phone.',
    });
  } catch (error) {
    console.error('MTN requesttopay error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Payment request failed' });
  }
});

// GET /api/payment/mtn/status/:referenceId — poll payment status
router.get('/mtn/status/:referenceId', async (req, res) => {
  try {
    const { referenceId } = req.params;
    const record = getPayment(referenceId);
    if (!record) {
      return res.status(404).json({ success: false, error: 'Payment not found' });
    }
    if (record.status === 'SUCCESS') {
      return res.json({ success: true, status: 'SUCCESS', postId: record.postId });
    }

    const mtn = await momoService.checkPaymentStatus(referenceId);
    updatePaymentStatus(referenceId, mtn.status);

    return res.json({
      success: true,
      status: mtn.status, // SUCCESS | FAILED | PENDING
      reason: mtn.reason || null,
      postId: record.postId,
    });
  } catch (error) {
    console.error('MTN status error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Status check failed' });
  }
});

// GET /api/payment/mtn/access/:postId?ref=xxx — check if a payment unlocks a post
router.get('/mtn/access/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    const ref = String(req.query.ref || '');
    if (!ref) return res.json({ success: true, hasAccess: false });
    return res.json({ success: true, hasAccess: isPaidForPost(ref, postId) });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Access check failed' });
  }
});

// ==================== SUBSCRIPTION ACCOUNTS ====================

const planDaysForAmount = (amount) => {
  if (amount >= 10000) return null;   // lifetime
  if (amount >= 5000) return 90;      // 3 months
  return 30;                          // monthly
};
const premiumUntilForAmount = (amount) => {
  const d = planDaysForAmount(amount);
  return d ? new Date(Date.now() + d * 86400000) : new Date('2099-12-31T00:00:00.000Z');
};
const signUserToken = (user) => jwt.sign(
  { userId: user.id, role: user.role, username: user.username },
  process.env.JWT_SECRET || 'your-secret-key',
  { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
);
const safeUser = (u) => ({
  id: u.id, email: u.email, username: u.username, firstName: u.firstName,
  lastName: u.lastName, isPremium: u.isPremium, premiumUntil: u.premiumUntil, avatar: u.avatar,
});
const uniqueUsername = async (email) => {
  const base = String(email.split('@')[0]).toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'reader';
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? base.slice(0, 30) : `${base.slice(0, 24)}${Math.floor(Math.random() * 9000 + 1000)}`;
    const exists = await prisma.user.findUnique({ where: { username: candidate } });
    if (!exists) return candidate;
  }
  return `reader${Date.now()}`;
};

// Grant premium to a user from a successful subscription payment reference
const grantPremiumFromReference = async (userId, referenceId) => {
  const p = getPayment(referenceId);
  if (!p || p.postId !== 'subscription' || p.status !== 'SUCCESS') return null;
  const premiumUntil = premiumUntilForAmount(p.amount);
  const user = await prisma.user.update({
    where: { id: userId },
    data: { isPremium: true, premiumSince: new Date(), premiumUntil },
  });
  attachUser(referenceId, { userId, email: user.email });
  return user;
};

// POST /api/payment/subscribe-signup — after paying, create account with email+password
// Body: { referenceId, email, password, name }
router.post('/subscribe-signup', async (req, res) => {
  try {
    const { referenceId, email, password, name } = req.body || {};
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ success: false, error: 'Invalid email address' });
    }
    if (!password || String(password).length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
    }

    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    let user;
    if (existing) {
      const ok = await bcrypt.compare(String(password), existing.password);
      if (!ok) {
        return res.status(409).json({ success: false, error: 'Email already registered — wrong password. Try logging in.' });
      }
      user = existing;
    } else {
      const names = String(name || '').trim().split(/\s+/);
      const hashed = await bcrypt.hash(String(password), 10);
      user = await prisma.user.create({
        data: {
          email: normalizedEmail,
          username: await uniqueUsername(normalizedEmail),
          password: hashed,
          firstName: names[0] || normalizedEmail.split('@')[0],
          lastName: names.slice(1).join(' ') || 'Reader',
          role: 'READER',
        },
      });
    }

    if (referenceId) {
      const upgraded = await grantPremiumFromReference(user.id, String(referenceId));
      if (upgraded) user = upgraded;
    }
    await prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date() } }).catch(() => null);

    return res.json({ success: true, token: signUserToken(user), user: safeUser(user) });
  } catch (error) {
    console.error('subscribe-signup error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Signup failed' });
  }
});

// POST /api/payment/subscribe-google — Google sign-in after paying (or just login)
// Body: { idToken, referenceId? }
router.post('/subscribe-google', async (req, res) => {
  try {
    const { idToken, referenceId } = req.body || {};
    if (!idToken) return res.status(400).json({ success: false, error: 'Missing idToken' });

    const googleClientId = process.env.GOOGLE_CLIENT_ID;
    if (!googleClientId) {
      return res.status(503).json({ success: false, error: 'Google sign-in not configured' });
    }

    const payload = await new Promise((resolve, reject) => {
      https.get(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, (r) => {
        let data = '';
        r.on('data', (c) => (data += c));
        r.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      }).on('error', reject);
    });

    if (!payload || payload.aud !== googleClientId || !payload.email) {
      return res.status(401).json({ success: false, error: 'Invalid Google token' });
    }

    const normalizedEmail = String(payload.email).trim().toLowerCase();
    let user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (!user) {
      const randomPass = await bcrypt.hash(require('crypto').randomBytes(24).toString('hex'), 10);
      const names = String(payload.name || '').trim().split(/\s+/);
      user = await prisma.user.create({
        data: {
          email: normalizedEmail,
          username: await uniqueUsername(normalizedEmail),
          password: randomPass,
          firstName: payload.given_name || names[0] || normalizedEmail.split('@')[0],
          lastName: payload.family_name || names.slice(1).join(' ') || 'Reader',
          role: 'READER',
          avatar: payload.picture || null,
          isVerified: true,
        },
      });
    }

    if (referenceId) {
      const upgraded = await grantPremiumFromReference(user.id, String(referenceId));
      if (upgraded) user = upgraded;
    }
    await prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date() } }).catch(() => null);

    return res.json({ success: true, token: signUserToken(user), user: safeUser(user) });
  } catch (error) {
    console.error('subscribe-google error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Google sign-in failed' });
  }
});

// GET /api/payment/subscription/me — is this login still premium? (cross-device sync)
router.get('/subscription/me', authenticateToken, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { email: true, firstName: true, lastName: true, avatar: true, isPremium: true, premiumUntil: true },
    });
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });
    const active = Boolean(user.isPremium && (!user.premiumUntil || new Date(user.premiumUntil) > new Date()));
    return res.json({ success: true, active, email: user.email, firstName: user.firstName, lastName: user.lastName, avatar: user.avatar, premiumUntil: user.premiumUntil });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Check failed' });
  }
});

// GET /api/payment/admin/attempts — admin: all payment attempts (success + failed)
router.get('/admin/attempts', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'ADMIN') return res.status(403).json({ success: false, error: 'Admin only' });
    const file = path.join(__dirname, '../../data/article-payments.json');
    let payments = {};
    try { payments = JSON.parse(fs.readFileSync(file, 'utf8')).payments || {}; } catch {}
    const attempts = Object.values(payments)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map((p) => ({
        referenceId: p.referenceId,
        type: p.postId === 'subscription' ? 'SUBSCRIPTION' : 'ARTICLE',
        postId: p.postId === 'subscription' ? null : p.postId,
        msisdn: p.msisdn,
        amount: p.amount,
        currency: 'RWF',
        status: p.status,
        createdAt: p.createdAt,
        paidAt: p.paidAt,
        userEmail: p.userEmail || null,
        plan: p.postId === 'subscription'
          ? (p.amount >= 10000 ? 'Lifetime' : p.amount >= 5000 ? '3 Months' : 'Monthly')
          : null,
      }));
    return res.json({ success: true, attempts });
  } catch (error) {
    console.error('admin attempts error:', error);
    return res.status(500).json({ success: false, error: 'Failed to load attempts' });
  }
});

// GET /api/payment/subscription/restore?msisdn=078XXXXXXX — returning payer restores access by phone
router.get('/subscription/restore', (req, res) => {
  try {
    const digits = String(req.query.msisdn || '').replace(/\D/g, '');
    const last9 = digits.slice(-9);
    const candidates = [digits, `250${last9}`, `0${last9}`].filter((v) => v.length >= 9);
    const file = path.join(__dirname, '../../data/article-payments.json');
    let payments = {};
    try { payments = JSON.parse(fs.readFileSync(file, 'utf8')).payments || {}; } catch {}
    const match = Object.values(payments)
      .filter((p) => p.postId === 'subscription' && p.status === 'SUCCESS' && p.paidAt && candidates.includes(String(p.msisdn || '')))
      .sort((a, b) => new Date(b.paidAt) - new Date(a.paidAt))[0];
    if (!match) return res.json({ success: true, active: false });

    const days = planDaysForAmount(match.amount);
    const paidAt = new Date(match.paidAt).getTime();
    const until = days ? new Date(paidAt + days * 86400000).toISOString() : null;
    const active = !until || new Date(until) > new Date();
    return res.json({ success: true, active, until, referenceId: active ? match.referenceId : null });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Restore failed' });
  }
});

// GET /api/payment/subscription/history — reader's own subscription payment history
router.get('/subscription/history', authenticateToken, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { email: true },
    });
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const file = path.join(__dirname, '../../data/article-payments.json');
    let payments = {};
    try { payments = JSON.parse(fs.readFileSync(file, 'utf8')).payments || {}; } catch {}

    const history = Object.values(payments)
      .filter((p) => p.postId === 'subscription' && (p.userId === req.user.id || (p.userEmail || '').toLowerCase() === user.email.toLowerCase()))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 20)
      .map((p) => ({
        referenceId: p.referenceId,
        amount: p.amount,
        msisdn: p.msisdn,
        status: p.status,
        plan: p.amount >= 10000 ? 'Lifetime' : p.amount >= 5000 ? '3 Months' : 'Monthly',
        createdAt: p.createdAt,
        paidAt: p.paidAt,
      }));
    return res.json({ success: true, history });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to load history' });
  }
});

module.exports = router;


