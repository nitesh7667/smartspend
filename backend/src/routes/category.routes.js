import { Router } from "express";
import {
  handleCreateCategory,
  handleListCategories,
} from "../controllers/categorization.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { createCategoryBodySchema, validate } from "../middleware/validate.middleware.js";

const router = Router();
router.use(requireAuth);

router.get("/", handleListCategories);
router.post("/", validate({ body: createCategoryBodySchema }), handleCreateCategory);

export default router;
