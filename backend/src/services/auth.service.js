import crypto from "node:crypto";
import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import {
  generateOpaqueToken,
  hashPassword,
  normalizeEmail,
  sha256Hex,
  signAccessToken,
  validatePasswordStrength,
  verifyPassword,
} from "../utils/authCrypto.js";
import {
  isEmailInfrastructureConfigured,
  sendEmailVerificationEmail,
  sendPasswordResetEmail,
} from "./email.service.js";

const RESET_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function formatSafeUser(user, providers = []) {
  return {
    id: user.id,
    email: user.email,
    name: user.name || null,
    avatarUrl: user.avatarUrl || null,
    defaultCurrency: user.defaultCurrency,
    emailVerified: Boolean(user.emailVerifiedAt),
    emailVerifiedAt: user.emailVerifiedAt || null,
    hasPassword: Boolean(user.passwordHash),
    providers,
    lastLoginAt: user.lastLoginAt || null,
    createdAt: user.createdAt,
  };
}

function getRefreshExpiryDate(rememberMe = false) {
  const days = rememberMe ? env.auth.refreshRememberMeDays : env.auth.refreshTokenDays;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

/**
 * Issues a new JWT access token and stores a fresh SHA-256 hashed RefreshToken in PostgreSQL.
 */
export async function issueSessionTokens(
  tx,
  user,
  {
    familyId = crypto.randomUUID(),
    expiresAt = getRefreshExpiryDate(false),
    userAgent = null,
    ipAddress = null,
  } = {}
) {
  const rawRefreshToken = generateOpaqueToken(40);
  const tokenHash = sha256Hex(rawRefreshToken);

  const refreshRecord = await tx.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash,
      familyId,
      expiresAt,
      userAgent: userAgent ? String(userAgent).slice(0, 300) : null,
      ipAddress: ipAddress ? String(ipAddress).slice(0, 64) : null,
    },
  });

  const accessToken = signAccessToken({ userId: user.id, email: user.email });
  return {
    accessToken,
    rawRefreshToken,
    refreshRecord,
    expiresAt,
  };
}

export async function registerUser({
  name,
  email,
  password,
  defaultCurrency = "INR",
  userAgent = null,
  ipAddress = null,
}) {
  const normalizedEmail = normalizeEmail(email);
  const strength = validatePasswordStrength(password);
  if (!strength.valid) {
    throw new AppError(400, "WEAK_PASSWORD", strength.errors.join(" "), {
      errors: strength.errors,
    });
  }

  const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  if (existing) {
    throw new AppError(409, "EMAIL_ALREADY_IN_USE", "An account with this email already exists.");
  }

  const passwordHash = await hashPassword(password);
  const verificationRaw = generateOpaqueToken(32);

  try {
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: normalizedEmail,
          name: name?.trim() || null,
          passwordHash,
          defaultCurrency: (defaultCurrency || "INR").toUpperCase(),
          lastLoginAt: new Date(),
        },
      });

      if (isEmailInfrastructureConfigured()) {
        await tx.emailVerificationToken.create({
          data: {
            userId: user.id,
            tokenHash: sha256Hex(verificationRaw),
            expiresAt: new Date(Date.now() + EMAIL_VERIFY_TTL_MS),
          },
        });
      }

      const session = await issueSessionTokens(tx, user, {
        rememberMe: false,
        expiresAt: getRefreshExpiryDate(false),
        userAgent,
        ipAddress,
      });

      return { user, session };
    });

    if (isEmailInfrastructureConfigured()) {
      await sendEmailVerificationEmail({ to: normalizedEmail, rawToken: verificationRaw });
    }

    return {
      user: formatSafeUser(result.user, []),
      accessToken: result.session.accessToken,
      rawRefreshToken: result.session.rawRefreshToken,
      refreshExpiresAt: result.session.expiresAt,
      emailVerificationRequired: isEmailInfrastructureConfigured(),
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, "EMAIL_ALREADY_IN_USE", "An account with this email already exists.");
    }
    throw err;
  }
}

