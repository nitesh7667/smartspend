import {
  assignTransactionCategoryManual,
  categorizeBatchStatements,
  categorizeStatement,
  createCategory,
  getTransactionAuditHistory,
  listCategories,
} from "../services/categorization.service.js";

export async function handleCategorizeStatement(req, res) {
  const result = await categorizeStatement(req.params.statementId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.dryRun
      ? "Statement categorization dry-run preview generated."
      : "Statement transactions categorized.",
    data: result,
  });
}

export async function handleCategorizeBatch(req, res) {
  const result = await categorizeBatchStatements(req.params.batchId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Batch categorization processed.",
    data: result,
  });
}

export async function handleManualAssignCategory(req, res) {
  const result = await assignTransactionCategoryManual(req.params.transactionId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Transaction category updated manually.",
    data: result,
  });
}

export async function handleGetTransactionAudit(req, res) {
  const result = await getTransactionAuditHistory(req.params.transactionId, req.user.id);
  return res.status(200).json({
    success: true,
    data: result,
  });
}

export async function handleListCategories(req, res) {
  const categories = await listCategories(req.user.id);
  return res.status(200).json({
    success: true,
    data: { categories },
  });
}

export async function handleCreateCategory(req, res) {
  const category = await createCategory({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(201).json({
    success: true,
    message: "Category created.",
    data: { category },
  });
}
