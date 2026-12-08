import { Prisma } from "../../generated/prisma/client.ts";
import prisma from "../config/db.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import { compileSafeRegex } from "../utils/safeRegex.js";
import { compareMatchedRules } from "./categorizationEngine.js";
import { categorizeStatement } from "./categorization.service.js";

function validateRuleInputs({ pattern, matchType, fieldTarget }) {
  const cleanPattern = String(pattern ?? "").trim();
  if (!cleanPattern) {
    throw new AppError(400, "INVALID_RULE_PATTERN", "Rule pattern cannot be empty.");
  }

  if (matchType === "CONTAINS" && cleanPattern.length < 2) {
    throw new AppError(
      400,
      "INVALID_RULE_PATTERN",
      "CONTAINS pattern must be at least 2 characters long."
    );
  }

  if (matchType === "REGEX") {
    const compiled = compileSafeRegex(cleanPattern);
    if (!compiled.valid) {
      throw new AppError(400, "UNSAFE_REGEX_PATTERN", compiled.error);
    }
  }

  if (!["description", "merchant", "both"].includes(fieldTarget)) {
    throw new AppError(
      400,
      "INVALID_FIELD_TARGET",
      "fieldTarget must be one of: description, merchant, both."
    );
  }

  return cleanPattern;
}

export async function listRules({ activeOnly = false, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const rules = await prisma.categorizationRule.findMany({
    where: {
      ...(activeOnly ? { isActive: true } : {}),
      OR: [{ userId: null, source: "SYSTEM" }, { userId: tenantUserId }],
    },
    include: { category: true },
  });

  // Sort deterministically by exact Phase 6 rule precedence
  rules.sort((a, b) => compareMatchedRules(a, b));
  return rules;
}

export async function createRule({
  categoryId,
  pattern,
  matchType = "CONTAINS",
  fieldTarget = "both",
  direction = null,
  priority = 20,
  confidence = 0.92,
  description = null,
  source = "CUSTOM",
  userId,
}) {
  const tenantUserId = assertTenantUserId(userId);
  const category = await prisma.category.findFirst({
    where: {
      id: categoryId,
      OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }],
    },
  });
  if (!category) {
    throw new AppError(404, "CATEGORY_NOT_FOUND", "Target category not found.");
  }

  const cleanPattern = validateRuleInputs({ pattern, matchType, fieldTarget });
  const safeSource = source === "SYSTEM" ? "CUSTOM" : source;

  // Detect conflicting active rules targeting another category within caller's visible rule scope
  const potentialConflicts = await prisma.categorizationRule.findMany({
    where: {
      isActive: true,
      matchType,
      fieldTarget,
      direction,
      categoryId: { not: categoryId },
      pattern: { equals: cleanPattern, mode: "insensitive" },
      OR: [{ userId: null, source: "SYSTEM" }, { userId: tenantUserId }],
    },
    include: { category: true },
  });

  try {
    const rule = await prisma.categorizationRule.create({
      data: {
        userId: tenantUserId,
        categoryId,
        pattern: cleanPattern,
        matchType,
        fieldTarget,
        direction,
        priority,
        confidence: new Prisma.Decimal(Number(confidence).toFixed(2)),
        description: description?.trim() || null,
        source: safeSource,
        isActive: true,
      },
      include: { category: true },
    });

    return {
      rule,
      conflictingRules: potentialConflicts.map((c) => ({
        id: c.id,
        pattern: c.pattern,
        categoryId: c.categoryId,
        categoryName: c.category?.name || null,
        priority: c.priority,
        source: c.source,
      })),
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(
        409,
        "RULE_ALREADY_EXISTS",
        `A rule with pattern '${cleanPattern}' and matchType '${matchType}' already exists for this category.`
      );
    }
    throw err;
  }
}

