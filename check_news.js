const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const t = await p.$queryRawUnsafe('SELECT COUNT(*)::int c FROM news');
  const z = await p.$queryRawUnsafe('SELECT COUNT(*)::int c FROM news WHERE "viewCount" = 0');
  console.log('news total:', t[0].c, '| zero-views:', z[0].c);
  const recent = await p.$queryRawUnsafe('SELECT "viewCount", "createdAt", "publishedAt", slug FROM news ORDER BY "createdAt" DESC LIMIT 10');
  recent.forEach(r => console.log(' v:', r.viewCount, '| c:', new Date(r.createdAt).toISOString().slice(0,16), '| p:', r.publishedAt ? new Date(r.publishedAt).toISOString().slice(0,16) : '-', '|', (r.slug||'').slice(0,55)));
  const v = await p.$queryRawUnsafe('SELECT SUM("viewCount")::bigint tv, MAX("viewCount")::int mv FROM news');
  console.log('total views:', String(v[0].tv), '| max:', v[0].mv);
  await p.$disconnect();
})();
