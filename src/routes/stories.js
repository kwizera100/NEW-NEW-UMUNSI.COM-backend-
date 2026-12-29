// UMUNSI Stories â€” "The Story Teller" serialized fiction.
//
// Writers publish stories made of episodes. Free episodes read open; the rest
// are unlocked with a single MTN MoMo payment per story. A paid fan gets an
// access token + 8-digit receipt code (same scheme as the D2F music sales).
const express = require('express');
const crypto = require('crypto');
const https = require('https');
const jwt = require('jsonwebtoken');
const slugify = require('slugify');
const { PrismaClient } = require('@prisma/client');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const momoService = require('../services/momoService');

const prisma = new PrismaClient();
const router = express.Router();

const MIN_PRICE_RWF = 100;
const MAX_PRICE_RWF = 500000;
const MAX_EPISODES = 200;
const ACCESS_TOKEN_SECONDS = 365 * 24 * 60 * 60;
const STORY_CATEGORIES = new Set(['URUKUNDO', 'UMURYANGO', 'IZITEYE UBWOBA', 'INKURU MPAMO']);

const SECRET = process.env.JWT_SECRET
  ? crypto.createHmac('sha256', process.env.JWT_SECRET).update('umunsi-stories-v1').digest('hex')
  : null;

const MTN_RE = /^2507[89]\d{7}$/;
const AIRTEL_RE = /^2507[23]\d{7}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const h = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((err) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ success: false, error: err.message, code: err.code });
    }
    next(err);
  });

const str = (v, max = 500) => String(v == null ? '' : v).trim().slice(0, max);
const cleanCategory = (v) => {
  const c = String(v || '').trim().toUpperCase().replace(/\s+/g, ' ');
  return STORY_CATEGORIES.has(c) ? c : 'URUKUNDO';
};

function normalizeMsisdn(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^250\d{9}$/.test(digits)) return digits;
  if (/^0\d{9}$/.test(digits)) return `250${digits.slice(1)}`;
  if (/^7\d{8}$/.test(digits)) return `250${digits}`;
  return digits;
}

// tiny fixed-window rate limiter
const buckets = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now > b.reset) {
    buckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  b.count += 1;
  return b.count <= max;
}

const receiptCode = (purchaseId) =>
  crypto.createHmac('sha256', SECRET).update(`story-receipt:${purchaseId}`).digest('hex').slice(0, 8).toUpperCase();

function verifyAccess(token, storyId) {
  try {
    const payload = jwt.verify(String(token || ''), SECRET, { algorithms: ['HS256'] });
    if (payload.typ !== 'sta' || payload.sid !== storyId) return null;
    return payload;
  } catch {
    return null;
  }
}

const uniqueSlug = async (title) => {
  const base = slugify(title, { lower: true, strict: true }) || 'story';
  for (let i = 0; i < 50; i += 1) {
    const slug = i === 0 ? base : `${base}-${crypto.randomBytes(2).toString('hex')}`;
    // eslint-disable-next-line no-await-in-loop
    const clash = await prisma.d2fStory.findUnique({ where: { slug }, select: { id: true } });
    if (!clash) return slug;
  }
  return `${base}-${Date.now()}`;
};

const maskMsisdn = (m) => String(m || '').replace(/^(\d{5})\d+(\d{3})$/, '$1•••••$2');

const storyView = (s, withEps = false) => ({
  id: s.id,
  slug: s.slug,
  title: s.title,
  writer: s.writer,
  place: s.place,
  description: s.description,
  coverImage: s.coverImage,
  priceRwf: s.priceRwf,
  category: s.category || 'URUKUNDO',
  published: s.published,
  episodeCount: s._count ? s._count.episodes : (s.episodes ? s.episodes.length : 0),
  freeCount: s.freeEps ? s.freeEps.length : undefined,
  episodes: withEps
    ? (s.episodes || [])
        .sort((a, b) => a.position - b.position)
        .map((e) => ({ id: e.id, position: e.position, title: e.title, isFree: e.isFree }))
    : undefined,
  createdAt: s.createdAt,
});

// ---------- public ----------