export async function updateRule(ruleId, { userId, ...patch } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const existing = await prisma.categorizationRule.findUnique({ where: { id: ruleId } });
  if (!existing) {
    throw new AppError(404, "RULE_NOT_FOUND", "Categorization rule not found.");
  }

  if (existing.source === "SYSTEM") {
    throw new AppError(
      403,
      "SYSTEM_RULE_MODIFY_FORBIDDEN",
      "Shared system categorization rules cannot be modified. Create a custom rule instead."
    );
  }

  if (existing.userId !== tenantUserId) {
    throw new AppError(404, "RULE_NOT_FOUND", "Categorization rule not found.");
  }

  const nextPattern = patch.pattern !== undefined ? patch.pattern : existing.pattern;
  const nextMatchType = patch.matchType !== undefined ? patch.matchType : existing.matchType;
  const nextFieldTarget =
    patch.fieldTarget !== undefined ? patch.fieldTarget : existing.fieldTarget;

  const cleanPattern = validateRuleInputs({
    pattern: nextPattern,
    matchType: nextMatchType,
    fieldTarget: nextFieldTarget,
  });

  if (patch.categoryId !== undefined) {
    const cat = await prisma.category.findFirst({
      where: {
        id: patch.categoryId,
        OR: [{ userId: null, isSystem: true }, { userId: tenantUserId }],
      },
    });
    if (!cat) {
      throw new AppError(404, "CATEGORY_NOT_FOUND", "Target category not found.");
    }
  }

  try {
    return await prisma.categorizationRule.update({
      where: { id: ruleId },
      data: {
        ...(patch.categoryId !== undefined ? { categoryId: patch.categoryId } : {}),
        pattern: cleanPattern,
        matchType: nextMatchType,
        fieldTarget: nextFieldTarget,
        ...(patch.direction !== undefined ? { direction: patch.direction } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.confidence !== undefined
          ? { confidence: new Prisma.Decimal(Number(patch.confidence).toFixed(2)) }
          : {}),
        ...(patch.description !== undefined
          ? { description: patch.description?.trim() || null }
          : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
      },
      include: { category: true },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(
        409,
        "RULE_ALREADY_EXISTS",
        "Another rule with the same pattern, matchType, and category already exists."
      );
    }
    throw err;
  }
}

export async function deleteRule(ruleId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const existing = await prisma.categorizationRule.findUnique({ where: { id: ruleId } });
  if (!existing) {
    throw new AppError(404, "RULE_NOT_FOUND", "Categorization rule not found.");
  }

  if (existing.source === "SYSTEM") {
    throw new AppError(
      403,
      "SYSTEM_RULE_DELETE_FORBIDDEN",
      "Shared system categorization rules cannot be deleted."
    );
  }

  if (existing.userId !== tenantUserId) {
    throw new AppError(404, "RULE_NOT_FOUND", "Categorization rule not found.");
  }

  await prisma.categorizationRule.delete({ where: { id: ruleId } });
  return { deletedRuleId: ruleId };
}

/**
 * Re-evaluates eligible transactions after rule additions or modifications.
 * Never touches `isCategoryManual === true` or `REJECTED` rows;
 * only updates `APPROVED` rows when `includeApproved: true`.
 */
export async function recategorizeRulesAcrossStatements({
  statementId = null,
  includeApproved = false,
  dryRun = false,
  userId,
} = {}) {
  const tenantUserId = assertTenantUserId(userId);
  if (statementId) {
    const result = await categorizeStatement(statementId, {
      recategorize: true,
      includeApproved,
      dryRun,
      userId: tenantUserId,
    });
    return { statementCount: 1, results: [result] };
  }

  const readyStatements = await prisma.statement.findMany({
    where: {
      userId: tenantUserId,
      status: { in: ["PREVIEW_READY", "COMMITTED"] },
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });

  const results = [];
  for (const s of readyStatements) {
    const res = await categorizeStatement(s.id, {
      recategorize: true,
      includeApproved,
      dryRun,
      userId: tenantUserId,
    });
    results.push(res);
  }

  return { statementCount: results.length, results };
}
