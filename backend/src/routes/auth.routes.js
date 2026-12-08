import { Router } from "express";
import {
  handleChangePassword,
  handleForgotPassword,
  handleGetMe,
  handleGoogleCallback,
  handleGoogleInitiate,
  handleListAuthProviders,
  handleLogin,
  handleLogout,
  handleRefresh,
  handleRegister,
  handleResetPassword,
  handleVerifyEmail,
} from "../controllers/auth.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  loginRateLimiter,
  oauthRateLimiter,
  passwordResetRateLimiter,
  refreshRateLimiter,
  registerRateLimiter,
} from "../middleware/rateLimit.middleware.js";
import {
  changePasswordBodySchema,
  forgotPasswordBodySchema,
  googleInitiateQuerySchema,
  loginBodySchema,
  registerBodySchema,
  resetPasswordBodySchema,
  validate,
  verifyEmailTokenSchema,
} from "../middleware/validate.middleware.js";

const router = Router();

router.get("/providers", handleListAuthProviders);

router.post(
  "/register",
  registerRateLimiter,
  validate({ body: registerBodySchema }),
  handleRegister
);

router.post("/login", loginRateLimiter, validate({ body: loginBodySchema }), handleLogin);
router.post("/logout", handleLogout);
router.post("/refresh", refreshRateLimiter, handleRefresh);

router.get("/me", requireAuth, handleGetMe);
router.post(
  "/change-password",
  requireAuth,
  validate({ body: changePasswordBodySchema }),
  handleChangePassword
);

router.post(
  "/forgot-password",
  passwordResetRateLimiter,
  validate({ body: forgotPasswordBodySchema }),
  handleForgotPassword
);
router.post(
  "/reset-password",
  passwordResetRateLimiter,
  validate({ body: resetPasswordBodySchema }),
  handleResetPassword
);

router.post("/verify-email", validate({ body: verifyEmailTokenSchema }), handleVerifyEmail);
router.get("/verify-email", validate({ query: verifyEmailTokenSchema }), handleVerifyEmail);

router.get(
  "/google",
  oauthRateLimiter,
  validate({ query: googleInitiateQuerySchema }),
  handleGoogleInitiate
);
router.get("/google/callback", oauthRateLimiter, handleGoogleCallback);

export default router;
