import { AppError } from "../utils/AppError.js";
import { verifyAccessToken } from "../utils/authCrypto.js";

/**
 * Verifies the Bearer JWT access token from the Authorization header
 * and attaches `req.user = { id, email }`. Never accepts userId from body/query.
 */
export function requireAuth(req, _res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return next(
      new AppError(401, "UNAUTHORIZED", "Authentication required. Missing Bearer access token.")
    );
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return next(
      new AppError(401, "UNAUTHORIZED", "Authentication required. Empty Bearer access token.")
    );
  }

  try {
    const decoded = verifyAccessToken(token);
    if (!decoded?.sub || typeof decoded.sub !== "string") {
      return next(new AppError(401, "INVALID_TOKEN", "Invalid authentication token."));
    }
    req.user = {
      id: decoded.sub,
      email: decoded.email || null,
    };
    return next();
  } catch (err) {
    if (err?.name === "TokenExpiredError") {
      return next(new AppError(401, "TOKEN_EXPIRED", "Access token has expired."));
    }
    return next(new AppError(401, "INVALID_TOKEN", "Invalid authentication token."));
  }
}
