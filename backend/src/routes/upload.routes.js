import { Router } from "express";
import {
  handleGetBatchDetails,
  handleGetBatchFiles,
  handleListBatches,
  handleMissingBatchId,
  handleUploadFiles,
} from "../controllers/upload.controller.js";
import { handleExtractBatch } from "../controllers/statement.controller.js";
import { handleNormalizeBatch } from "../controllers/normalization.controller.js";
import { handleCategorizeBatch } from "../controllers/categorization.controller.js";
import { handleReconcileBatch } from "../controllers/reconciliation.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { uploadStatementFiles } from "../middleware/upload.middleware.js";
import {
  batchIdParamsSchema,
  categorizeBodySchema,
  listBatchesQuerySchema,
  normalizeBodySchema,
  reconcileStatementBodySchema,
  uploadBodySchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

// Upload one or more statement files (CSV, XLS, XLSX, PDF)
router.post(
  "/",
  uploadStatementFiles,
  validate({ body: uploadBodySchema }),
  handleUploadFiles
);

// Explicit handler when batchId is omitted on GET /api/uploads
router.get("/", handleMissingBatchId);

// List uploaded import batches with associated statements and processing status
router.get(
  "/batches",
  validate({ query: listBatchesQuerySchema }),
  handleListBatches
);

// Trigger extraction for all statements in an uploaded batch
router.post(
  "/:batchId/extract",
  validate({ params: batchIdParamsSchema }),
  handleExtractBatch
);

// Trigger normalization for all extracted statements in an uploaded batch
router.post(
  "/:batchId/normalize",
  validate({ params: batchIdParamsSchema, body: normalizeBodySchema }),
  handleNormalizeBatch
);

// Trigger deterministic categorization for all normalized statements in a batch
router.post(
  "/:batchId/categorize",
  validate({ params: batchIdParamsSchema, body: categorizeBodySchema }),
  handleCategorizeBatch
);

// Trigger deterministic reconciliation for all normalized statements in a batch
router.post(
  "/:batchId/reconcile",
  validate({ params: batchIdParamsSchema, body: reconcileStatementBodySchema }),
  handleReconcileBatch
);

// Get batch details and associated statements
router.get(
  "/:batchId",
  validate({ params: batchIdParamsSchema }),
  handleGetBatchDetails
);

// Get registered file metadata for a batch
router.get(
  "/:batchId/files",
  validate({ params: batchIdParamsSchema }),
  handleGetBatchFiles
);

export default router;
