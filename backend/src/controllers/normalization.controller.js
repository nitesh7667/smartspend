import {
  commitStatementTransactions,
  getStatementPreview,
  normalizeBatchStatements,
  normalizeStatement,
} from "../services/normalization.service.js";

export async function handleNormalizeStatement(req, res) {
  const result = await normalizeStatement(req.params.statementId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.idempotent
      ? "Statement was already normalized; returning existing transactions."
      : "Statement transactions normalized.",
    data: result,
  });
}

export async function handleNormalizeBatch(req, res) {
  const result = await normalizeBatchStatements(req.params.batchId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Batch normalization processed.",
    data: result,
  });
}

export async function handleGetStatementPreview(req, res) {
  const result = await getStatementPreview(req.params.statementId, req.user.id);
  return res.status(200).json({
    success: true,
    data: result,
  });
}

export async function handleCommitStatement(req, res) {
  const result = await commitStatementTransactions(req.params.statementId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message:
      result.statementStatus === "COMMITTED"
        ? "All statement transactions committed."
        : "Staging transactions approved; statement remains in PREVIEW_READY due to unresolved review/error rows.",
    data: result,
  });
}
