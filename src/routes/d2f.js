// Direct-to-Fan (D2F) music pre-sales.
//
// Artists (or an admin on their behalf) upload a full audio/video track, set a
// price and a pre-sale end date. Fans pay with MTN MoMo and get a stream-only
// player. The artist earns ARTIST_PERCENT of every sale; the platform keeps the
// rest. When the pre-sale ends the media file is deleted from disk and the page
// stays up with the cover art and an external link.
//
// Media files live in a private directory that is NOT served statically; the
// only way to read them is GET /api/d2f/stream/:id with a short-lived token
// issued to a verified payment.
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const sharp = require('sharp');
const slugify = require('slugify');
const { PrismaClient } = require('@prisma/client');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const momoService = require('../services/momoService');

const prisma = new PrismaClient();
const router = express.Router();

// ---------- configuration ----------
const ARTIST_PERCENT = 70;
const MIN_PRICE_RWF = 100;
const MAX_PRICE_RWF = 500000;
const MIN_WITHDRAW_RWF = 700;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_AUDIO_BYTES = 300 * 1024 * 1024;
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MIN_FREE_DISK_BYTES = 3 * 1024 * 1024 * 1024;
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MS = 30 * 60 * 1000;
const STREAM_TOKEN_SECONDS = 3 * 60 * 60;

const PUBLIC_BASE = (process.env.D2F_PUBLIC_BASE || 'https://api.umunsi.com').replace(/\/+$/, '');
const uploadsRoot = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads'));
const PUBLIC_IMG_DIR = path.join(uploadsRoot, 'd2f');
const MEDIA_DIR = path.resolve(process.env.D2F_MEDIA_DIR || path.join(__dirname, '../../private/d2f-media'));
const TMP_DIR = path.join(MEDIA_DIR, 'tmp');

// Separate signing key so a fan access token can never be used as a login token.
const SECRET = process.env.JWT_SECRET
  ? crypto.createHmac('sha256', process.env.JWT_SECRET).update('umunsi-d2f-v1').digest('hex')
  : null;

const IMAGE_URL_PREFIX = `${PUBLIC_BASE}/uploads/d2f/`;
const isOwnImageUrl = (url) =>
  typeof url === 'string' && url.startsWith(IMAGE_URL_PREFIX) && /^[a-f0-9]{32}\.jpg$/.test(url.slice(IMAGE_URL_PREFIX.length));
const UPLOAD_ID_RE = /^[a-f0-9]{32}$/;
const MEDIA_FILE_RE = /^[a-f0-9]{32}\.(mp3|wav|m4a|mp4)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MTN_RE = /^2507[89]\d{7}$/;
const AIRTEL_RE = /^2507[23]\d{7}$/;

// ---------- small helpers ----------
class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const h = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({ success: false, error: error.message, code: error.code });
    }
    console.error('D2F error:', req.method, req.path, error);
    if (!res.headersSent) res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
  }
};

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

const normalizeMsisdn = (raw) => {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('250')) return digits;
  if (digits.startsWith('0')) return `250${digits.slice(1)}`;
  if (digits.length === 9) return `250${digits}`;
  return digits;
};

const maskMsisdn = (m) => (m && m.length >= 8 ? `${m.slice(0, 5)}*****${m.slice(-2)}` : '*****');

const makeSlug = (value) => slugify(String(value || ''), { lower: true, strict: true }).slice(0, 80) || 'untitled';

// In-memory attempt limiter. Good enough for one fork-mode process.
const buckets = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= max;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of buckets) if (entry.resetAt <= now) buckets.delete(key);
}, 10 * 60 * 1000).unref();

async function ensureDirs() {
  await fsp.mkdir(PUBLIC_IMG_DIR, { recursive: true });
  await fsp.mkdir(TMP_DIR, { recursive: true, mode: 0o700 });
}

function mediaPath(file) {
  if (!file || !MEDIA_FILE_RE.test(file)) return null;
  const full = path.join(MEDIA_DIR, file);
  return full.startsWith(MEDIA_DIR + path.sep) ? full : null;
}

const receiptCode = (purchaseId) =>
  crypto.createHmac('sha256', SECRET).update(`receipt:${purchaseId}`).digest('hex').slice(0, 8).toUpperCase();

const trackCountOf = (release) =>
  release.trackCount ?? release._count?.tracks ?? (release.tracks ? release.tracks.length : 0);

const isAvailable = (release) =>
  release.status === 'LIVE' &&
  !release.mediaDeletedAt &&
  (Boolean(release.mediaFile) || trackCountOf(release) > 0) &&
  new Date(release.presaleEndsAt).getTime() > Date.now();

const publicRelease = (r) => ({
  id: r.id,
  title: r.title,
  slug: r.slug,
  description: r.description || '',
  mediaType: r.mediaType,
  releaseKind: r.releaseKind || 'SINGLE',
  trackCount: trackCountOf(r),
  tracks: (r.tracks || []).map((t) => ({ id: t.id, title: t.title, position: t.position })),
  coverUrl: r.coverUrl,
  priceRwf: r.priceRwf,
  presaleEndsAt: r.presaleEndsAt,
  externalUrl: r.externalUrl || '',
  available: isAvailable(r),
});

const safeArtist = (a) => ({
  id: a.id,
  userId: a.userId,
  stageName: a.stageName,
  slug: a.slug,
  bio: a.bio || '',
  photoUrl: a.photoUrl || '',
  status: a.status,
  hasPin: Boolean(a.pinHash),
  createdAt: a.createdAt,
});

router.use((req, res, next) => {
  if (!SECRET) return res.status(503).json({ success: false, error: 'D2F is not configured' });
  next();
});

// ---------- validation ----------
function validateProfile(body) {
  const stageName = str(body.stageName, 60);
  if (stageName.length < 2) throw new HttpError(400, 'Stage name must be at least 2 characters');
  const bio = str(body.bio, 600);
  const photoUrl = str(body.photoUrl, 300);
  if (photoUrl && !isOwnImageUrl(photoUrl)) throw new HttpError(400, 'Upload the profile photo again');
  return { stageName, bio: bio || null, photoUrl: photoUrl || null };
}

function validateExternalUrl(value) {
  const url = str(value, 500);
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, 'The external link is not a valid URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new HttpError(400, 'The external link must start with https://');
  return parsed.toString();
}

async function uniqueArtistSlug(stageName) {
  const base = makeSlug(stageName);
  for (let i = 0; i < 200; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`;
    const taken = await prisma.d2fArtist.findUnique({ where: { slug: candidate }, select: { id: true } });
    if (!taken) return candidate;
  }
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

async function uniqueReleaseSlug(artistId, title) {
  const base = makeSlug(title);
  for (let i = 0; i < 200; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`;
    const taken = await prisma.d2fRelease.findUnique({
      where: { artistId_slug: { artistId, slug: candidate } },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}

// ---------- approval welcome email ----------
const getMailTransport = () => {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASSWORD || process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  return nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } });
};

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const D2F_BRANDS = [
  { name: 'Umunsi.com', url: 'https://www.umunsi.com', desc: 'News, entertainment and your music pages' },
  { name: 'UCLASS', url: 'https://student.umunsi.com', desc: 'student.umunsi.com' },
  { name: 'UMUNSI MEDIA', url: 'https://writer.umunsi.com', desc: 'writer.umunsi.com' },
];

