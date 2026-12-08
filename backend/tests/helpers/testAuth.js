import crypto from "node:crypto";
import assert from "node:assert/strict";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/config/db.js";

/**
 * Registers an isolated test user via /api/auth/register and returns
 * { userId, email, accessToken }.
 */
export async function registerTestUser(label = "test") {
  const suffix = crypto.randomUUID().slice(0, 8);
  const email = `${label}-${suffix}@smartspend-test.local`;
  const res = await request(app).post("/api/auth/register").send({
    name: `SmartSpend ${label} ${suffix}`,
    email,
    password: `StrongPass!${suffix}99`,
  });
  assert.equal(
    res.status,
    201,
    `Failed to register test user '${email}': ${JSON.stringify(res.body)}`
  );

  return {
    userId: res.body.data.user.id,
    email,
    accessToken: res.body.data.accessToken,
  };
}

/**
 * Wraps supertest(appInstance) so .get/.post/.patch/.put/.delete automatically
 * attach `Authorization: Bearer <token>` from getToken().
 */
export function createLazyAuthClient(appInstance, getToken) {
  const client = {};
  for (const method of ["get", "post", "patch", "put", "delete"]) {
    client[method] = (url) => {
      const token = getToken();
      if (!token) {
        throw new Error("Test auth client called before suiteAuth was initialized.");
      }
      return request(appInstance)[method](url).set("Authorization", `Bearer ${token}`);
    };
  }
  return client;
}

/**
 * Removes all records owned by the given test user cleanly in dependency order.
 */
export async function cleanupTestUser(userId) {
  if (!userId) return;
  await prisma.transactionEditAuditLog.deleteMany({ where: { userId } });
  await prisma.reconciliationAuditLog.deleteMany({ where: { userId } });
  await prisma.categorizationAuditLog.deleteMany({ where: { userId } });
  await prisma.reconciliationMatch.deleteMany({ where: { userId } });
  await prisma.transaction.deleteMany({ where: { userId } });
  await prisma.importBatch.deleteMany({ where: { userId } });
  await prisma.account.deleteMany({ where: { userId } });
  await prisma.categorizationRule.deleteMany({ where: { userId } });
  await prisma.category.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
}