// GET /api/stories/public â€” published stories for the /stories catalog
router.get('/public', h(async (req, res) => {
  const stories = await prisma.d2fStory.findMany({
    where: { published: true },
    orderBy: { updatedAt: 'desc' },
    include: { _count: { select: { episodes: true } }, episodes: { where: { isFree: true, body: { not: '' } }, select: { id: true } } },
  });
  res.json({ success: true, stories: stories.map((s) => storyView({ ...s, freeEps: s.episodes })) });
}));

// GET /api/stories/public/story/:slug â€” story detail + episode list (no paid bodies)
router.get('/public/story/:slug', h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({
    where: { slug: String(req.params.slug) },
    include: {
      episodes: { where: { body: { not: '' } }, select: { id: true, position: true, title: true, isFree: true }, orderBy: { position: 'asc' } },
      _count: { select: { episodes: true } },
    },
  });
  if (!story || !story.published) throw new HttpError(404, 'Story not found');
  res.json({ success: true, story: storyView(story, true) });
}));

// GET /api/stories/public/story/:slug/read/:position?token= â€” episode text
router.get('/public/story/:slug/read/:position', h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({ where: { slug: String(req.params.slug) }, select: { id: true, published: true, priceRwf: true, title: true } });
  if (!story || !story.published) throw new HttpError(404, 'Story not found');
  const position = parseInt(req.params.position, 10);
  if (!Number.isInteger(position) || position < 1) throw new HttpError(400, 'Invalid episode');
  const ep = await prisma.d2fStoryEpisode.findUnique({
    where: { storyId_position: { storyId: story.id, position } },
    select: { id: true, position: true, title: true, body: true, isFree: true },
  });
  if (!ep) throw new HttpError(404, 'Episode not found');
  if (ep.isFree) {
    return res.json({ success: true, locked: false, episode: ep });
  }
  const access = verifyAccess(req.query.token, story.id);
  if (!access) throw new HttpError(401, 'This episode is locked. Unlock the story to keep reading.', 'LOCKED');
  res.json({ success: true, locked: false, episode: ep });
}));

// POST /api/stories/public/stories/:id/pay â€” push a MoMo prompt to the reader's phone
router.post('/public/stories/:id/pay', h(async (req, res) => {
  if (!SECRET) throw new HttpError(503, 'Stories are not configured');
  const msisdn = normalizeMsisdn(req.body?.msisdn);
  if (AIRTEL_RE.test(msisdn)) {
    throw new HttpError(400, 'Airtel Money is not available yet. Please pay with an MTN MoMo number (078 or 079).');
  }
  if (!MTN_RE.test(msisdn)) throw new HttpError(400, 'Enter a valid MTN MoMo number, for example 0788123456');

  const story = await prisma.d2fStory.findUnique({ where: { id: String(req.params.id) } });
  if (!story || !story.published) throw new HttpError(404, 'Story not found');
  if (story.priceRwf < MIN_PRICE_RWF) throw new HttpError(400, 'This story is free');

  const paid = await prisma.d2fStoryPurchase.findFirst({
    where: { storyId: story.id, msisdn, status: 'SUCCESS' },
    select: { id: true },
  });
  if (paid) {
    throw new HttpError(409, 'This number has already unlocked this story. Use "I already paid" with your receipt code.', 'ALREADY_PAID');
  }
  if (!allow(`spay:${msisdn}`, 5, 15 * 60 * 1000)) {
    throw new HttpError(429, 'Too many payment attempts. Please wait a few minutes.');
  }

  const referenceId = momoService.generateReferenceId();
  const purchase = await prisma.d2fStoryPurchase.create({
    data: { storyId: story.id, msisdn, amount: story.priceRwf, status: 'PENDING', referenceId },
  });

  try {
    await momoService.requestToPay({
      referenceId,
      amount: story.priceRwf,
      msisdn,
      externalId: purchase.id,
      payerMessage: `Umunsi story: ${story.title}`,
      payeeNote: 'Umunsi.com stories',
    });
  } catch (error) {
    console.error('Stories requestToPay failed:', error.message);
    await prisma.d2fStoryPurchase.update({ where: { id: purchase.id }, data: { status: 'FAILED' } }).catch(() => null);
    throw new HttpError(502, 'Could not reach MTN MoMo. Please try again.');
  }

  res.json({ success: true, referenceId, status: 'PENDING', amount: story.priceRwf });
}));