export async function loginUser({
  email,
  password,
  rememberMe = false,
  userAgent = null,
  ipAddress = null,
}) {
  const normalizedEmail = normalizeEmail(email);
  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    include: {
      oauthAccounts: { select: { provider: true } },
    },
  });

  // Always call verifyPassword (runs dummy hash verify when user/passwordHash absent)
  // and always return identical generic message to prevent account enumeration.
  const passwordValid = await verifyPassword(user?.passwordHash || null, password);
  if (!user || !user.passwordHash || !passwordValid) {
    throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password.");
  }

  const session = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return issueSessionTokens(tx, user, {
      expiresAt: getRefreshExpiryDate(rememberMe),
      userAgent,
      ipAddress,
    });
  });

  return {
    user: formatSafeUser(
      user,
      user.oauthAccounts.map((o) => o.provider)
    ),
    accessToken: session.accessToken,
    rawRefreshToken: session.rawRefreshToken,
    refreshExpiresAt: session.expiresAt,
  };
}

/**
 * Rotates a refresh token atomically inside PostgreSQL.
 * If a revoked/already-rotated token is presented again, revokes the entire token
 * family immediately (refresh-token reuse detection) and rejects with 401.
 */
export async function refreshSession({ rawRefreshToken, userAgent = null, ipAddress = null }) {
  if (!rawRefreshToken || typeof rawRefreshToken !== "string") {
    throw new AppError(401, "REFRESH_TOKEN_MISSING", "Refresh token cookie is missing.");
  }

  const tokenHash = sha256Hex(rawRefreshToken);

  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`
      SELECT "id", "userId", "familyId", "replacedByTokenId", "expiresAt", "revokedAt"
      FROM "refresh_tokens"
      WHERE "tokenHash" = ${tokenHash}
      FOR UPDATE
    `;

    if (locked.length === 0) {
      return { outcome: "INVALID" };
    }

    const existing = locked[0];
    const now = new Date();

    if (existing.revokedAt !== null || existing.replacedByTokenId !== null) {
      // Token reuse detected -> persist full family revocation before committing transaction
      await tx.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: now },
      });
      return { outcome: "REUSE_DETECTED" };
    }

    if (new Date(existing.expiresAt) <= now) {
      await tx.refreshToken.update({
        where: { id: existing.id },
        data: { revokedAt: now },
      });
      return { outcome: "EXPIRED" };
    }

    const user = await tx.user.findUnique({
      where: { id: existing.userId },
      include: { oauthAccounts: { select: { provider: true } } },
    });

    if (!user) {
      return { outcome: "USER_NOT_FOUND" };
    }

    // Preserve original session expiration window across rotation
    const rotated = await issueSessionTokens(tx, user, {
      familyId: existing.familyId,
      expiresAt: existing.expiresAt,
      userAgent,
      ipAddress,
    });

    await tx.refreshToken.update({
      where: { id: existing.id },
      data: {
        revokedAt: now,
        replacedByTokenId: rotated.refreshRecord.id,
      },
    });

    return {
      outcome: "OK",
      user: formatSafeUser(
        user,
        user.oauthAccounts.map((o) => o.provider)
      ),
      accessToken: rotated.accessToken,
      rawRefreshToken: rotated.rawRefreshToken,
      refreshExpiresAt: rotated.expiresAt,
    };
  });

  if (result.outcome === "INVALID") {
    throw new AppError(401, "INVALID_REFRESH_TOKEN", "Invalid refresh token.");
  }
  if (result.outcome === "REUSE_DETECTED") {
    throw new AppError(
      401,
      "REFRESH_TOKEN_REUSE_DETECTED",
      "Refresh token reuse detected. Session family has been revoked; please sign in again."
    );
  }
  if (result.outcome === "EXPIRED") {
    throw new AppError(401, "REFRESH_TOKEN_EXPIRED", "Refresh token has expired.");
  }
  if (result.outcome === "USER_NOT_FOUND") {
    throw new AppError(401, "USER_NOT_FOUND", "Session user no longer exists.");
  }

  return {
    user: result.user,
    accessToken: result.accessToken,
    rawRefreshToken: result.rawRefreshToken,
    refreshExpiresAt: result.refreshExpiresAt,
  };
}

