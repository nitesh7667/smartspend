import { Router } from "express";
import {
  handleAssignAccountToStatement,
  handleCreateAccount,
  handleListAccounts,
  handleUpdateAccount,
} from "../controllers/account.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  accountIdParamsSchema,
  assignStatementAccountBodySchema,
  createAccountBodySchema,
  updateAccountBodySchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

router.get("/", handleListAccounts);
router.post("/", validate({ body: createAccountBodySchema }), handleCreateAccount);
router.patch(
  "/:accountId",
  validate({ params: accountIdParamsSchema, body: updateAccountBodySchema }),
  handleUpdateAccount
);
router.post(
  "/:accountId/assign-statement",
  validate({ params: accountIdParamsSchema, body: assignStatementAccountBodySchema }),
  handleAssignAccountToStatement
);

export default router;
