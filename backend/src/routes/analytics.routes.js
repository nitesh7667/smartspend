import { Router } from "express";
import {
  handleGetBreakdown,
  handleGetDashboard,
  handleGetReviewQueueSummary,
  handleGetTrends,
} from "../controllers/analytics.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  analyticsBreakdownQuerySchema,
  analyticsQuerySchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

router.get("/dashboard", validate({ query: analyticsQuerySchema }), handleGetDashboard);
router.get("/trends", validate({ query: analyticsQuerySchema }), handleGetTrends);
router.get("/breakdown", validate({ query: analyticsBreakdownQuerySchema }), handleGetBreakdown);
router.get("/review-queue", validate({ query: analyticsQuerySchema }), handleGetReviewQueueSummary);

export default router;