// Sent once when an artist's profile is approved. Failure is logged only -
// it must never block the admin action.
async function sendArtistApprovalEmail(artist) {
  try {
    const transport = getMailTransport();
    if (!transport || !artist.userId) return;
    const user = await prisma.user.findUnique({ where: { id: artist.userId }, select: { email: true, firstName: true } });
    if (!user || !user.email) return;

    const cards = D2F_BRANDS.map((b) => `
      <td style="padding:6px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">
          <tr><td style="padding:16px 14px;text-align:center">
            <p style="margin:0 0 6px;font-size:15px;font-weight:800;color:#0f172a">${esc(b.name)}</p>
            <p style="margin:0 0 10px;font-size:12px;color:#64748b">${esc(b.desc)}</p>
            <a href="${b.url}" style="font-size:12px;font-weight:700;color:#2563eb;text-decoration:none">${b.url.replace('https://', '')}</a>
          </td></tr>
        </table>
      </td>`).join('');

    await transport.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: user.email,
      subject: 'Welcome to Umunsi for Artists - your profile is approved',
      html: `<!doctype html><html><body style="margin:0;padding:0;background:#0b0718;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0718;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%">
  <tr><td style="background:linear-gradient(135deg,#1e1b4b,#312e81);border-radius:16px 16px 0 0;padding:28px 28px 24px;text-align:center">
    <p style="margin:0 0 4px;font-size:11px;letter-spacing:3px;color:#fbbf24;font-weight:800">UMUNSI FOR ARTISTS</p>
    <p style="margin:0;font-size:26px;font-weight:900;color:#ffffff">You are approved, ${esc(artist.stageName)}!</p>
    <p style="margin:10px 0 0;font-size:13px;color:#c7d2fe">Welcome aboard. You can now upload a song or video, set your price and sell it directly to your fans - you keep 70% of every sale.</p>
    <p style="margin:18px 0 0"><a href="https://www.umunsi.com/artist/dashboard" style="display:inline-block;background:#2563eb;color:#ffffff;font-size:14px;font-weight:800;padding:12px 28px;border-radius:10px;text-decoration:none">Open your artist dashboard</a></p>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:20px 20px 10px;border-radius:0 0 16px 16px">
    <p style="margin:0 0 10px;font-size:12px;font-weight:800;color:#64748b;text-align:center;letter-spacing:2px">OUR BRANDS</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${cards}</tr></table>
    <p style="margin:16px 0 8px;font-size:11px;color:#94a3b8;text-align:center">The Umunsi team - umunsi.com</p>
  </td></tr>
</table>
</td></tr></table>
</body></html>`,
      text: `Welcome to Umunsi for Artists, ${artist.stageName}! Your artist profile was approved. Open https://www.umunsi.com/artist/dashboard to upload music and earn 70% of every sale. Our brands: Umunsi.com, UCLASS (student.umunsi.com), UMUNSI MEDIA (writer.umunsi.com).`,
    });
    console.log(`D2F: approval email sent to ${user.email} for artist ${artist.stageName}`);
  } catch (error) {
    console.error('D2F: approval email failed:', error.message);
  }
}

// ---------- chunked uploads ----------
// Files are sent in small chunks so large videos pass through Cloudflare and
// nginx body limits. Each upload session belongs to the user who started it.
const busyUploads = new Set();
const metaFile = (id) => path.join(TMP_DIR, `${id}.json`);
const partFile = (id) => path.join(TMP_DIR, `${id}.part`);

async function readMeta(id, userId) {
  if (!UPLOAD_ID_RE.test(String(id))) throw new HttpError(400, 'Invalid upload');
  let meta;
  try {
    meta = JSON.parse(await fsp.readFile(metaFile(id), 'utf8'));
  } catch {
    throw new HttpError(404, 'Upload not found. Please start the upload again.');
  }
  if (meta.userId !== userId) throw new HttpError(403, 'This upload belongs to another account');
  return meta;
}

const writeMeta = (meta) => fsp.writeFile(metaFile(meta.id), JSON.stringify(meta), { mode: 0o600 });

async function discardUpload(id) {
  await fsp.unlink(partFile(id)).catch(() => null);
  await fsp.unlink(metaFile(id)).catch(() => null);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'Upload chunk is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sniffMedia(head, kind) {
  const ascii = (start, end) => head.slice(start, end).toString('latin1');
  if (ascii(4, 8) === 'ftyp') {
    return kind === 'video' ? { ext: 'mp4', mime: 'video/mp4' } : { ext: 'm4a', mime: 'audio/mp4' };
  }
  if (kind === 'audio') {
    if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return { ext: 'mp3', mime: 'audio/mpeg' };
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return { ext: 'wav', mime: 'audio/wav' };
  }
  return null;
}

async function canUploadMedia(user) {
  if (user.role === 'ADMIN') return true;
  const artist = await prisma.d2fArtist.findUnique({ where: { userId: user.id }, select: { status: true } });
  return Boolean(artist && artist.status === 'APPROVED');
}

// POST /api/d2f/uploads — start an upload session
router.post('/uploads', authenticateToken, h(async (req, res) => {
  const kind = String(req.body?.kind || '');
  const size = Number(req.body?.size);
  if (!['image', 'audio', 'video'].includes(kind)) throw new HttpError(400, 'Invalid upload type');
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'Invalid file size');

  const limit = kind === 'image' ? MAX_IMAGE_BYTES : kind === 'audio' ? MAX_AUDIO_BYTES : MAX_VIDEO_BYTES;
  if (size > limit) throw new HttpError(413, `File is too large. Maximum is ${Math.round(limit / (1024 * 1024))} MB.`);

  if (kind !== 'image' && !(await canUploadMedia(req.user))) {
    throw new HttpError(403, 'Your artist account must be approved before you can upload music');
  }
  const perDay = kind === 'image' ? 40 : 15;
  if (!allow(`upload:${kind}:${req.user.id}`, perDay, 24 * 60 * 60 * 1000)) {
    throw new HttpError(429, 'Too many uploads today. Please try again tomorrow.');
  }

  await ensureDirs();
  const disk = await fsp.statfs(MEDIA_DIR);
  if (disk.bavail * disk.bsize < size + MIN_FREE_DISK_BYTES) {
    throw new HttpError(507, 'Storage is full. Please contact Umunsi support.');
  }

  const meta = {
    id: crypto.randomBytes(16).toString('hex'),
    userId: req.user.id,
    kind,
    size,
    received: 0,
    nextIndex: 0,
    done: false,
    createdAt: Date.now(),
  };
  await writeMeta(meta);
  await fsp.writeFile(partFile(meta.id), '', { mode: 0o600 });
  res.json({ success: true, uploadId: meta.id, chunkSize: 4 * 1024 * 1024 });
}));

// PUT /api/d2f/uploads/:id/chunk?index=N — raw bytes (application/octet-stream)
router.put('/uploads/:id/chunk', authenticateToken, h(async (req, res) => {
  const meta = await readMeta(req.params.id, req.user.id);
  if (meta.done) throw new HttpError(409, 'Upload already finished');
  if (busyUploads.has(meta.id)) throw new HttpError(409, 'Upload chunk already in progress');
  busyUploads.add(meta.id);
  try {
    const index = Number(req.query.index);
    if (!Number.isInteger(index) || index !== meta.nextIndex) {
      throw new HttpError(409, 'Upload out of order. Please start the upload again.', 'OUT_OF_ORDER');
    }
    const chunk = await readBody(req, MAX_CHUNK_BYTES);
    if (!chunk.length) throw new HttpError(400, 'Empty upload chunk');
    if (meta.received + chunk.length > meta.size) throw new HttpError(400, 'Upload is larger than declared');
    await fsp.appendFile(partFile(meta.id), chunk);
    meta.received += chunk.length;
    meta.nextIndex += 1;
    await writeMeta(meta);
    res.json({ success: true, received: meta.received });
  } finally {
    busyUploads.delete(meta.id);
  }
}));

