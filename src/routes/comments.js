const express = require('express');
const { body, validationResult } = require('express-validator');
const { PrismaClient } = require('@prisma/client');
const https = require('https');

const prisma = new PrismaClient();
const router = express.Router();

const getMailtrapApiHost = () => process.env.MAILTRAP_API_HOST || 'send.api.mailtrap.io';

const sendViaMailtrapApi = async ({ token, from, to, subject, text, html, category = 'Comment Confirmation' }) => {
  const payload = JSON.stringify({ from, to: to.map((email) => ({ email })), subject, text, html, category });
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: getMailtrapApiHost(),
        path: '/api/send',
        method: 'POST',
        timeout: 15000,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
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

const sendConfirmationEmail = async (comment, postTitle) => {
  const token = process.env.MAILTRAP_API_TOKEN;
  const senderEmail = process.env.MAILTRAP_SENDER_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER;
  const senderName = process.env.MAILTRAP_SENDER_NAME || 'Umunsi.com';
  if (!token || !senderEmail) return false;

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
      <div style="text-align: center; margin-bottom: 30px;">
        <img src="https://www.umunsi.com/images/umunsi-logo.jpg" alt="Umunsi.com" style="height: 50px;" />
      </div>
      <h2 style="color: #e5b60d;">Igitekerezo cyawe cyakiriwe neza cyane!</h2>
      <p>Yewe <strong>${comment.name}</strong>,</p>
      <p>Itsinda rya Umunsi.com rirakirekura kibonewe n'abandi hano mu gihe gito (Ugaruke) urebe ibyo bagusubije. Komeza ube uwa mbere mu batanga ibitekerezo hano ku nkuru zacu.</p>
      <div style="background: #f9f9f9; border-left: 4px solid #e5b60d; padding: 15px; margin: 20px 0; border-radius: 4px;">
        <p style="margin: 0; color: #555;"><strong>Igitekerezo cyawe:</strong></p>
        <p style="margin: 10px 0 0 0; color: #333; font-style: italic;">"${comment.content}"</p>
      </div>
      <p>Komeza usure <a href="https://www.umunsi.com" style="color: #e5b60d;">Umunsi.com</a> — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.</p>
      <p style="font-size: 13px; color: #666;">REBA IZINDI mbuga zacu:</p>
      <p>
        <a href="https://student.umunsi.com" style="color: #e5b60d;">student.umunsi.com</a> |
        <a href="https://writer.umunsi.com" style="color: #e5b60d;">writer.umunsi.com</a>
      </p>
      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
      <p style="font-size: 12px; color: #999; text-align: center;">
        Umunsi.com — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.
      </p>
    </div>
  `;
  const text = `Igitekerezo cyawe cyakiriwe neza cyane!\n\nYewe ${comment.name},\n\nItsinda rya Umunsi.com rirakirekura kibonewe n'abandi hano mu gihe gito (Ugaruke) urebe ibyo bagusubije. Komeza ube uwa mbere mu batanga ibitekerezo hano ku nkuru zacu.\n\nIgitekerezo cyawe: "${comment.content}"\n\nKomeza usure https://www.umunsi.com — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.\n\nREBA IZINDI mbuga zacu:\nhttps://student.umunsi.com | https://writer.umunsi.com`;

  try {
    await sendViaMailtrapApi({
      token,
      from: { email: senderEmail, name: senderName },
      to: [comment.email],
      subject: 'Igitekerezo cyawe cyakiriwe neza | Umunsi.com',
      text,
      html,
    });
    return true;
  } catch (err) {
    console.error('Failed to send comment confirmation email:', err.message);
    return false;
  }
};

const sendReplyEmail = async (comment, replyText, postTitle) => {
  const token = process.env.MAILTRAP_API_TOKEN;
  const senderEmail = process.env.MAILTRAP_SENDER_EMAIL || process.env.SMTP_FROM || process.env.SMTP_USER;
  const senderName = process.env.MAILTRAP_SENDER_NAME || 'Umunsi.com';
  if (!token || !senderEmail) return false;

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
      <div style="text-align: center; margin-bottom: 30px;">
        <img src="https://www.umunsi.com/images/umunsi-logo.jpg" alt="Umunsi.com" style="height: 50px;" />
      </div>
      <h2 style="color: #e5b60d;">Igisubizo cy'itsinda rya Umunsi.com</h2>
      <p>Yewe <strong>${comment.name}</strong>,</p>
      <p>Itsinda rya Umunsi.com rikusubije ku gitekerezo cyawe kuri inkuru "<strong>${postTitle}</strong>".</p>
      <div style="background: #f9f9f9; border-left: 4px solid #e5b60d; padding: 15px; margin: 20px 0; border-radius: 4px;">
        <p style="margin: 0; color: #555;"><strong>Igitekerezo cyawe:</strong></p>
        <p style="margin: 10px 0 10px 0; color: #333; font-style: italic;">"${comment.content}"</p>
        <p style="margin: 15px 0 0 0; color: #555;"><strong>Igisubizo cyacu:</strong></p>
        <p style="margin: 10px 0 0 0; color: #333;">${replyText}</p>
      </div>
      <p>Komeza usure <a href="https://www.umunsi.com" style="color: #e5b60d;">Umunsi.com</a> — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.</p>
      <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
      <p style="font-size: 12px; color: #999; text-align: center;">
        Umunsi.com — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.
      </p>
    </div>
  `;
  const text = `Igisubizo cy'itsinda rya Umunsi.com\n\nYewe ${comment.name},\n\nItsinda rya Umunsi.com rikusubije ku gitekerezo cyawe kuri inkuru "${postTitle}".\n\nIgitekerezo cyawe: "${comment.content}"\n\nIgisubizo cyacu: ${replyText}\n\nKomeza usure https://www.umunsi.com — Komeza usure Ikinyamakuru cyacu UMUNSI.COM ubone amakuru yose wifuza ku gihe. Turagukunda.`;

  try {
    await sendViaMailtrapApi({
      token,
      from: { email: senderEmail, name: senderName },
      to: [comment.email],
      subject: 'Igisubizo cy\'itsinda rya Umunsi.com',
      text,
      html,
    });
    return true;
  } catch (err) {
    console.error('Failed to send reply email:', err.message);
    return false;
  }
};

const isLikelySpam = (content, name, email) => {
  const text = `${name} ${email} ${content}`.toLowerCase();
  const spamPatterns = [
    /\b(viagra|cialis|casino|lottery|winner|prize|claim|free money|crypto|bitcoin|investment opportunity)\b/i,
    /\b(buy now|click here|visit my|check out my|follow me)\b/i,
    /(https?:\/\/[^\s]+){3,}/gi,
    /(.)\1{10,}/,
    /\b(sex|porn|xxx|adult|escort)\b/i,
  ];
  for (const pattern of spamPatterns) {
    if (pattern.test(text)) return true;
  }
  if (content.trim().length < 3) return true;
  if (content === content.toUpperCase() && content.length > 20) return true;
  return false;
};

const commentRateLimit = new Map();
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX = 3;

const checkRateLimit = (ip) => {
  const now = Date.now();
  const entries = commentRateLimit.get(ip) || [];
  const recent = entries.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) return false;
  recent.push(now);
  commentRateLimit.set(ip, recent);
  return true;
};

