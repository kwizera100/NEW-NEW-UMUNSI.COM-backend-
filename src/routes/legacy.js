const express = require('express');
const router = express.Router();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const SITE_URL = process.env.PUBLIC_SITE_URL || 'https://www.umunsi.com';

// Simple bounded cache — crawlers replay thousands of legacy URLs.
const resolveCache = new Map();
const CACHE_MAX = 2000;
const cacheGet = (k) => resolveCache.get(k);
const cacheSet = (k, v) => {
  if (resolveCache.size >= CACHE_MAX) resolveCache.clear();
  resolveCache.set(k, v);
};

// GET /api/legacy/resolve?slug=... — resolves old WordPress permalinks
// (/YYYY/MM/DD/slug) to the migrated article URL. Exact slug match first,
// then a token-overlap fallback for slugs that changed during migration.
// Always answers with a 301 so SEO juice transfers to the new location.
router.get('/resolve', async (req, res) => {
  try {
    const raw = String(req.query.slug || '')
      .replace(/\.(html?|php|aspx?|feed|amp)$/i, '')
      .replace(/\/+$/, '');
    const slug = raw.split('/').filter(Boolean).pop() || '';
    if (!slug) return res.redirect(301, `${SITE_URL}/`);

    const cached = cacheGet(slug);
    if (cached) return res.redirect(301, cached);

    const exact = await prisma.post.findFirst({
      where: { slug, status: 'PUBLISHED' },
      select: { slug: true },
    });
    if (exact) {
      const dest = `${SITE_URL}/article/${exact.slug}`;
      cacheSet(slug, dest);
      return res.redirect(301, dest);
    }

    // Fuzzy match: score published posts by share of slug tokens they contain
    const tokens = slug.split('-').filter((t) => t.length > 2);
    if (tokens.length) {
      const scoreExpr = tokens
        .map((_, i) => `(slug ILIKE '%' || $${i + 1} || '%')::int`)
        .join(' + ');
      const rows = await prisma.$queryRawUnsafe(
        `SELECT slug, (${scoreExpr})::float / ${tokens.length} AS score
         FROM posts
         WHERE status = 'PUBLISHED' AND (${scoreExpr}) > 0
         ORDER BY score DESC, "publishedAt" DESC
         LIMIT 1`,
        ...tokens
      );
      const best = rows && rows[0];
      if (best && Number(best.score) >= 0.6) {
        const dest = `${SITE_URL}/article/${best.slug}`;
        cacheSet(slug, dest);
        return res.redirect(301, dest);
      }
    }

    const dest = `${SITE_URL}/`;
    cacheSet(slug, dest);
    return res.redirect(301, dest);
  } catch (e) {
    console.error('legacy resolve error:', e?.message || e);
    return res.redirect(301, `${SITE_URL}/`);
  }
});

module.exports = router;