// POST /api/d2f/uploads/:id/complete — verify the file; images are published
// immediately (re-encoded to JPEG), media waits to be attached to a release.
router.post('/uploads/:id/complete', authenticateToken, h(async (req, res) => {
  const meta = await readMeta(req.params.id, req.user.id);
  if (meta.done) return res.json({ success: true, uploadId: meta.id });
  if (meta.received !== meta.size) throw new HttpError(400, 'Upload is incomplete. Please try again.');

  if (meta.kind === 'image') {
    const name = `${crypto.randomBytes(16).toString('hex')}.jpg`;
    try {
      await sharp(partFile(meta.id), { limitInputPixels: 60000000 })
        .rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toFile(path.join(PUBLIC_IMG_DIR, name));
    } catch {
      await discardUpload(meta.id);
      throw new HttpError(400, 'That file is not a valid image. Use JPG, PNG or WEBP.');
    }
    await discardUpload(meta.id);
    return res.json({ success: true, url: `${PUBLIC_BASE}/uploads/d2f/${name}` });
  }

  const handle = await fsp.open(partFile(meta.id), 'r');
  const head = Buffer.alloc(16);
  await handle.read(head, 0, 16, 0);
  await handle.close();
  const format = sniffMedia(head, meta.kind);
  if (!format) {
    await discardUpload(meta.id);
    throw new HttpError(400, meta.kind === 'video' ? 'Video must be an MP4 file' : 'Audio must be an MP3, WAV or M4A file');
  }
  meta.done = true;
  meta.ext = format.ext;
  meta.mime = format.mime;
  await writeMeta(meta);
  res.json({ success: true, uploadId: meta.id });
}));

// ---------- releases ----------
async function createRelease(artist, body, actor) {
  const title = str(body.title, 120);
  if (title.length < 2) throw new HttpError(400, 'Song title is required');
  const description = str(body.description, 1000) || null;
  const mediaType = String(body.mediaType || '').toUpperCase();
  if (!['AUDIO', 'VIDEO'].includes(mediaType)) throw new HttpError(400, 'Choose audio or video');
  const releaseKind = String(body.releaseKind || 'SINGLE').toUpperCase();
  if (!['SINGLE', 'EP', 'ALBUM'].includes(releaseKind)) throw new HttpError(400, 'Choose Single, EP or Album');

  const priceRwf = Number(body.priceRwf);
  if (!Number.isInteger(priceRwf) || priceRwf < MIN_PRICE_RWF || priceRwf > MAX_PRICE_RWF) {
    throw new HttpError(400, `Price must be between ${MIN_PRICE_RWF} and ${MAX_PRICE_RWF} RWF`);
  }

  const presaleEndsAt = new Date(body.presaleEndsAt);
  const endsIn = presaleEndsAt.getTime() - Date.now();
  if (Number.isNaN(endsIn) || endsIn < 10 * 60 * 1000) throw new HttpError(400, 'The pre-sale end must be in the future');
  if (endsIn > 366 * 24 * 60 * 60 * 1000) throw new HttpError(400, 'The pre-sale cannot run for more than one year');

  const coverUrl = str(body.coverUrl, 300);
  if (!isOwnImageUrl(coverUrl)) throw new HttpError(400, 'Upload the cover art');
  const externalUrl = validateExternalUrl(body.externalUrl);

  if (releaseKind === 'SINGLE') {
    const meta = await readMeta(body.mediaUploadId, actor.id);
    if (!meta.done || meta.kind !== mediaType.toLowerCase()) {
      throw new HttpError(400, `Upload the full ${mediaType.toLowerCase()} file first`);
    }

    await ensureDirs();
    const mediaFile = `${crypto.randomBytes(16).toString('hex')}.${meta.ext}`;
    await fsp.rename(partFile(meta.id), path.join(MEDIA_DIR, mediaFile));
    await fsp.unlink(metaFile(meta.id)).catch(() => null);

    try {
      const slug = await uniqueReleaseSlug(artist.id, title);
      return await prisma.d2fRelease.create({
        data: {
          artistId: artist.id,
          title,
          slug,
          description,
          mediaType,
          releaseKind,
          coverUrl,
          mediaFile,
          mediaMime: meta.mime,
          mediaSize: meta.size,
          priceRwf,
          presaleEndsAt,
          externalUrl,
          status: 'LIVE',
          createdById: actor.id,
        },
      });
    } catch (error) {
      await fsp.unlink(path.join(MEDIA_DIR, mediaFile)).catch(() => null);
      throw error;
    }
  }

  // EP / Album — one uploaded file per track.
  const trackInputs = Array.isArray(body.tracks) ? body.tracks : [];
  const [minTracks, maxTracks] = releaseKind === 'EP' ? [3, 10] : [4, 40];
  if (trackInputs.length < minTracks || trackInputs.length > maxTracks) {
    throw new HttpError(400, releaseKind === 'EP' ? 'An EP needs 3 to 10 tracks' : 'An album needs 4 to 40 tracks');
  }
  const metas = [];
  for (const [i, input] of trackInputs.entries()) {
    const trackTitle = str(input && input.title, 120);
    if (!trackTitle) throw new HttpError(400, `Track ${i + 1} needs a title`);
    const meta = await readMeta(input && input.uploadId, actor.id);
    if (!meta.done || meta.kind !== mediaType.toLowerCase()) {
      throw new HttpError(400, `Upload the file for track ${i + 1} (${trackTitle}) first`);
    }
    metas.push({ meta, title: trackTitle });
  }

  await ensureDirs();
  const moved = [];
  try {
    const slug = await uniqueReleaseSlug(artist.id, title);
    const release = await prisma.d2fRelease.create({
      data: {
        artistId: artist.id,
        title,
        slug,
        description,
        mediaType,
        releaseKind,
        coverUrl,
        mediaFile: null,
        mediaMime: null,
        mediaSize: 0,
        priceRwf,
        presaleEndsAt,
        externalUrl,
        status: 'LIVE',
        createdById: actor.id,
      },
    });
    for (const [i, { meta, title: trackTitle }] of metas.entries()) {
      const file = `${crypto.randomBytes(16).toString('hex')}.${meta.ext}`;
      await fsp.rename(partFile(meta.id), path.join(MEDIA_DIR, file));
      moved.push(file);
      await fsp.unlink(metaFile(meta.id)).catch(() => null);
      await prisma.d2fTrack.create({
        data: { releaseId: release.id, title: trackTitle, mediaFile: file, mediaMime: meta.mime, mediaSize: meta.size, position: i },
      });
    }
    return release;
  } catch (error) {
    for (const file of moved) await fsp.unlink(path.join(MEDIA_DIR, file)).catch(() => null);
    throw error;
  }
}

