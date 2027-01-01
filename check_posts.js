const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const t = await p.post.count();
  const z = await p.post.count({ where: { viewCount: 0 } });
  console.log('total:', t, '| zero-views:', z);
  const recent = await p.post.findMany({ orderBy: { publishedAt: 'desc' }, take: 8, select: { viewCount: true, publishedAt: true, createdAt: true, slug: true } });
  recent.forEach(r => console.log(' views:', r.viewCount, '| pub:', (r.publishedAt||r.createdAt).toISOString().slice(0,16), '| created:', r.createdAt.toISOString().slice(0,16), '|', r.slug.slice(0,55)));
  const v = await p.$queryRawUnsafe('SELECT SUM("viewCount") tv, MAX("viewCount") mv, COUNT(*) FILTER (WHERE "viewCount" = 0) zc FROM posts');
  console.log('total views:', String(v[0].tv), '| max:', v[0].mv, '| zero rows:', String(v[0].zc));
  const upd = await p.$queryRawUnsafe('SELECT MAX("updatedAt") mu FROM posts');
  console.log('latest update:', upd[0].mu);
  await p.$disconnect();
})();
