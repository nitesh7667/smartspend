import rateLimit from "express-rate-limit";
import { env } from "../config/env.js";

function createAuthLimiter({ windowMs, max, code, message }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => env.nodeEnv === "test" && process.env.ENABLE_RATE_LIMIT_IN_TEST !== "true",
    handler: (_req, res) => {
      return res.status(429).json({
        success: false,
        error: {
          code,
          message,
        },
      });
    },
  });
}

export const loginRateLimiter = createAuthLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  code: "TOO_MANY_LOGIN_ATTEMPTS",
  message: "Too many login attempts. Please wait before trying again.",
});

export const registerRateLimiter = createAuthLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  code: "TOO_MANY_REGISTRATIONS",
  message: "Too many registration attempts from this IP. Please try again later.",
});

export const passwordResetRateLimiter = createAuthLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  code: "TOO_MANY_RESET_REQUESTS",
  message: "Too many password reset requests. Please wait before retrying.",
});

export const oauthRateLimiter = createAuthLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  code: "TOO_MANY_OAUTH_REQUESTS",
  message: "Too many OAuth initiation requests. Please try again shortly.",
});

export const refreshRateLimiter = createAuthLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  code: "TOO_MANY_REFRESH_REQUESTS",
  message: "Too many token refresh requests. Please re-authenticate.",
});