async function removeMedia(release) {
  const file = mediaPath(release.mediaFile);
  if (file) await fsp.unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  const tracks = await prisma.d2fTrack.findMany({ where: { releaseId: release.id, mediaFile: { not: '' } } });
  for (const track of tracks) {
    await fsp.unlink(path.join(MEDIA_DIR, track.mediaFile)).catch(() => null);
  }
  if (tracks.length) {
    await prisma.d2fTrack.updateMany({ where: { releaseId: release.id }, data: { mediaFile: '' } });
  }
  return prisma.d2fRelease.update({
    where: { id: release.id },
    data: { mediaFile: null, mediaDeletedAt: new Date() },
  });
}

// ---------- public ----------

// GET /api/d2f/public/releases — catalog of everything currently on sale.
router.get('/public/releases', h(async (req, res) => {
  const releases = await prisma.d2fRelease.findMany({
    where: {
      status: 'LIVE',
      presaleEndsAt: { gt: new Date() },
      artist: { status: 'APPROVED' },
      OR: [{ mediaFile: { not: null } }, { tracks: { some: { mediaFile: { not: '' } } } }],
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: { artist: { select: { stageName: true, slug: true, photoUrl: true } }, _count: { select: { tracks: true } } },
  });
  res.json({
    success: true,
    releases: releases.map((r) => ({
      ...publicRelease(r),
      artistName: r.artist.stageName,
      artistSlug: r.artist.slug,
      artistPhoto: r.artist.photoUrl || '',
      path: `/music/${r.artist.slug}/${r.slug}`,
    })),
  });
}));

// GET /api/d2f/public/page/:artistSlug/:songSlug — page data. Never exposes the media file.
router.get('/public/page/:artistSlug/:songSlug', h(async (req, res) => {
  const artist = await prisma.d2fArtist.findUnique({ where: { slug: String(req.params.artistSlug).toLowerCase() } });
  if (!artist || artist.status !== 'APPROVED') throw new HttpError(404, 'Not found');
  const release = await prisma.d2fRelease.findUnique({
    where: { artistId_slug: { artistId: artist.id, slug: String(req.params.songSlug).toLowerCase() } },
    include: { tracks: { orderBy: { position: 'asc' }, select: { id: true, title: true, position: true } } },
  });
  if (!release || release.status === 'REMOVED') throw new HttpError(404, 'Not found');
  res.json({
    success: true,
    artist: { stageName: artist.stageName, slug: artist.slug, bio: artist.bio || '', photoUrl: artist.photoUrl || '' },
    release: publicRelease(release),
    serverTime: new Date().toISOString(),
  });
}));

async function loadPurchasable(releaseId) {
  const release = await prisma.d2fRelease.findUnique({
    where: { id: String(releaseId) },
    include: { artist: true, tracks: { orderBy: { position: 'asc' }, select: { id: true, title: true, position: true } } },
  });
  if (!release || release.artist.status !== 'APPROVED') throw new HttpError(404, 'Not found');
  if (!isAvailable(release)) throw new HttpError(410, 'This pre-sale has ended', 'ENDED');
  return release;
}

// Asks MTN for the real outcome of a pending payment and records it exactly
// once (the PENDING guard makes a repeated call a no-op). Returns the status.
async function settlePurchase(purchase) {
  if (purchase.status !== 'PENDING') return purchase.status;
  let mtn;
  try {
    mtn = await momoService.checkPaymentStatus(purchase.referenceId);
  } catch (error) {
    console.error('D2F status check failed:', error.message);
    return 'PENDING';
  }
  if (mtn.status === 'SUCCESS') {
    const underpaid = mtn.amount != null && mtn.amount < purchase.amount;
    await prisma.d2fPurchase.updateMany({
      where: { id: purchase.id, status: 'PENDING' },
      data: underpaid
        ? { status: 'FAILED', providerTxId: mtn.financialTransactionId }
        : { status: 'SUCCESS', paidAt: new Date(), providerTxId: mtn.financialTransactionId },
    });
  } else if (mtn.status === 'FAILED') {
    await prisma.d2fPurchase.updateMany({ where: { id: purchase.id, status: 'PENDING' }, data: { status: 'FAILED' } });
  } else {
    return 'PENDING';
  }
  const fresh = await prisma.d2fPurchase.findUnique({ where: { id: purchase.id }, select: { status: true } });
  return fresh.status;
}

function issueAccess(purchase, release) {
  const exp = Math.floor(new Date(release.presaleEndsAt).getTime() / 1000);
  return {
    accessToken: jwt.sign({ typ: 'd2fa', pid: purchase.id, rid: release.id, exp }, SECRET),
    receiptCode: receiptCode(purchase.id),
    expiresAt: release.presaleEndsAt,
  };
}

// POST /api/d2f/public/releases/:id/pay — push a MoMo prompt to the fan's phone
router.post('/public/releases/:id/pay', h(async (req, res) => {
  const msisdn = normalizeMsisdn(req.body?.msisdn);
  if (AIRTEL_RE.test(msisdn)) {
    throw new HttpError(400, 'Airtel Money is not available yet. Please pay with an MTN MoMo number (078 or 079).');
  }
  if (!MTN_RE.test(msisdn)) throw new HttpError(400, 'Enter a valid MTN MoMo number, for example 0788123456');

  const release = await loadPurchasable(req.params.id);

  const paid = await prisma.d2fPurchase.findFirst({
    where: { releaseId: release.id, msisdn, status: 'SUCCESS' },
    select: { id: true },
  });
  if (paid) {
    throw new HttpError(409, 'This number has already paid for this release. Use "I already paid" with your receipt code.', 'ALREADY_PAID');
  }
  if (!allow(`pay:${msisdn}`, 5, 15 * 60 * 1000)) {
    throw new HttpError(429, 'Too many payment attempts. Please wait a few minutes.');
  }

  const artistShare = Math.floor((release.priceRwf * ARTIST_PERCENT) / 100);
  const referenceId = momoService.generateReferenceId();
  const purchase = await prisma.d2fPurchase.create({
    data: {
      releaseId: release.id,
      artistId: release.artistId,
      msisdn,
      amount: release.priceRwf,
      artistShare,
      platformShare: release.priceRwf - artistShare,
      status: 'PENDING',
      referenceId,
    },
  });

  try {
    await momoService.requestToPay({
      referenceId,
      amount: release.priceRwf,
      msisdn,
      externalId: purchase.id,
      payerMessage: `Umunsi music: ${release.title}`,
      payeeNote: 'Umunsi.com D2F pre-sale',
    });
  } catch (error) {
    console.error('D2F requestToPay failed:', error.message);
    await prisma.d2fPurchase.update({ where: { id: purchase.id }, data: { status: 'FAILED' } }).catch(() => null);
    throw new HttpError(502, 'Could not reach MTN MoMo. Please try again.');
  }

  res.json({ success: true, referenceId, status: 'PENDING', amount: release.priceRwf });
}));

// GET /api/d2f/public/payments/:referenceId — poll the payment; returns the access token once paid
router.get('/public/payments/:referenceId', h(async (req, res) => {
  const referenceId = String(req.params.referenceId);
  if (!UUID_RE.test(referenceId)) throw new HttpError(400, 'Invalid payment reference');
  const purchase = await prisma.d2fPurchase.findUnique({ where: { referenceId }, include: { release: true } });
  if (!purchase) throw new HttpError(404, 'Payment not found');

  const status = await settlePurchase(purchase);
  if (status !== 'SUCCESS') return res.json({ success: true, status });
  if (!isAvailable(purchase.release)) return res.json({ success: true, status: 'SUCCESS', ended: true });
  res.json({ success: true, status: 'SUCCESS', ...issueAccess(purchase, purchase.release) });
}));

// POST /api/d2f/public/releases/:id/restore — get access back on another device
router.post('/public/releases/:id/restore', h(async (req, res) => {
  const msisdn = normalizeMsisdn(req.body?.msisdn);
  const code = str(req.body?.receiptCode, 16).toUpperCase();
  if (!MTN_RE.test(msisdn) || !/^[0-9A-F]{8}$/.test(code)) throw new HttpError(400, 'Enter the phone number you paid with and your 8-character receipt code');
  if (!allow(`restore:${msisdn}`, 6, 15 * 60 * 1000)) throw new HttpError(429, 'Too many attempts. Please wait a few minutes.');

  const release = await loadPurchasable(req.params.id);
  const purchases = await prisma.d2fPurchase.findMany({ where: { releaseId: release.id, msisdn, status: 'SUCCESS' } });
  const match = purchases.find((p) => crypto.timingSafeEqual(Buffer.from(receiptCode(p.id)), Buffer.from(code)));
  if (!match) throw new HttpError(403, 'No payment matches that phone number and receipt code');
  res.json({ success: true, ...issueAccess(match, release) });
}));

function verifyToken(token, typ) {
  try {
    const payload = jwt.verify(String(token || ''), SECRET, { algorithms: ['HS256'] });
    return payload.typ === typ ? payload : null;
  } catch {
    return null;
  }
}

// POST /api/d2f/public/releases/:id/stream-token — exchange the access token for a short-lived stream URL
router.post('/public/releases/:id/stream-token', h(async (req, res) => {
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const access = verifyToken(bearer, 'd2fa');
  if (!access || access.rid !== req.params.id) throw new HttpError(401, 'Payment required', 'PAYMENT_REQUIRED');

  const release = await loadPurchasable(req.params.id);
  const purchase = await prisma.d2fPurchase.findUnique({ where: { id: access.pid }, select: { status: true, releaseId: true } });
  if (!purchase || purchase.status !== 'SUCCESS' || purchase.releaseId !== release.id) {
    throw new HttpError(401, 'Payment required', 'PAYMENT_REQUIRED');
  }

  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(now + STREAM_TOKEN_SECONDS, Math.floor(new Date(release.presaleEndsAt).getTime() / 1000));
  const streamToken = jwt.sign({ typ: 'd2fs', pid: access.pid, rid: release.id, exp }, SECRET);
  res.json({
    success: true,
    url: `${PUBLIC_BASE}/api/d2f/stream/${release.id}?st=${streamToken}`,
    mediaType: release.mediaType,
    mime: release.mediaMime,
    tracks: (release.tracks || []).map((t) => ({
      id: t.id,
      title: t.title,
      position: t.position,
      url: `${PUBLIC_BASE}/api/d2f/track/${t.id}/stream?st=${streamToken}`,
    })),
  });
}));

// Streams a file with HTTP range support; dl=1 forces a device download.
async function serveMedia(req, res, { file, mime, downloadName }) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    throw new HttpError(404, 'Not found');
  }

  let start = 0;
  let end = stat.size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (req.headers.range) {
    if (!range || (range[1] === '' && range[2] === '')) {
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      return res.status(416).end();
    }
    if (range[1] === '') {
      start = Math.max(0, stat.size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2] !== '') end = Math.min(Number(range[2]), stat.size - 1);
    }
    if (start > end || start >= stat.size) {
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      return res.status(416).end();
    }
    res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  }

  res.setHeader('Content-Type', mime || 'application/octet-stream');
  res.setHeader('Content-Length', end - start + 1);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Disposition', req.query.dl === '1' ? `attachment; filename="${downloadName}"` : 'inline');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex');

  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const cleanName = (s) => String(s || '').replace(/[^\w.\- ]+/g, '_').trim() || 'umunsi-d2f';

