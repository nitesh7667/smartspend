import {
  confirmReconciliationMatch,
  createManualReconciliationMatch,
  dismissReconciliationMatch,
  getReconciledSpendSummary,
  getTransactionReconciliationAudit,
  listReconciliationMatches,
  runReconciliation,
  unlinkReconciliationMatch,
} from "../services/reconciliation.service.js";

export async function handleRunReconciliation(req, res) {
  const result = await runReconciliation({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.dryRun
      ? "Reconciliation dry-run preview generated."
      : "Reconciliation completed.",
    data: result,
  });
}

export async function handleReconcileStatement(req, res) {
  const result = await runReconciliation({
    statementIds: [req.params.statementId],
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.dryRun
      ? "Statement reconciliation dry-run preview generated."
      : "Statement reconciliation completed.",
    data: result,
  });
}

export async function handleReconcileBatch(req, res) {
  const result = await runReconciliation({
    batchId: req.params.batchId,
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.dryRun
      ? "Batch reconciliation dry-run preview generated."
      : "Batch reconciliation completed.",
    data: result,
  });
}

export async function handleListReconciliationMatches(req, res) {
  const matches = await listReconciliationMatches({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: { matches },
  });
}

export async function handleConfirmMatch(req, res) {
  const result = await confirmReconciliationMatch(req.params.matchId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.idempotent
      ? "Reconciliation match was already confirmed."
      : "Reconciliation match confirmed.",
    data: result,
  });
}

export async function handleDismissMatch(req, res) {
  const result = await dismissReconciliationMatch(req.params.matchId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: result.idempotent
      ? "Reconciliation match was already dismissed."
      : "Reconciliation match dismissed.",
    data: result,
  });
}

export async function handleUnlinkMatch(req, res) {
  const result = await unlinkReconciliationMatch(req.params.matchId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Reconciliation match unlinked and transaction states recomputed.",
    data: result,
  });
}

export async function handleCreateManualMatch(req, res) {
  const result = await createManualReconciliationMatch({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(201).json({
    success: true,
    message: "Manual reconciliation link created and confirmed.",
    data: result,
  });
}

export async function handleGetReconciliationSummary(req, res) {
  const summary = await getReconciledSpendSummary({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: summary,
  });
}

export async function handleGetTransactionReconciliationAudit(req, res) {
  const result = await getTransactionReconciliationAudit(
    req.params.transactionId,
    req.user.id
  );
  return res.status(200).json({
    success: true,
    data: result,
  });
}
