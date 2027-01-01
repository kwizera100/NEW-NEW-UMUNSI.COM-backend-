const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
(async () => {
  const tables = await p.$queryRawUnsafe("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name");
  console.log('TABLES:', tables.map(t => t.table_name).join(', '));
  const hit = await p.$queryRawUnsafe("SELECT COUNT(*)::int c FROM posts WHERE title ILIKE '%Ubwongereza%' OR title ILIKE '%KUNG FU%' OR title ILIKE '%Zuchu%'");
  console.log('admin-titled rows in posts:', hit[0].c);
  for (const t of tables.map(x => x.table_name)) {
    if (['posts','_prisma_migrations'].includes(t)) continue;
    try {
      const c = await p.$queryRawUnsafe(`SELECT COUNT(*)::int c FROM "${t}" WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='${t}' AND column_name='title') AND title ILIKE '%Ubwongereza%'`);
      if (c[0].c > 0) console.log('FOUND admin articles in table:', t);
    } catch (e) {}
  }
  await p.$disconnect();
})();