// GET /api/d2f/stream/:id?st=... — single-file release playback
router.get('/stream/:id', h(async (req, res) => {
  const token = verifyToken(req.query.st, 'd2fs');
  if (!token || token.rid !== req.params.id) throw new HttpError(401, 'Payment required');

  const release = await prisma.d2fRelease.findUnique({
    where: { id: token.rid },
    include: { artist: { select: { status: true, stageName: true } }, _count: { select: { tracks: true } } },
  });
  if (!release || release.artist.status !== 'APPROVED' || !isAvailable(release)) throw new HttpError(410, 'This pre-sale has ended');
  const file = mediaPath(release.mediaFile);
  if (!file) throw new HttpError(404, 'Not found');

  const ext = (release.mediaFile || '').split('.').pop() || (release.mediaType === 'VIDEO' ? 'mp4' : 'mp3');
  return serveMedia(req, res, { file, mime: release.mediaMime, downloadName: `${cleanName(`${release.artist.stageName} - ${release.title}`)}.${ext}` });
}));

// GET /api/d2f/track/:trackId/stream?st=... — one track of an EP/Album
router.get('/track/:trackId/stream', h(async (req, res) => {
  const token = verifyToken(req.query.st, 'd2fs');
  if (!token) throw new HttpError(401, 'Payment required');

  const track = await prisma.d2fTrack.findUnique({
    where: { id: String(req.params.trackId) },
    include: { release: { include: { artist: { select: { status: true, stageName: true } } } } },
  });
  if (!track || !track.mediaFile || track.releaseId !== token.rid) throw new HttpError(401, 'Payment required');
  const release = track.release;
  if (!release || release.artist.status !== 'APPROVED' || !isAvailable({ ...release, tracks: [track] })) {
    throw new HttpError(410, 'This pre-sale has ended');
  }
  const file = mediaPath(track.mediaFile);
  if (!file) throw new HttpError(404, 'Not found');

  const ext = track.mediaFile.split('.').pop() || 'mp3';
  return serveMedia(req, res, { file, mime: track.mediaMime, downloadName: `${cleanName(`${release.artist.stageName} - ${track.title}`)}.${ext}` });
}));

// ---------- artist ----------
const loadArtist = (mustBeApproved) => async (req, res, next) => {
  try {
    const artist = await prisma.d2fArtist.findUnique({ where: { userId: req.user.id } });
    if (!artist) return res.status(404).json({ success: false, error: 'Create your artist profile first', code: 'NO_PROFILE' });
    if (mustBeApproved && artist.status !== 'APPROVED') {
      const message = artist.status === 'SUSPENDED'
        ? 'Your artist account is suspended. Contact Umunsi support.'
        : 'Your artist account is waiting for approval.';
      return res.status(403).json({ success: false, error: message, code: artist.status });
    }
    req.artist = artist;
    next();
  } catch (error) {
    console.error('D2F loadArtist error:', error);
    res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
  }
};

async function artistBalance(db, artistId) {
  const [sales, held] = await Promise.all([
    db.d2fPurchase.aggregate({
      where: { artistId, status: 'SUCCESS' },
      _sum: { amount: true, artistShare: true, platformShare: true },
      _count: true,
    }),
    db.d2fWithdrawal.groupBy({ by: ['status'], where: { artistId, status: { in: ['PENDING', 'PAID'] } }, _sum: { amount: true } }),
  ]);
  const sumOf = (status) => held.find((row) => row.status === status)?._sum.amount || 0;
  const net = sales._sum.artistShare || 0;
  return {
    unlocks: sales._count,
    gross: sales._sum.amount || 0,
    commission: sales._sum.platformShare || 0,
    net,
    pendingWithdrawals: sumOf('PENDING'),
    paidOut: sumOf('PAID'),
    available: Math.max(0, net - sumOf('PENDING') - sumOf('PAID')),
  };
}

