import { env } from "../config/env.js";

let testEmailObserver = null;

/**
 * Registers a test-only callback receiving dispatched transactional emails
 * without printing tokens to stdout or leaking them via HTTP responses.
 */
export function setTestEmailObserver(fn) {
  testEmailObserver = typeof fn === "function" ? fn : null;
}

export function isEmailInfrastructureConfigured() {
  return env.smtp.isConfigured;
}

/**
 * Dispatches transactional auth emails cleanly. When SMTP is not configured
 * locally, skips network transport gracefully while keeping test hooks functional
 * and never logging secrets or raw tokens to console.
 */
async function dispatchEmail({ to, subject, type, actionUrl, rawToken }) {
  if (testEmailObserver) {
    await testEmailObserver({ to, subject, type, actionUrl, rawToken });
    return { delivered: true, transport: "test_observer" };
  }

  if (!env.smtp.isConfigured) {
    return { delivered: false, transport: "unconfigured" };
  }

  // Optional SMTP relay integration point (never logs sensitive reset/verification tokens)
  return { delivered: false, transport: "smtp_stub_ready" };
}

export async function sendPasswordResetEmail({ to, rawToken }) {
  const resetUrl = `${env.frontendUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;
  return dispatchEmail({
    to,
    subject: "SmartSpend Password Reset Request",
    type: "password_reset",
    actionUrl: resetUrl,
    rawToken,
  });
}

export async function sendEmailVerificationEmail({ to, rawToken }) {
  const verifyUrl = `${env.frontendUrl}/verify-email?token=${encodeURIComponent(rawToken)}`;
  return dispatchEmail({
    to,
    subject: "Verify your SmartSpend email address",
    type: "email_verification",
    actionUrl: verifyUrl,
    rawToken,
  });
}