export async function logoutSession(rawRefreshToken) {
  if (!rawRefreshToken) return { revoked: false };
  const tokenHash = sha256Hex(rawRefreshToken);
  const token = await prisma.refreshToken.findUnique({
    where: { tokenHash },
    select: { id: true, familyId: true },
  });
  if (!token) return { revoked: false };

  await prisma.refreshToken.updateMany({
    where: { familyId: token.familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return { revoked: true };
}

export async function getCurrentUser(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { oauthAccounts: { select: { provider: true } } },
  });
  if (!user) {
    throw new AppError(404, "USER_NOT_FOUND", "Authenticated user not found.");
  }
  return formatSafeUser(
    user,
    user.oauthAccounts.map((o) => o.provider)
  );
}

export async function changePassword({ userId, currentPassword, newPassword }) {
  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    throw new AppError(400, "WEAK_PASSWORD", strength.errors.join(" "), {
      errors: strength.errors,
    });
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    throw new AppError(404, "USER_NOT_FOUND", "User not found.");
  }

  if (user.passwordHash) {
    if (!currentPassword) {
      throw new AppError(400, "CURRENT_PASSWORD_REQUIRED", "Current password is required.");
    }
    const valid = await verifyPassword(user.passwordHash, currentPassword);
    if (!valid) {
      throw new AppError(401, "INVALID_CURRENT_PASSWORD", "Current password is incorrect.");
    }
  }

  const nextHash = await hashPassword(newPassword);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash: nextHash },
    });
    // Revoke all active refresh tokens upon password change
    await tx.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: now },
    });
  });

  return { updated: true };
}

export async function forgotPassword({ email }) {
  const normalizedEmail = normalizeEmail(email);
  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

  if (user) {
    const rawToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawToken);
    const now = new Date();

    await prisma.$transaction(async (tx) => {
      await tx.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await tx.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
      });
    });

    await sendPasswordResetEmail({ to: normalizedEmail, rawToken });
  }

  // Generic response avoids account enumeration
  return {
    accepted: true,
    message:
      "If an account with that email exists, password reset instructions have been issued.",
  };
}

export async function resetPassword({ token, newPassword }) {
  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    throw new AppError(400, "WEAK_PASSWORD", strength.errors.join(" "), {
      errors: strength.errors,
    });
  }

  const tokenHash = sha256Hex(token);
  const now = new Date();
  const nextHash = await hashPassword(newPassword);

  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`
      SELECT "id", "userId", "expiresAt", "usedAt"
      FROM "password_reset_tokens"
      WHERE "tokenHash" = ${tokenHash}
      FOR UPDATE
    `;

    if (locked.length === 0) {
      throw new AppError(400, "INVALID_RESET_TOKEN", "Password reset token is invalid.");
    }

    const record = locked[0];
    if (record.usedAt !== null) {
      throw new AppError(400, "RESET_TOKEN_USED", "Password reset token has already been used.");
    }
    if (new Date(record.expiresAt) <= now) {
      throw new AppError(400, "RESET_TOKEN_EXPIRED", "Password reset token has expired.");
    }

    await tx.passwordResetToken.update({
      where: { id: record.id },
      data: { usedAt: now },
    });

    const user = await tx.user.findUnique({ where: { id: record.userId } });
    await tx.user.update({
      where: { id: record.userId },
      data: {
        passwordHash: nextHash,
        ...(user?.emailVerifiedAt ? {} : { emailVerifiedAt: now }),
      },
    });

    await tx.refreshToken.updateMany({
      where: { userId: record.userId, revokedAt: null },
      data: { revokedAt: now },
    });
  });

  return { reset: true };
}

export async function verifyEmail({ token }) {
  const tokenHash = sha256Hex(token);
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`
      SELECT "id", "userId", "expiresAt", "verifiedAt"
      FROM "email_verification_tokens"
      WHERE "tokenHash" = ${tokenHash}
      FOR UPDATE
    `;

    if (locked.length === 0) {
      throw new AppError(400, "INVALID_VERIFICATION_TOKEN", "Email verification token is invalid.");
    }

    const record = locked[0];
    if (record.verifiedAt !== null) {
      throw new AppError(
        400,
        "VERIFICATION_TOKEN_USED",
        "Email verification token has already been used."
      );
    }
    if (new Date(record.expiresAt) <= now) {
      throw new AppError(
        400,
        "VERIFICATION_TOKEN_EXPIRED",
        "Email verification token has expired."
      );
    }

    await tx.emailVerificationToken.update({
      where: { id: record.id },
      data: { verifiedAt: now },
    });
    await tx.user.update({
      where: { id: record.userId },
      data: { emailVerifiedAt: now },
    });
  });

  return { verified: true };
}