async function releasesWithStats(where) {
  const releases = await prisma.d2fRelease.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 500,
    include: { artist: { select: { stageName: true, slug: true } }, _count: { select: { tracks: true } } },
  });
  const stats = releases.length
    ? await prisma.d2fPurchase.groupBy({
        by: ['releaseId'],
        where: { status: 'SUCCESS', releaseId: { in: releases.map((r) => r.id) } },
        _sum: { amount: true },
        _count: true,
      })
    : [];
  return releases.map((r) => {
    const row = stats.find((s) => s.releaseId === r.id);
    return {
      ...publicRelease(r),
      status: r.status,
      artistId: r.artistId,
      artistName: r.artist.stageName,
      path: `/music/${r.artist.slug}/${r.slug}`,
      mediaDeletedAt: r.mediaDeletedAt,
      createdAt: r.createdAt,
      unlocks: row?._count || 0,
      gross: row?._sum.amount || 0,
    };
  });
}

// GET /api/d2f/me — everything the artist dashboard needs
router.get('/me', authenticateToken, h(async (req, res) => {
  const artist = await prisma.d2fArtist.findUnique({ where: { userId: req.user.id } });
  if (!artist) return res.json({ success: true, artist: null });

  const [balance, releases, sales, withdrawals] = await Promise.all([
    artistBalance(prisma, artist.id),
    releasesWithStats({ artistId: artist.id, status: { not: 'REMOVED' } }),
    prisma.d2fPurchase.findMany({
      where: { artistId: artist.id, status: 'SUCCESS' },
      orderBy: { paidAt: 'desc' },
      take: 300,
      include: { release: { select: { title: true } } },
    }),
    prisma.d2fWithdrawal.findMany({ where: { artistId: artist.id }, orderBy: { requestedAt: 'desc' }, take: 100 }),
  ]);

  res.json({
    success: true,
    artist: safeArtist(artist),
    artistPercent: ARTIST_PERCENT,
    minWithdraw: MIN_WITHDRAW_RWF,
    balance,
    releases,
    sales: sales.map((s) => ({
      id: s.id,
      title: s.release.title,
      phone: maskMsisdn(s.msisdn),
      amount: s.amount,
      artistShare: s.artistShare,
      paidAt: s.paidAt,
    })),
    withdrawals: withdrawals.map((w) => ({
      id: w.id,
      phone: maskMsisdn(w.msisdn),
      accountName: w.accountName,
      amount: w.amount,
      status: w.status,
      note: w.note || '',
      requestedAt: w.requestedAt,
      resolvedAt: w.resolvedAt,
    })),
  });
}));

// POST /api/d2f/me/profile — create (pending approval) or update the artist profile
router.post('/me/profile', authenticateToken, h(async (req, res) => {
  const data = validateProfile(req.body || {});
  const existing = await prisma.d2fArtist.findUnique({ where: { userId: req.user.id } });
  if (existing) {
    if (existing.status === 'SUSPENDED') throw new HttpError(403, 'Your artist account is suspended');
    const updated = await prisma.d2fArtist.update({ where: { id: existing.id }, data });
    return res.json({ success: true, artist: safeArtist(updated) });
  }
  const created = await prisma.d2fArtist.create({
    data: { ...data, userId: req.user.id, slug: await uniqueArtistSlug(data.stageName), status: 'PENDING' },
  });
  res.status(201).json({ success: true, artist: safeArtist(created) });
}));

// POST /api/d2f/me/releases — upload a new pre-sale release
router.post('/me/releases', authenticateToken, loadArtist(true), h(async (req, res) => {
  const release = await createRelease(req.artist, req.body || {}, req.user);
  res.status(201).json({ success: true, release: publicRelease(release), path: `/music/${req.artist.slug}/${release.slug}` });
}));

// PUT /api/d2f/me/releases/:id — edit the description and the after-sale link
router.put('/me/releases/:id', authenticateToken, loadArtist(true), h(async (req, res) => {
  const release = await prisma.d2fRelease.findFirst({ where: { id: req.params.id, artistId: req.artist.id, status: { not: 'REMOVED' } } });
  if (!release) throw new HttpError(404, 'Release not found');
  const updated = await prisma.d2fRelease.update({
    where: { id: release.id },
    data: {
      externalUrl: validateExternalUrl(req.body?.externalUrl),
      ...(req.body?.description !== undefined ? { description: str(req.body.description, 1000) || null } : {}),
    },
  });
  res.json({ success: true, release: publicRelease(updated) });
}));

// POST /api/d2f/me/pin — first-time setup of the 4-digit withdrawal PIN
router.post('/me/pin', authenticateToken, loadArtist(true), h(async (req, res) => {
  const pin = String(req.body?.pin || '');
  if (!/^\d{4}$/.test(pin)) throw new HttpError(400, 'The PIN must be exactly 4 digits');
  if (pin !== String(req.body?.confirmPin || '')) throw new HttpError(400, 'The two PINs do not match');
  if (req.artist.pinHash) throw new HttpError(409, 'A PIN is already set. Ask Umunsi support to reset it.');
  await prisma.d2fArtist.update({
    where: { id: req.artist.id },
    data: { pinHash: await bcrypt.hash(pin, 12), pinFailedAttempts: 0, pinLockedUntil: null },
  });
  res.json({ success: true });
}));

