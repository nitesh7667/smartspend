import {
  createRule,
  deleteRule,
  listRules,
  recategorizeRulesAcrossStatements,
  updateRule,
} from "../services/rule.service.js";

export async function handleListRules(req, res) {
  const rules = await listRules({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: { rules },
  });
}

export async function handleCreateRule(req, res) {
  const result = await createRule({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(201).json({
    success: true,
    message: "Categorization rule created.",
    data: result,
  });
}

export async function handleUpdateRule(req, res) {
  const rule = await updateRule(req.params.ruleId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Categorization rule updated.",
    data: { rule },
  });
}

export async function handleDeleteRule(req, res) {
  const result = await deleteRule(req.params.ruleId, req.user.id);
  return res.status(200).json({
    success: true,
    message: "Categorization rule deleted.",
    data: result,
  });
}

export async function handleRecategorizeRules(req, res) {
  const result = await recategorizeRulesAcrossStatements({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: req.body?.dryRun
      ? "Rule recategorization dry-run preview generated."
      : "Rule recategorization completed.",
    data: result,
  });
}
