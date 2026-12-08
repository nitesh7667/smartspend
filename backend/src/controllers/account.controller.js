import {
  assignAccountToStatement,
  createAccount,
  listAccounts,
  updateAccount,
} from "../services/account.service.js";

export async function handleListAccounts(req, res) {
  const accounts = await listAccounts(req.user.id);
  return res.status(200).json({
    success: true,
    data: { accounts },
  });
}

export async function handleCreateAccount(req, res) {
  const account = await createAccount({
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(201).json({
    success: true,
    message: "Account created.",
    data: { account },
  });
}

export async function handleUpdateAccount(req, res) {
  const account = await updateAccount(req.params.accountId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Account updated.",
    data: { account },
  });
}

export async function handleAssignAccountToStatement(req, res) {
  const result = await assignAccountToStatement(req.params.accountId, {
    ...(req.body || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    message: "Account assigned to statement.",
    data: result,
  });
}