// POST /api/d2f/me/withdraw — request a MoMo payout (needs the PIN)
router.post('/me/withdraw', authenticateToken, loadArtist(true), h(async (req, res) => {
  const artist = req.artist;
  if (!artist.pinHash) throw new HttpError(400, 'Create your Security PIN first', 'NO_PIN');
  if (artist.pinLockedUntil && new Date(artist.pinLockedUntil).getTime() > Date.now()) {
    throw new HttpError(423, 'Too many wrong PINs. Withdrawals are locked for 30 minutes.', 'PIN_LOCKED');
  }

  const msisdn = normalizeMsisdn(req.body?.msisdn);
  const accountName = str(req.body?.accountName, 80);
  const amount = Number(req.body?.amount);
  if (!MTN_RE.test(msisdn) && !AIRTEL_RE.test(msisdn)) throw new HttpError(400, 'Enter a valid mobile money number');
  if (accountName.length < 3) throw new HttpError(400, 'Enter the name registered on the mobile money account');
  if (!Number.isInteger(amount) || amount < MIN_WITHDRAW_RWF) throw new HttpError(400, `The minimum withdrawal is ${MIN_WITHDRAW_RWF} RWF`);

  const pinOk = await bcrypt.compare(String(req.body?.pin || ''), artist.pinHash);
  if (!pinOk) {
    const attempts = artist.pinFailedAttempts + 1;
    const locked = attempts >= PIN_MAX_ATTEMPTS;
    await prisma.d2fArtist.update({
      where: { id: artist.id },
      data: { pinFailedAttempts: locked ? 0 : attempts, pinLockedUntil: locked ? new Date(Date.now() + PIN_LOCK_MS) : null },
    });
    throw new HttpError(403, locked ? 'Too many wrong PINs. Withdrawals are locked for 30 minutes.' : 'Wrong Security PIN', 'WRONG_PIN');
  }

  const withdrawal = await prisma.$transaction(async (tx) => {
    // Lock the artist row so two requests cannot both spend the same balance.
    await tx.$queryRaw`SELECT id FROM d2f_artists WHERE id = ${artist.id} FOR UPDATE`;
    const balance = await artistBalance(tx, artist.id);
    if (amount > balance.available) throw new HttpError(400, `You can withdraw up to ${balance.available} RWF`);
    await tx.d2fArtist.update({ where: { id: artist.id }, data: { pinFailedAttempts: 0, pinLockedUntil: null } });
    return tx.d2fWithdrawal.create({ data: { artistId: artist.id, msisdn, accountName, amount, status: 'PENDING' } });
  });

  // Pay it out right away through MTN Disbursement. Airtel numbers and any
  // failure fall back to the admin payout queue instead of blocking the artist.
  let payout = { status: 'QUEUED', message: 'Payout request received.' };
  if (MTN_RE.test(msisdn)) {
    try {
      payout = await disburseWithdrawal(withdrawal.id);
    } catch (error) {
      console.error('D2F auto payout failed:', error.message);
      await prisma.d2fWithdrawal.update({
        where: { id: withdrawal.id },
        data: { note: `Auto payout error - needs manual pay: ${String(error.message).slice(0, 200)}` },
      });
      payout = { status: 'QUEUED', message: 'Payout queued - it will be processed shortly.' };
    }
  }

  res.status(201).json({ success: true, withdrawalId: withdrawal.id, payout: payout.status, message: payout.message });
}));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Sends a withdrawal to MTN MoMo and waits a few seconds for the final answer.
// In-flight transfers are settled later by the scheduler.
async function disburseWithdrawal(withdrawalId) {
  const withdrawal = await prisma.d2fWithdrawal.findUnique({ where: { id: withdrawalId } });
  if (!withdrawal || withdrawal.status !== 'PENDING') return { status: 'QUEUED' };

  const referenceId = momoService.generateReferenceId();
  await momoService.disburse({
    referenceId,
    amount: withdrawal.amount,
    msisdn: withdrawal.msisdn,
    externalId: withdrawal.id,
    payerMessage: 'Umunsi for Artists - artist payout',
    payeeNote: 'Umunsi.com D2F earnings',
  });
  await prisma.d2fWithdrawal.update({ where: { id: withdrawal.id }, data: { providerRef: referenceId } });

  for (let i = 0; i < 4; i += 1) {
    await sleep(4000);
    const st = await momoService.checkTransferStatus(referenceId);
    if (st.status === 'SUCCESS') {
      await prisma.d2fWithdrawal.update({
        where: { id: withdrawal.id },
        data: { status: 'PAID', resolvedAt: new Date(), note: 'Paid automatically via MTN MoMo' },
      });
      return { status: 'PAID', message: `Paid! ${withdrawal.amount} RWF was sent to ${withdrawal.msisdn}` };
    }
    if (st.status === 'FAILED') {
      const reason = st.reason ? JSON.stringify(st.reason).slice(0, 200) : 'rejected by MTN';
      await prisma.d2fWithdrawal.update({
        where: { id: withdrawal.id },
        data: { status: 'REJECTED', resolvedAt: new Date(), note: `MoMo payout failed: ${reason}` },
      });
      return { status: 'FAILED', message: 'The payout was rejected by MTN. Check the MoMo number and name, then try again.' };
    }
  }
  return { status: 'PENDING', message: 'Payout is being processed by MTN - check your phone shortly.' };
}

// ---------- admin ----------
const admin = [authenticateToken, requireAdmin];

// GET /api/d2f/admin/overview
router.get('/admin/overview', ...admin, h(async (req, res) => {
  const [artists, releases, withdrawals, sales, totals, perArtist, heldByStatus] = await Promise.all([
    prisma.d2fArtist.findMany({ orderBy: { createdAt: 'desc' }, take: 1000 }),
    releasesWithStats({}),
    prisma.d2fWithdrawal.findMany({ orderBy: { requestedAt: 'desc' }, take: 500, include: { artist: { select: { stageName: true } } } }),
    prisma.d2fPurchase.findMany({
      where: { status: 'SUCCESS' },
      orderBy: { paidAt: 'desc' },
      take: 500,
      include: { release: { select: { title: true } }, artist: { select: { stageName: true } } },
    }),
    prisma.d2fPurchase.aggregate({ where: { status: 'SUCCESS' }, _sum: { amount: true, artistShare: true, platformShare: true }, _count: true }),
    prisma.d2fPurchase.groupBy({ by: ['artistId'], where: { status: 'SUCCESS' }, _sum: { amount: true, artistShare: true }, _count: true }),
    prisma.d2fWithdrawal.groupBy({ by: ['status'], _sum: { amount: true } }),
  ]);

  const userIds = artists.map((a) => a.userId).filter(Boolean);
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true } })
    : [];
  const held = (status) => heldByStatus.find((row) => row.status === status)?._sum.amount || 0;

  res.json({
    success: true,
    artistPercent: ARTIST_PERCENT,
    totals: {
      unlocks: totals._count,
      gross: totals._sum.amount || 0,
      platform: totals._sum.platformShare || 0,
      artists: totals._sum.artistShare || 0,
      pendingWithdrawals: held('PENDING'),
      paidOut: held('PAID'),
    },
    artists: artists.map((a) => {
      const row = perArtist.find((p) => p.artistId === a.id);
      return {
        ...safeArtist(a),
        email: users.find((u) => u.id === a.userId)?.email || '',
        unlocks: row?._count || 0,
        gross: row?._sum.amount || 0,
        net: row?._sum.artistShare || 0,
      };
    }),
    releases,
    sales: sales.map((s) => ({
      id: s.id,
      title: s.release.title,
      artistName: s.artist.stageName,
      phone: s.msisdn,
      amount: s.amount,
      artistShare: s.artistShare,
      platformShare: s.platformShare,
      paidAt: s.paidAt,
    })),
    withdrawals: withdrawals.map((w) => ({
      id: w.id,
      artistName: w.artist.stageName,
      phone: w.msisdn,
      accountName: w.accountName,
      amount: w.amount,
      status: w.status,
      note: w.note || '',
      requestedAt: w.requestedAt,
      resolvedAt: w.resolvedAt,
    })),
  });
}));

async function resolveLinkedUser(email, exceptArtistId) {
  const value = str(email, 200).toLowerCase();
  if (!value) return undefined;
  const user = await prisma.user.findUnique({ where: { email: value }, select: { id: true } });
  if (!user) throw new HttpError(404, 'No account uses that email. The artist must register first.');
  const taken = await prisma.d2fArtist.findUnique({ where: { userId: user.id }, select: { id: true } });
  if (taken && taken.id !== exceptArtistId) throw new HttpError(409, 'That account already has an artist profile');
  return user.id;
}

// POST /api/d2f/admin/artists — create an artist profile on the artist's behalf
router.post('/admin/artists', ...admin, h(async (req, res) => {
  const data = validateProfile(req.body || {});
  const userId = await resolveLinkedUser(req.body?.email);
  const artist = await prisma.d2fArtist.create({
    data: { ...data, userId: userId || null, slug: await uniqueArtistSlug(data.stageName), status: 'APPROVED', createdById: req.user.id },
  });
  sendArtistApprovalEmail(artist);
  res.status(201).json({ success: true, artist: safeArtist(artist) });
}));