const checkHoneypot = (body) => {
  return Boolean(body.website && body.website.trim().length > 0);
};

// Validation — phone is now REQUIRED
const validateComment = [
  body('name').trim().isLength({ min: 2, max: 100 }).withMessage("Amazina agomba kuba hagati ya 2 na 100 by'ibiharuro"),
  body('email').isEmail().normalizeEmail().withMessage('Email yemewe ntabwo ari yo'),
  body('phone').trim().isLength({ min: 5, max: 20 }).withMessage("Telefoni yemewe ntabwo ari yo"),
  body('content').trim().isLength({ min: 3, max: 2000 }).withMessage("Igitekerezo kigomba kuba hagati ya 3 na 2000 by'ibiharuro"),
  body('postId').trim().isLength({ min: 1 }).withMessage('Inkuru ntabwo yabonetse'),
];

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validation Error',
      details: errors.array().map((err) => ({ field: err.path, message: err.msg })),
    });
  }
  next();
};

// POST /api/comments - Submit a new comment
router.post('/', validateComment, handleValidationErrors, async (req, res) => {
  try {
    const { name, email, phone, content, postId, newsId, website } = req.body;

    if (checkHoneypot(req.body)) {
      return res.status(201).json({ success: true, message: 'Igitekerezo cyawe cyakiriwe neza' });
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    if (!checkRateLimit(ip)) {
      return res.status(429).json({ error: "Wanditse byinshi cyane. Gerageza nyuma y'iminota 5." });
    }

    const spam = isLikelySpam(content, name, email);

    let post = null;
    let postTitle = '';
    if (newsId) {
      post = await prisma.news.findUnique({ where: { id: newsId } });
      postTitle = post?.title || '';
    } else {
      post = await prisma.post.findUnique({ where: { id: postId } });
      postTitle = post?.title || '';
    }
    if (!post) {
      return res.status(404).json({ error: 'Inkuru ntabwo yabonetse' });
    }

    if (post.allowComments === false) {
      return res.status(403).json({ error: 'Kwandika ibitekerezo kuri iyi nkuru ntibyemewe' });
    }

    const comment = await prisma.comment.create({
      data: {
        postId,
        newsId: newsId || null,
        name,
        email,
        phone,
        content,
        isSpam: spam,
        isApproved: false,
        ipAddress: ip,
        userAgent: req.headers['user-agent']?.substring(0, 500) || null,
      },
    });

    // Send confirmation email immediately
    sendConfirmationEmail(comment, postTitle).catch((err) => {
      console.error('Email send error:', err.message);
    });

    res.status(201).json({
      success: true,
      message: "Igitekerezo cyawe cyakiriwe neza cyane! Itsinda rya Umunsi.com rirakirekura kibonewe n'abandi hano mu gihe gito (Ugaruke) urebe ibyo bagusubije. Komeza ube uwa mbere mu batanga ibitekerezo hano ku nkuru zacu.",
    });
  } catch (error) {
    console.error('Error creating comment:', error);
    res.status(500).json({ error: 'Habayemo ikibazo. Gerageza nyuma.' });
  }
});

// GET /api/comments/:postId - Get approved comments for a post
router.get('/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    const comments = await prisma.comment.findMany({
      where: { postId, isApproved: true, isSpam: false },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, content: true, createdAt: true },
    });
    res.json({ success: true, comments, count: comments.length });
  } catch (error) {
    console.error('Error fetching comments:', error);
    res.status(500).json({ error: 'Habayemo ikibazo. Gerageza nyuma.' });
  }
});

