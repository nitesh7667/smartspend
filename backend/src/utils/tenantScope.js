import { AppError } from "./AppError.js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Fail-closed tenant boundary guard for every user-scoped service entry point.
 * Ensures missing, null, or malformed userId values can never widen a query across tenants.
 * @param {string} userId
 * @returns {string}
 */
export function assertTenantUserId(userId) {
  if (typeof userId !== "string" || !UUID_REGEX.test(userId.trim())) {
    throw new AppError(
      401,
      "UNAUTHORIZED",
      "Authenticated tenant userId is required for this operation."
    );
  }
  return userId.trim();
}
