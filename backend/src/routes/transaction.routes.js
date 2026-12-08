import { Router } from "express";
import {
  handleGetTransactionAudit,
  handleManualAssignCategory,
} from "../controllers/categorization.controller.js";
import { handleGetTransactionReconciliationAudit } from "../controllers/reconciliation.controller.js";
import {
  handleBulkRecategorize,
  handleEditTransaction,
  handleExportTransactions,
  handleGetTransactionAllAudits,
  handleGetTransactionDetail,
  handleListTransactions,
} from "../controllers/transaction.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  bulkRecategorizeBodySchema,
  editTransactionBodySchema,
  exportTransactionsQuerySchema,
  manualCategoryBodySchema,
  trackerListQuerySchema,
  transactionIdParamsSchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

// Static paths BEFORE parameterized :transactionId routes
router.get("/", validate({ query: trackerListQuerySchema }), handleListTransactions);
router.get("/export", validate({ query: exportTransactionsQuerySchema }), handleExportTransactions);
router.post(
  "/bulk-recategorize",
  validate({ body: bulkRecategorizeBodySchema }),
  handleBulkRecategorize
);

// Single transaction detail & safe metadata editing
router.get(
  "/:transactionId",
  validate({ params: transactionIdParamsSchema }),
  handleGetTransactionDetail
);
router.patch(
  "/:transactionId",
  validate({ params: transactionIdParamsSchema, body: editTransactionBodySchema }),
  handleEditTransaction
);

// Manual category assignment (explicitly protected with audit trail)
router.patch(
  "/:transactionId/category",
  validate({ params: transactionIdParamsSchema, body: manualCategoryBodySchema }),
  handleManualAssignCategory
);

// Immutable audit log retrieval (read-only; no update/delete endpoints exposed)
router.get(
  "/:transactionId/audit",
  validate({ params: transactionIdParamsSchema }),
  handleGetTransactionAudit
);

router.get(
  "/:transactionId/reconciliation-audit",
  validate({ params: transactionIdParamsSchema }),
  handleGetTransactionReconciliationAudit
);

router.get(
  "/:transactionId/audit-history",
  validate({ params: transactionIdParamsSchema }),
  handleGetTransactionAllAudits
);

export default router;