// GET /api/comments/admin/all - Get all comments (admin only)
router.get('/admin/all', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Nta bureme buriho' });
    }
    const comments = await prisma.comment.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        postId: true,
        newsId: true,
        name: true,
        email: true,
        phone: true,
        content: true,
        isApproved: true,
        isSpam: true,
        createdAt: true,
        post: { select: { id: true, title: true, slug: true } },
        news: { select: { id: true, title: true, slug: true } },
      },
    });
    res.json({ success: true, comments, count: comments.length });
  } catch (error) {
    console.error('Error fetching admin comments:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});

// PATCH /api/comments/:id/approve - Approve a comment (admin only)
router.patch('/:id/approve', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Nta bureme buriho' });
    }
    const { id } = req.params;
    await prisma.comment.update({
      where: { id },
      data: { isApproved: true, isSpam: false },
    });
    res.json({ success: true, message: 'Igitekerezo cyemejwe' });
  } catch (error) {
    console.error('Error approving comment:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});

// POST /api/comments/:id/reply - Admin replies to a comment (sends email to user immediately)
router.post('/:id/reply', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Nta bureme buriho' });
    }
    const { id } = req.params;
    const { reply } = req.body;
    if (!reply || reply.trim().length < 1) {
      return res.status(400).json({ error: 'Andika igisubizo' });
    }

    const comment = await prisma.comment.findUnique({ where: { id } });
    if (!comment) {
      return res.status(404).json({ error: 'Igitekerezo nticyabonetse' });
    }

    let postTitle = '';
    if (comment.newsId) {
      const news = await prisma.news.findUnique({ where: { id: comment.newsId } });
      postTitle = news?.title || '';
    } else {
      const post = await prisma.post.findUnique({ where: { id: comment.postId } });
      postTitle = post?.title || '';
    }

    // Auto-approve the comment when admin replies
    await prisma.comment.update({
      where: { id },
      data: { isApproved: true, isSpam: false },
    });

    // Send reply email to user immediately
    const sent = await sendReplyEmail(comment, reply.trim(), postTitle);

    res.json({ success: true, message: sent ? 'Igisubizo cyoherejwe kuri email ya user' : 'Igisubizo cyabitswe nyamara email ntiyoherejwe' });
  } catch (error) {
    console.error('Error replying to comment:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});

// DELETE /api/comments/:id - Delete a comment (admin only)
router.delete('/:id', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({ error: 'Nta bureme buriho' });
    }
    const { id } = req.params;
    await prisma.comment.delete({ where: { id } });
    res.json({ success: true, message: 'Igitekerezo cyasibwe' });
  } catch (error) {
    console.error('Error deleting comment:', error);
    res.status(500).json({ error: 'Habayemo ikibazo' });
  }
});

module.exports = router;
