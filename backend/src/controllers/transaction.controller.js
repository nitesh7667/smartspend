import {
  bulkRecategorizeTransactions,
  editTransactionDetails,
  getTransactionAllAudits,
  getTransactionDetail,
  listTrackedTransactions,
} from "../services/transactionTracker.service.js";
import { generateTransactionExport } from "../services/export.service.js";

export async function handleListTransactions(req, res) {
  const data = await listTrackedTransactions({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data,
  });
}

export async function handleGetTransactionDetail(req, res) {
  const data = await getTransactionDetail(req.params.transactionId, req.user.id);
  return res.status(200).json({
    success: true,
    data,
  });
}

export async function handleEditTransaction(req, res) {
  const result = await editTransactionDetails(req.params.transactionId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.idempotent
      ? "No editable fields changed."
      : "Transaction details updated.",
    data: result,
  });
}

export async function handleBulkRecategorize(req, res) {
  const result = await bulkRecategorizeTransactions({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Bulk recategorization completed.",
    data: result,
  });
}

export async function handleExportTransactions(req, res) {
  const query = {
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  };
  const exported = await generateTransactionExport(query);
  res.setHeader("Content-Type", exported.contentType);
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${exported.filename}"`
  );
  res.setHeader("X-Export-Row-Count", String(exported.rowCount));
  return res.status(200).send(exported.buffer);
}

export async function handleGetTransactionAllAudits(req, res) {
  const data = await getTransactionAllAudits(req.params.transactionId, req.user.id);
  return res.status(200).json({
    success: true,
    data,
  });
}
