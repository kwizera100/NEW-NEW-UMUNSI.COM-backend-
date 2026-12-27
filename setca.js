const jwt = require("jsonwebtoken");
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
(async () => {
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" } });
  const token = jwt.sign({ userId: admin.id, role: admin.role, canPublish: true }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const post = await prisma.post.findFirst({ where: { status: "PUBLISHED" }, orderBy: { createdAt: "desc" } });
  const res = await fetch("http://localhost:3000/api/posts/" + post.id, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ coAuthors: ["Michou", "Kwizera"] }),
  });
  console.log("PUT:", res.status, "| slug:", post.slug);
  await prisma.$disconnect();
})();

