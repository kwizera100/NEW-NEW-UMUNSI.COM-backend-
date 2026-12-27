const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
console.log('d2fStoryComment:', typeof p.d2fStoryComment);
p.d2fStoryComment.count().then(n => { console.log('count:', n); process.exit(0); }).catch(e => { console.log('ERR:', e.message); process.exit(1); });
