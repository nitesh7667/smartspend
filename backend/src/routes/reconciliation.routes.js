import { Router } from "express";
import {
  handleConfirmMatch,
  handleCreateManualMatch,
  handleDismissMatch,
  handleGetReconciliationSummary,
  handleListReconciliationMatches,
  handleRunReconciliation,
  handleUnlinkMatch,
} from "../controllers/reconciliation.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  listReconciliationMatchesQuerySchema,
  manualReconciliationBodySchema,
  matchIdParamsSchema,
  reconciliationActionBodySchema,
  reconciliationSummaryQuerySchema,
  runReconciliationBodySchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

router.post("/run", validate({ body: runReconciliationBodySchema }), handleRunReconciliation);
router.get(
  "/matches",
  validate({ query: listReconciliationMatchesQuerySchema }),
  handleListReconciliationMatches
);
router.post(
  "/matches/manual",
  validate({ body: manualReconciliationBodySchema }),
  handleCreateManualMatch
);
router.post(
  "/matches/:matchId/confirm",
  validate({ params: matchIdParamsSchema, body: reconciliationActionBodySchema }),
  handleConfirmMatch
);
router.post(
  "/matches/:matchId/dismiss",
  validate({ params: matchIdParamsSchema, body: reconciliationActionBodySchema }),
  handleDismissMatch
);
router.post(
  "/matches/:matchId/unlink",
  validate({ params: matchIdParamsSchema, body: reconciliationActionBodySchema }),
  handleUnlinkMatch
);
router.get(
  "/summary",
  validate({ query: reconciliationSummaryQuerySchema }),
  handleGetReconciliationSummary
);

export default router;
