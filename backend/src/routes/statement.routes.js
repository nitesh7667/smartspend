import { Router } from "express";
import {
  handleExtractStatement,
  handleGetStatement,
  handleGetStatementRawRows,
  handleListStatements,
} from "../controllers/statement.controller.js";
import {
  handleCommitStatement,
  handleGetStatementPreview,
  handleNormalizeStatement,
} from "../controllers/normalization.controller.js";
import { handleCategorizeStatement } from "../controllers/categorization.controller.js";
import { handleReconcileStatement } from "../controllers/reconciliation.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  categorizeBodySchema,
  commitBodySchema,
  listStatementsQuerySchema,
  normalizeBodySchema,
  rawRowsQuerySchema,
  reconcileStatementBodySchema,
  statementIdParamsSchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

// List registered statements with batch and account metadata (paginated)
router.get(
  "/",
  validate({ query: listStatementsQuerySchema }),
  handleListStatements
);

// Trigger document identification & raw row extraction for a statement
router.post(
  "/:statementId/extract",
  validate({ params: statementIdParamsSchema }),
  handleExtractStatement
);

// Normalize extracted RawExtractedRow records into canonical Transactions
router.post(
  "/:statementId/normalize",
  validate({ params: statementIdParamsSchema, body: normalizeBodySchema }),
  handleNormalizeStatement
);

// Preview normalized transactions + raw-row traceability + unnormalizable errors
router.get(
  "/:statementId/preview",
  validate({ params: statementIdParamsSchema }),
  handleGetStatementPreview
);

// Commit STAGING transactions to APPROVED (never auto-approving PENDING)
router.post(
  "/:statementId/commit",
  validate({ params: statementIdParamsSchema, body: commitBodySchema }),
  handleCommitStatement
);

// Deterministically categorize normalized transactions for a statement
router.post(
  "/:statementId/categorize",
  validate({ params: statementIdParamsSchema, body: categorizeBodySchema }),
  handleCategorizeStatement
);

// Deterministically reconcile normalized transactions for a statement across eligible statements
router.post(
  "/:statementId/reconcile",
  validate({ params: statementIdParamsSchema, body: reconcileStatementBodySchema }),
  handleReconcileStatement
);

// Get statement status, identified profile, and extraction summary
router.get(
  "/:statementId",
  validate({ params: statementIdParamsSchema }),
  handleGetStatement
);

// Get immutable raw extracted rows for a statement
router.get(
  "/:statementId/raw-rows",
  validate({ params: statementIdParamsSchema, query: rawRowsQuerySchema }),
  handleGetStatementRawRows
);

export default router;
