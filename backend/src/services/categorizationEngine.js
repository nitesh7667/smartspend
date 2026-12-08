import { Prisma } from "../../generated/prisma/client.ts";
import { normalizeMerchant } from "../utils/merchantNormalizer.js";
import { compileSafeRegex } from "../utils/safeRegex.js";

const MATCH_SPECIFICITY_RANK = {
  EXACT: 0,
  STARTS_WITH: 1,
  CONTAINS: 2,
  REGEX: 3,
};

function escapeRegexLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeForMatch(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasBoundaryMatch(haystack, needle) {
  const escaped = escapeRegexLiteral(needle);
  const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
  return re.test(haystack);
}

/**
 * Deterministic comparator ordering multiple matching rules by exact Phase 6 precedence:
 * 1. CUSTOM / USER_LEARNED before SYSTEM
 * 2. priority ascending within each source tier
 * 3. match specificity (EXACT > STARTS_WITH > CONTAINS > REGEX)
 * 4. pattern length descending
 * 5. createdAt ascending
 * 6. id ascending
 */
export function compareMatchedRules(a, b) {
  const ruleA = a.rule || a;
  const ruleB = b.rule || b;

  // 1. CUSTOM / USER_LEARNED before SYSTEM
  const tierA = ruleA.source === "SYSTEM" ? 1 : 0;
  const tierB = ruleB.source === "SYSTEM" ? 1 : 0;
  if (tierA !== tierB) return tierA - tierB;

  // 2. Priority ascending within each source tier
  const prioA = Number(ruleA.priority ?? 100);
  const prioB = Number(ruleB.priority ?? 100);
  if (prioA !== prioB) return prioA - prioB;

  // 3. Match specificity (EXACT < STARTS_WITH < CONTAINS < REGEX)
  const specA = MATCH_SPECIFICITY_RANK[ruleA.matchType] ?? 99;
  const specB = MATCH_SPECIFICITY_RANK[ruleB.matchType] ?? 99;
  if (specA !== specB) return specA - specB;

  // 4. Pattern length descending
  const lenA = String(ruleA.pattern ?? "").trim().length;
  const lenB = String(ruleB.pattern ?? "").trim().length;
  if (lenB !== lenA) return lenB - lenA;

  // 5. createdAt ascending
  const timeA = ruleA.createdAt ? new Date(ruleA.createdAt).getTime() : 0;
  const timeB = ruleB.createdAt ? new Date(ruleB.createdAt).getTime() : 0;
  if (timeA !== timeB) return timeA - timeB;

  // 6. id ascending
  return String(ruleA.id ?? "").localeCompare(String(ruleB.id ?? ""));
}

/**
 * Tests whether a single rule deterministically matches the transaction targets.
 */
export function evaluateRuleMatch(rule, { description, merchant, normalizedMerchant, direction, userId }) {
  if (!rule?.isActive) return { matched: false };

  // User scope isolation: system/shared rules have userId === null
  if (rule.userId && userId && rule.userId !== userId) {
    return { matched: false };
  }
  if (rule.userId && !userId) {
    return { matched: false };
  }

  // Direction constraint when explicitly set on rule
  if (rule.direction && rule.direction !== direction) {
    return { matched: false };
  }

  const rawTargets = [];
  if (rule.fieldTarget === "merchant") {
    if (merchant) rawTargets.push({ field: "merchant", value: merchant });
    if (normalizedMerchant) rawTargets.push({ field: "normalizedMerchant", value: normalizedMerchant });
  } else if (rule.fieldTarget === "description") {
    if (description) rawTargets.push({ field: "description", value: description });
  } else {
    // "both"
    if (merchant) rawTargets.push({ field: "merchant", value: merchant });
    if (normalizedMerchant) rawTargets.push({ field: "normalizedMerchant", value: normalizedMerchant });
    if (description) rawTargets.push({ field: "description", value: description });
  }

  if (rawTargets.length === 0) {
    return { matched: false };
  }

  const patternNorm = normalizeForMatch(rule.pattern);
  if (!patternNorm) return { matched: false };

  for (const target of rawTargets) {
    if (rule.matchType === "EXACT") {
      if (normalizeForMatch(target.value) === patternNorm) {
        return { matched: true, matchedField: target.field };
      }
    } else if (rule.matchType === "STARTS_WITH") {
      const targetNorm = normalizeForMatch(target.value);
      if (
        targetNorm === patternNorm ||
        targetNorm.startsWith(`${patternNorm} `)
      ) {
        return { matched: true, matchedField: target.field };
      }
    } else if (rule.matchType === "CONTAINS") {
      const targetNorm = normalizeForMatch(target.value);
      // Guard very short patterns (<= 4 chars) with token boundaries to prevent false positives
      if (patternNorm.length <= 4) {
        if (hasBoundaryMatch(targetNorm, patternNorm)) {
          return { matched: true, matchedField: target.field };
        }
      } else if (targetNorm.includes(patternNorm)) {
        return { matched: true, matchedField: target.field };
      }
    } else if (rule.matchType === "REGEX") {
      const compiled = compileSafeRegex(rule.pattern);
      if (!compiled.valid) {
        return { matched: false };
      }
      if (compiled.regex.test(String(target.value))) {
        return { matched: true, matchedField: target.field };
      }
    }
  }

  return { matched: false };
}

/**
 * Deterministically evaluates merchant normalization + rules + structural heuristics/fallback
 * for a single Transaction record without mutating financial fields.
 */
export function evaluateTransactionCategorization(transaction, activeRules, categoriesBySlug) {
  const merchantInfo = normalizeMerchant(transaction.description);

  const matchedCandidates = [];
  for (const rule of activeRules) {
    const res = evaluateRuleMatch(rule, {
      description: transaction.description,
      merchant: merchantInfo.merchant,
      normalizedMerchant: merchantInfo.normalizedMerchant,
      direction: transaction.direction,
      userId: transaction.userId,
    });
    if (res.matched) {
      matchedCandidates.push({ rule, matchedField: res.matchedField });
    }
  }

  if (matchedCandidates.length > 0) {
    matchedCandidates.sort(compareMatchedRules);
    const winner = matchedCandidates[0];
    const winnerTier = winner.rule.source === "SYSTEM" ? 1 : 0;

    // Detect competing rules at the same source tier & priority targeting a different category
    const competingMatches = matchedCandidates.filter((c) => {
      const tier = c.rule.source === "SYSTEM" ? 1 : 0;
      return (
        c.rule.categoryId !== winner.rule.categoryId &&
        tier === winnerTier &&
        Number(c.rule.priority) === Number(winner.rule.priority)
      );
    });

    const baseConf = Number(winner.rule.confidence ?? 0.9);
    const finalConf =
      competingMatches.length > 0 ? Math.max(0.55, Number((baseConf - 0.15).toFixed(2))) : baseConf;

    const categoryObj = winner.rule.category;
    const conflictNote =
      competingMatches.length > 0
        ? ` (competing match with '${competingMatches[0].rule.category?.name || competingMatches[0].rule.categoryId}' resolved deterministically)`
        : "";

    return {
      merchant: merchantInfo.merchant,
      normalizedMerchant: merchantInfo.normalizedMerchant,
      categoryId: winner.rule.categoryId,
      categoryName: categoryObj?.name || null,
      appliedRuleId: winner.rule.id,
      appliedRulePattern: winner.rule.pattern,
      categorizationSource: "RULE",
      categorizationConfidence: new Prisma.Decimal(finalConf.toFixed(2)),
      categorizationReason: `Matched ${winner.rule.source} ${winner.rule.matchType} rule '${winner.rule.pattern}' on ${winner.matchedField}${conflictNote}.`,
      matchedRulesCount: matchedCandidates.length,
      conflictDetected: competingMatches.length > 0,
    };
  }

  // Deterministic structural heuristics ONLY for unambiguous fee/transfer types (never generic CREDIT -> Income)
  if (transaction.transactionType === "FEE") {
    const feeCat = categoriesBySlug.get("financial-charges");
    if (feeCat) {
      return {
        merchant: merchantInfo.merchant,
        normalizedMerchant: merchantInfo.normalizedMerchant,
        categoryId: feeCat.id,
        categoryName: feeCat.name,
        appliedRuleId: null,
        appliedRulePattern: null,
        categorizationSource: "HEURISTIC",
        categorizationConfidence: new Prisma.Decimal("0.72"),
        categorizationReason: "Matched structural transactionType 'FEE'.",
        matchedRulesCount: 0,
        conflictDetected: false,
      };
    }
  }

  if (
    transaction.transactionType === "TRANSFER" ||
    transaction.transactionType === "CC_BILL_PAYMENT"
  ) {
    const transferCat = categoriesBySlug.get("transfers");
    if (transferCat) {
      return {
        merchant: merchantInfo.merchant,
        normalizedMerchant: merchantInfo.normalizedMerchant,
        categoryId: transferCat.id,
        categoryName: transferCat.name,
        appliedRuleId: null,
        appliedRulePattern: null,
        categorizationSource: "HEURISTIC",
        categorizationConfidence: new Prisma.Decimal("0.72"),
        categorizationReason: `Matched structural transactionType '${transaction.transactionType}'.`,
        matchedRulesCount: 0,
        conflictDetected: false,
      };
    }
  }

  // Unmatched fallback -> 'Others' (never classifies arbitrary CREDIT as Income)
  const othersCat = categoriesBySlug.get("others") || null;
  return {
    merchant: merchantInfo.merchant,
    normalizedMerchant: merchantInfo.normalizedMerchant,
    categoryId: othersCat?.id || null,
    categoryName: othersCat?.name || null,
    appliedRuleId: null,
    appliedRulePattern: null,
    categorizationSource: "FALLBACK",
    categorizationConfidence: new Prisma.Decimal("0.30"),
    categorizationReason: othersCat
      ? "No deterministic rule matched; assigned fallback category 'Others'."
      : "No deterministic rule or fallback category matched.",
    matchedRulesCount: 0,
    conflictDetected: false,
  };
}