// Notify admins when a story is unlocked (fire-and-forget).
const sendStorySaleEmail = async ({ to, subject, text, html }) => {
  const token = process.env.MAILTRAP_API_TOKEN;
  const from = process.env.MAILTRAP_SENDER_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER;
  if (!token || !from || !to.length) return false;
  const payload = JSON.stringify({
    from: { email: from, name: process.env.MAILTRAP_SENDER_NAME || 'Umunsi.com' },
    to: to.map((email) => ({ email })),
    subject,
    text,
    html,
    category: 'Story Sale',
  });
  const host = process.env.MAILTRAP_API_HOST || 'send.api.mailtrap.io';
  return new Promise((resolve) => {
    const req = https.request(
      { hostname: host, path: '/api/send', method: 'POST', timeout: 10000,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode < 300)); }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(payload);
    req.end();
  });
};

const notifyStorySaleAdmin = async (purchase) => {
  try {
    const story = await prisma.d2fStory.findUnique({
      where: { id: purchase.storyId },
      select: { title: true, slug: true, priceRwf: true, userId: true },
    });
    // Notify the story's owner (Stories page admin/writer); fall back to site admins.
    let to = [];
    if (story?.userId) {
      const owner = await prisma.user.findUnique({ where: { id: story.userId }, select: { email: true, isActive: true } });
      if (owner?.isActive && owner.email) to = [owner.email];
    }
    if (!to.length) {
      const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { email: true } });
      to = admins.map((a) => a.email).filter(Boolean);
    }
    if (!story || !to.length) return;
    const masked = purchase.msisdn.replace(/^(\d{4})\d+(\d{3})$/, '$1****$2');
    const receipt = receiptCode(purchase.id);
    const when = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Kigali' });
    const subject = `Story unlocked: "${story.title}" — ${purchase.amount} RWF`;
    const text = [
      `A reader just paid to unlock a story on Umunsi.com.`,
      ``,
      `Story: ${story.title}`,
      `Link: https://www.umunsi.com/stories/${story.slug}`,
      `Amount: ${purchase.amount} RWF`,
      `Phone: ${masked}`,
      `Receipt code: ${receipt}`,
      `Time: ${when} (Kigali)`,
    ].join('\n');
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#1f2937">
        <h2 style="color:#059669;margin:0 0 12px">Story sale on Umunsi.com</h2>
        <p style="margin:0 0 16px;color:#4b5563">A reader just paid to unlock a story.</p>
        <table style="border-collapse:collapse;font-size:14px">
          <tr><td style="padding:4px 12px 4px 0;color:#6b7280">Story</td><td style="font-weight:700">${story.title}</td></tr>
          <tr><td style="padding:4px 12px 4px 0;color:#6b7280">Amount</td><td style="font-weight:700">${purchase.amount} RWF</td></tr>
          <tr><td style="padding:4px 12px 4px 0;color:#6b7280">Phone</td><td>${masked}</td></tr>
          <tr><td style="padding:4px 12px 4px 0;color:#6b7280">Receipt code</td><td style="font-family:monospace;font-weight:700">${receipt}</td></tr>
          <tr><td style="padding:4px 12px 4px 0;color:#6b7280">Time</td><td>${when} (Kigali)</td></tr>
        </table>
        <p style="margin-top:16px"><a href="https://www.umunsi.com/stories/${story.slug}" style="color:#059669">Open story</a></p>
      </div>`;
    await sendStorySaleEmail({ to, subject, text, html });
  } catch (e) {
    console.error('Story sale admin notification failed:', e?.message || e);
  }
};

async function settlePurchase(purchase) {
  if (purchase.status !== 'PENDING') return purchase.status;
  let mtn;
  try {
    mtn = await momoService.checkPaymentStatus(purchase.referenceId);
  } catch (error) {
    console.error('Stories status check failed:', error.message);
    return 'PENDING';
  }
  if (mtn.status === 'SUCCESS') {
    const underpaid = mtn.amount != null && mtn.amount < purchase.amount;
    const settled = await prisma.d2fStoryPurchase.updateMany({
      where: { id: purchase.id, status: 'PENDING' },
      data: underpaid
        ? { status: 'FAILED', providerTxId: mtn.financialTransactionId }
        : { status: 'SUCCESS', paidAt: new Date(), providerTxId: mtn.financialTransactionId },
    });
    if (!underpaid && settled.count === 1) {
      notifyStorySaleAdmin(purchase).catch(() => {});
    }
  } else if (mtn.status === 'FAILED') {
    await prisma.d2fStoryPurchase.updateMany({ where: { id: purchase.id, status: 'PENDING' }, data: { status: 'FAILED' } });
  } else {
    return 'PENDING';
  }
  const fresh = await prisma.d2fStoryPurchase.findUnique({ where: { id: purchase.id }, select: { status: true } });
  return fresh.status;
}

function issueAccess(purchase) {
  return {
    accessToken: jwt.sign({ typ: 'sta', pid: purchase.id, sid: purchase.storyId, exp: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_SECONDS }, SECRET),
    receiptCode: receiptCode(purchase.id),
  };
}

// GET /api/stories/public/payments/:referenceId â€” poll; returns access token once paid
router.get('/public/payments/:referenceId', h(async (req, res) => {
  if (!SECRET) throw new HttpError(503, 'Stories are not configured');
  const referenceId = String(req.params.referenceId);
  if (!UUID_RE.test(referenceId)) throw new HttpError(400, 'Invalid payment reference');
  const purchase = await prisma.d2fStoryPurchase.findUnique({ where: { referenceId } });
  if (!purchase) throw new HttpError(404, 'Payment not found');
  const status = await settlePurchase(purchase);
  if (status !== 'SUCCESS') return res.json({ success: true, status });
  res.json({ success: true, status: 'SUCCESS', ...issueAccess(purchase) });
}));

// POST /api/stories/public/redeem â€” restore access with the 8-digit receipt code
router.post('/public/redeem', h(async (req, res) => {
  if (!SECRET) throw new HttpError(503, 'Stories are not configured');
  const code = str(req.body?.receiptCode, 16).toUpperCase();
  if (!/^[0-9A-F]{8}$/.test(code)) throw new HttpError(400, 'Enter the 8-character receipt code');
  if (!allow(`sredeem:${req.ip}`, 20, 15 * 60 * 1000)) throw new HttpError(429, 'Too many attempts. Try again later.');

  const purchases = await prisma.d2fStoryPurchase.findMany({
    where: { status: 'SUCCESS' },
    select: { id: true, storyId: true, story: { select: { slug: true } } },
  });
  const match = purchases.find((p) => crypto.timingSafeEqual(Buffer.from(receiptCode(p.id)), Buffer.from(code)));
  if (!match) throw new HttpError(404, 'Receipt not found. Check the code and try again.');
  res.json({ success: true, storySlug: match.story.slug, ...issueAccess(match) });
}));

// ---------- writer (the storyteller's own panel) ----------

async function ownStory(req, id) {
  const story = await prisma.d2fStory.findUnique({ where: { id: String(id) } });
  if (!story || story.userId !== req.user.id) throw new HttpError(404, 'Story not found');
  return story;
}

// GET /api/stories/writer — the writer's own stories + sales stats
router.get('/writer', authenticateToken, h(async (req, res) => {
  const stories = await prisma.d2fStory.findMany({
    where: { userId: req.user.id },
    orderBy: { createdAt: 'desc' },
    include: {
      _count: { select: { episodes: true } },
      purchases: { where: { status: 'SUCCESS' }, select: { amount: true } },
    },
  });
  res.json({
    success: true,
    stories: stories.map((s) => ({
      ...storyView(s),
      unlocks: s.purchases.length,
      gross: s.purchases.reduce((t, p) => t + p.amount, 0),
      purchases: undefined,
    })),
  });
}));

// POST /api/stories/writer — writer creates a story (visible immediately)
router.post('/writer', authenticateToken, h(async (req, res) => {
  const title = str(req.body?.title, 200);
  if (!title) throw new HttpError(400, 'Title is required');
  const priceRwf = parseInt(req.body?.priceRwf, 10) || 0;
  if (priceRwf && (priceRwf < MIN_PRICE_RWF || priceRwf > MAX_PRICE_RWF)) {
    throw new HttpError(400, `Price must be between ${MIN_PRICE_RWF} and ${MAX_PRICE_RWF} RWF (or 0 for free)`);
  }
  const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { firstName: true, username: true } });
  const story = await prisma.d2fStory.create({
    data: {
      slug: await uniqueSlug(title),
      title,
      writer: str(req.body?.writer, 120) || user.firstName || user.username || 'Michou',
      place: str(req.body?.place, 120),
      description: str(req.body?.description, 5000),
      coverImage: str(req.body?.coverImage, 500),
      priceRwf,
      category: cleanCategory(req.body?.category),
      published: req.body?.published !== false,
      userId: req.user.id,
    },
    include: { _count: { select: { episodes: true } } },
  });
  res.json({ success: true, story: storyView(story) });
}));

// PUT /api/stories/writer/:id — edit own story
router.put('/writer/:id', authenticateToken, h(async (req, res) => {
  const story = await ownStory(req, req.params.id);
  const data = {};
  if (req.body?.title !== undefined) data.title = str(req.body.title, 200) || story.title;
  if (req.body?.writer !== undefined) data.writer = str(req.body.writer, 120);
  if (req.body?.place !== undefined) data.place = str(req.body.place, 120);
  if (req.body?.description !== undefined) data.description = str(req.body.description, 5000);
  if (req.body?.coverImage !== undefined) data.coverImage = str(req.body.coverImage, 500);
  if (req.body?.priceRwf !== undefined) {
    const priceRwf = parseInt(req.body.priceRwf, 10) || 0;
    if (priceRwf && (priceRwf < MIN_PRICE_RWF || priceRwf > MAX_PRICE_RWF)) {
      throw new HttpError(400, `Price must be between ${MIN_PRICE_RWF} and ${MAX_PRICE_RWF} RWF (or 0 for free)`);
    }
    data.priceRwf = priceRwf;
  }
  if (req.body?.category !== undefined) data.category = cleanCategory(req.body.category);
  if (req.body?.published !== undefined) data.published = !!req.body.published;
  const updated = await prisma.d2fStory.update({ where: { id: story.id }, data, include: { _count: { select: { episodes: true } } } });
  res.json({ success: true, story: storyView(updated) });
}));

// DELETE /api/stories/writer/:id — delete own story
router.delete('/writer/:id', authenticateToken, h(async (req, res) => {
  const story = await ownStory(req, req.params.id);
  await prisma.d2fStory.delete({ where: { id: story.id } });
  res.json({ success: true });
}));

// GET /api/stories/writer/:id/episodes — own episodes with bodies
router.get('/writer/:id/episodes', authenticateToken, h(async (req, res) => {
  const story = await ownStory(req, req.params.id);
  const episodes = await prisma.d2fStoryEpisode.findMany({ where: { storyId: story.id }, orderBy: { position: 'asc' } });
  res.json({ success: true, episodes });
}));

// POST /api/stories/writer/:id/episodes — add episode to own story
router.post('/writer/:id/episodes', authenticateToken, h(async (req, res) => {
  const story = await ownStory(req, req.params.id);
  const existing = await prisma.d2fStoryEpisode.findMany({ where: { storyId: story.id }, select: { position: true } });
  if (existing.length >= MAX_EPISODES) throw new HttpError(400, `A story can have at most ${MAX_EPISODES} episodes`);
  // position: honor the writer's explicit slot, else append after the highest one
  const reqPos = parseInt(req.body?.position, 10);
  let position;
  if (Number.isInteger(reqPos)) {
    if (reqPos < 1 || reqPos > MAX_EPISODES) throw new HttpError(400, `Episode position must be 1-${MAX_EPISODES}`);
    if (existing.some((e) => e.position === reqPos)) throw new HttpError(400, `Episode ${reqPos} already exists - edit it instead`);
    position = reqPos;
  } else {
    position = existing.reduce((m, e) => Math.max(m, e.position || 0), 0) + 1;
  }
  const ep = await prisma.d2fStoryEpisode.create({
    data: {
      storyId: story.id,
      position,
      title: str(req.body?.title, 200),
      body: String(req.body?.body || '').slice(0, 200000),
      isFree: req.body?.isFree !== undefined ? !!req.body.isFree : existing.length === 0,
    },
  });
  await prisma.d2fStory.update({ where: { id: story.id }, data: { updatedAt: new Date() } });
  res.json({ success: true, episode: ep });
}));

// PUT /api/stories/writer/episodes/:id — edit episode of own story
router.put('/writer/episodes/:id', authenticateToken, h(async (req, res) => {
  const ep = await prisma.d2fStoryEpisode.findUnique({ where: { id: String(req.params.id) }, include: { story: { select: { userId: true, id: true } } } });
  if (!ep || ep.story.userId !== req.user.id) throw new HttpError(404, 'Episode not found');
  const data = {};
  if (req.body?.title !== undefined) data.title = str(req.body.title, 200);
  if (req.body?.body !== undefined) data.body = String(req.body.body).slice(0, 200000);
  if (req.body?.isFree !== undefined) data.isFree = !!req.body.isFree;
  const updated = await prisma.d2fStoryEpisode.update({ where: { id: ep.id }, data });
  await prisma.d2fStory.update({ where: { id: ep.story.id }, data: { updatedAt: new Date() } });
  res.json({ success: true, episode: updated });
}));

// DELETE /api/stories/writer/episodes/:id — delete own episode
router.delete('/writer/episodes/:id', authenticateToken, h(async (req, res) => {
  const ep = await prisma.d2fStoryEpisode.findUnique({ where: { id: String(req.params.id) }, include: { story: { select: { userId: true } } } });
  if (!ep || ep.story.userId !== req.user.id) throw new HttpError(404, 'Episode not found');
  await prisma.d2fStoryEpisode.delete({ where: { id: ep.id } });
  res.json({ success: true });
}));

// GET /api/stories/writer/sales — every payment across the writer's stories
router.get('/writer/sales', authenticateToken, h(async (req, res) => {
  const stories = await prisma.d2fStory.findMany({
    where: req.user.role === 'ADMIN' ? {} : { userId: req.user.id },
    select: { id: true, title: true },
  });
  const titles = Object.fromEntries(stories.map((s) => [s.id, s.title]));
  const purchases = await prisma.d2fStoryPurchase.findMany({
    where: { status: 'SUCCESS', storyId: { in: stories.map((s) => s.id) } },
    orderBy: { paidAt: 'desc' },
    take: 300,
    select: { id: true, storyId: true, msisdn: true, amount: true, paidAt: true },
  });
  res.json({
    success: true,
    sales: purchases.map((b) => ({ id: b.id, story: titles[b.storyId] || '', phone: maskMsisdn(b.msisdn), amount: b.amount, paidAt: b.paidAt })),
  });
}));

// GET /api/stories/writer/:id/purchases — readers who paid (masked phone)
router.get('/writer/:id/purchases', authenticateToken, h(async (req, res) => {
  const story = await ownStory(req, req.params.id);
  const buyers = await prisma.d2fStoryPurchase.findMany({
    where: { storyId: story.id, status: 'SUCCESS' },
    orderBy: { paidAt: 'desc' },
    select: { id: true, msisdn: true, amount: true, paidAt: true },
  });
  res.json({
    success: true,
    buyers: buyers.map((b) => ({ id: b.id, phone: maskMsisdn(b.msisdn), amount: b.amount, paidAt: b.paidAt })),
  });
}));

// ---------- admin ----------

// GET /api/stories/admin â€” all stories + sales stats
router.get('/admin', authenticateToken, requireAdmin, h(async (req, res) => {
  const stories = await prisma.d2fStory.findMany({
    orderBy: { createdAt: 'desc' },
    include: {
      _count: { select: { episodes: true } },
      purchases: { where: { status: 'SUCCESS' }, select: { amount: true } },
    },
  });
  res.json({
    success: true,
    stories: stories.map((s) => ({
      ...storyView(s),
      unlocks: s.purchases.length,
      gross: s.purchases.reduce((t, p) => t + p.amount, 0),
      purchases: undefined,
    })),
  });
}));

// POST /api/stories/admin â€” create a story
router.post('/admin', authenticateToken, requireAdmin, h(async (req, res) => {
  const title = str(req.body?.title, 200);
  if (!title) throw new HttpError(400, 'Title is required');
  const priceRwf = parseInt(req.body?.priceRwf, 10) || 0;
  if (priceRwf && (priceRwf < MIN_PRICE_RWF || priceRwf > MAX_PRICE_RWF)) {
    throw new HttpError(400, `Price must be between ${MIN_PRICE_RWF} and ${MAX_PRICE_RWF} RWF (or 0 for free)`);
  }
  const story = await prisma.d2fStory.create({
    data: {
      slug: await uniqueSlug(title),
      title,
      writer: str(req.body?.writer, 120),
      place: str(req.body?.place, 120),
      description: str(req.body?.description, 5000),
      coverImage: str(req.body?.coverImage, 500),
      priceRwf,
      category: cleanCategory(req.body?.category),
      published: !!req.body?.published,
      ...(req.body?.ownerEmail ? { userId: (await prisma.user.findUnique({ where: { email: str(req.body.ownerEmail, 200).toLowerCase() }, select: { id: true } }))?.id } : {}),
    },
    include: { _count: { select: { episodes: true } } },
  });
  res.json({ success: true, story: storyView(story) });
}));

// PUT /api/stories/admin/:id â€” update story fields / publish state
router.put('/admin/:id', authenticateToken, requireAdmin, h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({ where: { id: String(req.params.id) } });
  if (!story) throw new HttpError(404, 'Story not found');
  const data = {};
  if (req.body?.title !== undefined) data.title = str(req.body.title, 200) || story.title;
  if (req.body?.writer !== undefined) data.writer = str(req.body.writer, 120);
  if (req.body?.place !== undefined) data.place = str(req.body.place, 120);
  if (req.body?.description !== undefined) data.description = str(req.body.description, 5000);
  if (req.body?.coverImage !== undefined) data.coverImage = str(req.body.coverImage, 500);
  if (req.body?.priceRwf !== undefined) {
    const priceRwf = parseInt(req.body.priceRwf, 10) || 0;
    if (priceRwf && (priceRwf < MIN_PRICE_RWF || priceRwf > MAX_PRICE_RWF)) {
      throw new HttpError(400, `Price must be between ${MIN_PRICE_RWF} and ${MAX_PRICE_RWF} RWF (or 0 for free)`);
    }
    data.priceRwf = priceRwf;
  }
  if (req.body?.category !== undefined) data.category = cleanCategory(req.body.category);
  if (req.body?.published !== undefined) data.published = !!req.body.published;
  const updated = await prisma.d2fStory.update({
    where: { id: story.id },
    data,
    include: { _count: { select: { episodes: true } } },
  });
  res.json({ success: true, story: storyView(updated) });
}));

// DELETE /api/stories/admin/:id â€” delete a story and its episodes/purchases
router.delete('/admin/:id', authenticateToken, requireAdmin, h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
  if (!story) throw new HttpError(404, 'Story not found');
  await prisma.d2fStory.delete({ where: { id: story.id } });
  res.json({ success: true });
}));

// GET /api/stories/admin/:id/episodes â€” full episode list with bodies (editor)
router.get('/admin/:id/episodes', authenticateToken, requireAdmin, h(async (req, res) => {
  const episodes = await prisma.d2fStoryEpisode.findMany({
    where: { storyId: String(req.params.id) },
    orderBy: { position: 'asc' },
  });
  res.json({ success: true, episodes });
}));

// POST /api/stories/admin/:id/episodes â€” append an episode
router.post('/admin/:id/episodes', authenticateToken, requireAdmin, h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
  if (!story) throw new HttpError(404, 'Story not found');
  const count = await prisma.d2fStoryEpisode.count({ where: { storyId: story.id } });
  if (count >= MAX_EPISODES) throw new HttpError(400, `A story can have at most ${MAX_EPISODES} episodes`);
  const ep = await prisma.d2fStoryEpisode.create({
    data: {
      storyId: story.id,
      position: count + 1,
      title: str(req.body?.title, 200),
      body: String(req.body?.body || '').slice(0, 200000),
      isFree: req.body?.isFree !== undefined ? !!req.body.isFree : count === 0,
    },
  });
  res.json({ success: true, episode: ep });
}));

// PUT /api/stories/admin/episodes/:id â€” edit an episode
router.put('/admin/episodes/:id', authenticateToken, requireAdmin, h(async (req, res) => {
  const ep = await prisma.d2fStoryEpisode.findUnique({ where: { id: String(req.params.id) } });
  if (!ep) throw new HttpError(404, 'Episode not found');
  const data = {};
  if (req.body?.title !== undefined) data.title = str(req.body.title, 200);
  if (req.body?.body !== undefined) data.body = String(req.body.body).slice(0, 200000);
  if (req.body?.isFree !== undefined) data.isFree = !!req.body.isFree;
  if (req.body?.position !== undefined) {
    const position = parseInt(req.body.position, 10);
    if (Number.isInteger(position) && position >= 1 && position <= MAX_EPISODES) data.position = position;
  }
  const updated = await prisma.d2fStoryEpisode.update({ where: { id: ep.id }, data }).catch((e) => {
    if (e.code === 'P2002') throw new HttpError(409, 'Another episode already has that position');
    throw e;
  });
  res.json({ success: true, episode: updated });
}));

// DELETE /api/stories/admin/episodes/:id â€” remove an episode
router.delete('/admin/episodes/:id', authenticateToken, requireAdmin, h(async (req, res) => {
  const ep = await prisma.d2fStoryEpisode.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
  if (!ep) throw new HttpError(404, 'Episode not found');
  await prisma.d2fStoryEpisode.delete({ where: { id: ep.id } });
  res.json({ success: true });
}));


// ---- Public story comments (name + phone, no account) ----
const COMMENT_PHONE_RE = /^\+?[0-9]{8,15}$/;

router.get('/public/story/:slug/comments', h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({
    where: { slug: String(req.params.slug) },
    select: { id: true },
  });
  if (!story) throw new HttpError(404, 'Story not found.', 'NOT_FOUND');

  const where = { storyId: story.id };
  if (req.query.episode) where.episodeId = String(req.query.episode);

  const all = await prisma.d2fStoryComment.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    select: { id: true, episodeId: true, parentId: true, name: true, content: true, likes: true, createdAt: true },
  });

  const byParent = new Map();
  for (const c of all) {
    const key = c.parentId || '';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(c);
  }
  const comments = (byParent.get('') || [])
    .slice()
    .reverse()
    .map((c) => ({ ...c, replies: byParent.get(c.id) || [] }));
  res.json({ comments });
}));

router.post('/public/story/:slug/comments', h(async (req, res) => {
  const story = await prisma.d2fStory.findUnique({
    where: { slug: String(req.params.slug) },
    select: { id: true },
  });
  if (!story) throw new HttpError(404, 'Story not found.', 'NOT_FOUND');

  const name = String(req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim().replace(/[\s-]/g, '');
  const content = String(req.body?.content || '').trim();
  const episodeId = req.body?.episodeId ? String(req.body.episodeId) : null;
  const parentId = req.body?.parentId ? String(req.body.parentId) : null;

  if (name.length < 2 || name.length > 60) {
    throw new HttpError(400, 'Please enter your name.', 'BAD_NAME');
  }
  if (!COMMENT_PHONE_RE.test(phone)) {
    throw new HttpError(400, 'Please enter a valid phone number.', 'BAD_PHONE');
  }
  if (content.length < 2 || content.length > 2000) {
    throw new HttpError(400, 'Comment must be between 2 and 2000 characters.', 'BAD_CONTENT');
  }
  if (episodeId) {
    const ep = await prisma.d2fStoryEpisode.findFirst({
      where: { id: episodeId, storyId: story.id },
      select: { id: true },
    });
    if (!ep) throw new HttpError(400, 'Episode not found.', 'BAD_EPISODE');
  }
  if (parentId) {
    const parent = await prisma.d2fStoryComment.findFirst({
      where: { id: parentId, storyId: story.id },
      select: { id: true },
    });
    if (!parent) throw new HttpError(400, 'Parent comment not found.', 'BAD_PARENT');
  }

  const comment = await prisma.d2fStoryComment.create({
    data: { storyId: story.id, episodeId, parentId, name, phone, content },
    select: { id: true, episodeId: true, parentId: true, name: true, content: true, likes: true, createdAt: true },
  });
  res.status(201).json({ comment });
}));

router.post('/public/comments/:id/like', h(async (req, res) => {
  const c = await prisma.d2fStoryComment
    .update({
      where: { id: String(req.params.id) },
      data: { likes: { increment: 1 } },
      select: { id: true, likes: true },
    })
    .catch(() => null);
  if (!c) throw new HttpError(404, 'Comment not found.', 'NOT_FOUND');
  res.json({ likes: c.likes });
}));

module.exports = { router };