// PUT /api/d2f/admin/artists/:id — approve / suspend, edit, link an account, reset the PIN
router.put('/admin/artists/:id', ...admin, h(async (req, res) => {
  const artist = await prisma.d2fArtist.findUnique({ where: { id: req.params.id } });
  if (!artist) throw new HttpError(404, 'Artist not found');
  const body = req.body || {};
  const data = {};
  if (body.status !== undefined) {
    if (!['APPROVED', 'SUSPENDED', 'PENDING'].includes(String(body.status))) throw new HttpError(400, 'Invalid status');
    data.status = String(body.status);
  }
  if (body.stageName !== undefined) {
    Object.assign(data, validateProfile({ stageName: body.stageName, bio: body.bio ?? artist.bio, photoUrl: body.photoUrl ?? artist.photoUrl }));
  }
  if (body.email) data.userId = await resolveLinkedUser(body.email, artist.id);
  if (body.resetPin === true) Object.assign(data, { pinHash: null, pinFailedAttempts: 0, pinLockedUntil: null });
  const updated = await prisma.d2fArtist.update({ where: { id: artist.id }, data });
  if (updated.status === 'APPROVED' && artist.status !== 'APPROVED') sendArtistApprovalEmail(updated);
  res.json({ success: true, artist: safeArtist(updated) });
}));

// POST /api/d2f/admin/artists/:id/releases — upload on behalf of an artist
router.post('/admin/artists/:id/releases', ...admin, h(async (req, res) => {
  const artist = await prisma.d2fArtist.findUnique({ where: { id: req.params.id } });
  if (!artist) throw new HttpError(404, 'Artist not found');
  const release = await createRelease(artist, req.body || {}, req.user);
  res.status(201).json({ success: true, release: publicRelease(release), path: `/music/${artist.slug}/${release.slug}` });
}));

// PUT /api/d2f/admin/releases/:id — take a release down (deletes its media) or edit its link
router.put('/admin/releases/:id', ...admin, h(async (req, res) => {
  const release = await prisma.d2fRelease.findUnique({ where: { id: req.params.id } });
  if (!release) throw new HttpError(404, 'Release not found');
  const body = req.body || {};
  if (body.externalUrl !== undefined) {
    await prisma.d2fRelease.update({ where: { id: release.id }, data: { externalUrl: validateExternalUrl(body.externalUrl) } });
  }
  if (body.status === 'REMOVED' && release.status !== 'REMOVED') {
    await removeMedia(release);
    await prisma.d2fRelease.update({ where: { id: release.id }, data: { status: 'REMOVED' } });
  }
  res.json({ success: true });
}));

// PUT /api/d2f/admin/withdrawals/:id — mark a payout as paid, or reject it
router.put('/admin/withdrawals/:id', ...admin, h(async (req, res) => {
  const status = String(req.body?.status || '');
  if (!['PAID', 'REJECTED'].includes(status)) throw new HttpError(400, 'status must be PAID or REJECTED');
  const result = await prisma.d2fWithdrawal.updateMany({
    where: { id: req.params.id, status: 'PENDING' },
    data: { status, note: str(req.body?.note, 300) || null, resolvedAt: new Date(), resolvedById: req.user.id },
  });
  if (!result.count) throw new HttpError(409, 'This withdrawal was already handled');
  res.json({ success: true });
}));

// PUT /api/d2f/admin/withdrawals/:id/pay — push a queued payout through MTN
// Disbursement now (for Airtel it errors so admin knows to pay manually).
router.put('/admin/withdrawals/:id/pay', ...admin, h(async (req, res) => {
  const withdrawal = await prisma.d2fWithdrawal.findUnique({ where: { id: req.params.id } });
  if (!withdrawal) throw new HttpError(404, 'Withdrawal not found');
  if (withdrawal.status !== 'PENDING') throw new HttpError(409, 'This withdrawal was already handled');
  if (!MTN_RE.test(withdrawal.msisdn)) throw new HttpError(400, 'This is an Airtel number - pay it from the Airtel merchant line, then use "Mark as Paid"');
  const payout = await disburseWithdrawal(withdrawal.id);
  res.json({ success: true, payout: payout.status, message: payout.message || payout.status });
}));

// ---------- background job ----------
// Runs every 10 minutes. Deletes the full media file of every release whose
// pre-sale has ended, settles payments left pending, and clears abandoned
// upload sessions. The release row, cover art and artist bio are kept.
async function runExpiryJob() {
  const expired = await prisma.d2fRelease.findMany({
    where: {
      presaleEndsAt: { lte: new Date() },
      mediaDeletedAt: null,
      OR: [{ mediaFile: { not: null } }, { tracks: { some: { mediaFile: { not: '' } } } }],
    },
    take: 200,
  });
  for (const release of expired) {
    try {
      await removeMedia(release);
      if (release.status === 'LIVE') await prisma.d2fRelease.update({ where: { id: release.id }, data: { status: 'EXPIRED' } });
      console.log(`D2F: pre-sale ended, media deleted for release ${release.id}`);
    } catch (error) {
      console.error(`D2F: failed to delete media for release ${release.id}:`, error.message);
    }
  }

  // A fan can approve the MoMo prompt and close the page before it finishes
  // polling. Settle those payments here so the sale is still recorded, and
  // give up on prompts nobody answered within a day.
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const pending = await prisma.d2fPurchase.findMany({
    where: { status: 'PENDING', createdAt: { lte: new Date(Date.now() - 2 * 60 * 1000) } },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  for (const purchase of pending) {
    const status = await settlePurchase(purchase);
    if (status === 'PENDING' && new Date(purchase.createdAt).getTime() < cutoff) {
      await prisma.d2fPurchase.updateMany({ where: { id: purchase.id, status: 'PENDING' }, data: { status: 'FAILED' } });
    }
  }

  // Settle auto payouts that were still in flight with MTN.
  const inFlight = await prisma.d2fWithdrawal.findMany({
    where: { status: 'PENDING', providerRef: { not: null } },
    take: 50,
  });
  for (const w of inFlight) {
    try {
      const st = await momoService.checkTransferStatus(w.providerRef);
      if (st.status === 'SUCCESS') {
        await prisma.d2fWithdrawal.update({ where: { id: w.id }, data: { status: 'PAID', resolvedAt: new Date(), note: 'Paid automatically via MTN MoMo' } });
      } else if (st.status === 'FAILED') {
        const reason = st.reason ? JSON.stringify(st.reason).slice(0, 200) : 'rejected by MTN';
        await prisma.d2fWithdrawal.update({ where: { id: w.id }, data: { status: 'REJECTED', resolvedAt: new Date(), note: `MoMo payout failed: ${reason}` } });
      }
    } catch (error) {
      console.error(`D2F: withdrawal settle failed for ${w.id}:`, error.message);
    }
  }

  const entries = await fsp.readdir(TMP_DIR).catch(() => []);
  for (const name of entries) {
    if (!/^[a-f0-9]{32}\.(json|part)$/.test(name)) continue;
    const full = path.join(TMP_DIR, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fsp.unlink(full).catch(() => null);
  }
  return expired.length;
}

let schedulerStarted = false;
function startD2fScheduler() {
  if (schedulerStarted || !SECRET) return;
  schedulerStarted = true;
  const tick = () => runExpiryJob().catch((error) => console.error('D2F expiry job failed:', error.message));
  ensureDirs().catch((error) => console.error('D2F storage setup failed:', error.message));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, 10 * 60 * 1000).unref();
}

module.exports = { router, startD2fScheduler, runExpiryJob };
