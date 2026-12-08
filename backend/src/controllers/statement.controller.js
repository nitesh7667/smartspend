import {
  extractBatchStatements,
  extractStatement,
  getStatementDetails,
  getStatementRawRows,
  listStatements,
} from "../services/extraction.service.js";

export async function handleExtractStatement(req, res) {
  const result = await extractStatement(req.params.statementId, req.user.id);
  return res.status(200).json({
    success: true,
    message: result.idempotent
      ? "Statement was already extracted; returning existing immutable extraction."
      : "Statement extraction completed.",
    data: result,
  });
}

export async function handleExtractBatch(req, res) {
  const result = await extractBatchStatements(req.params.batchId, req.user.id);
  return res.status(200).json({
    success: true,
    message: "Batch extraction processed.",
    data: result,
  });
}

export async function handleGetStatement(req, res) {
  const statement = await getStatementDetails(req.params.statementId, req.user.id);
  return res.status(200).json({
    success: true,
    data: statement,
  });
}

export async function handleGetStatementRawRows(req, res) {
  const result = await getStatementRawRows(req.params.statementId, {
    ...(req.validatedQuery ?? req.query),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: result,
  });
}

export async function handleListStatements(req, res) {
  const result = await listStatements({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: result,
  });
}
