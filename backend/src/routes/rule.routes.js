import { Router } from "express";
import {
  handleCreateRule,
  handleDeleteRule,
  handleListRules,
  handleRecategorizeRules,
  handleUpdateRule,
} from "../controllers/rule.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import {
  createRuleBodySchema,
  listRulesQuerySchema,
  recategorizeBodySchema,
  ruleIdParamsSchema,
  updateRuleBodySchema,
  validate,
} from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

router.get("/", validate({ query: listRulesQuerySchema }), handleListRules);
router.post("/", validate({ body: createRuleBodySchema }), handleCreateRule);
router.post(
  "/recategorize",
  validate({ body: recategorizeBodySchema }),
  handleRecategorizeRules
);
router.patch(
  "/:ruleId",
  validate({ params: ruleIdParamsSchema, body: updateRuleBodySchema }),
  handleUpdateRule
);
router.delete("/:ruleId", validate({ params: ruleIdParamsSchema }), handleDeleteRule);

export default router;
