import crypto from "node:crypto";
import { Prisma } from "../../generated/prisma/client.ts";

const MS_PER_DAY = 86_400_000;

const REFUND_KEYWORDS_RE = /\b(?:REFUND|REVERSAL|REV\/|RETURN|CREDIT\s+NOTE|CASHBACK\s+REV|CHARGEBACK)\b/i;
const TRANSFER_KEYWORDS_RE = /\b(?:NEFT|IMPS|RTGS|SELF\s+TRANSFER|INTERNAL\s+TRANSFER|FUND\s+TRANSFER|OWN\s+ACCOUNT|SAVINGS\s+TRANSFER)\b/i;
const BANK_CC_PAYMENT_RE = /\b(?:CREDIT\s+CARD|CC\s+BILL|CARD\s+PAYMENT|CARD\s+BILL|CRED\b|AUTOPAY\s+(?:CARD|CC)|SBI\s+CARD|HDFC\s+CARD|ICICI\s+CARD|AXIS\s+CARD|AMEX)\b/i;
const CC_PAYMENT_RECEIVED_RE = /\b(?:PAYMENT\s+RECEIVED|THANK\s+YOU|AUTOPAY|BBPS|BILLDESK\s+PAYMENT|IMPS\s+PAYMENT\s+RECEIVED)\b/i;

export function toDecimal(value) {
  if (value instanceof Prisma.Decimal) return value;
  return new Prisma.Decimal(String(value ?? "0"));
}

export function pointsToConfidence(points) {
  const clamped = Math.max(0, Math.min(100, Math.round(points)));
  return new Prisma.Decimal(clamped).div(100);
}

export function diffDaysUtc(laterDate, earlierDate) {
  const d1 = new Date(laterDate);
  const d2 = new Date(earlierDate);
  const u1 = Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth(), d1.getUTCDate());
  const u2 = Date.UTC(d2.getUTCFullYear(), d2.getUTCMonth(), d2.getUTCDate());
  return Math.round((u1 - u2) / MS_PER_DAY);
}

function collapseNarration(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeDescription(text) {
  return new Set(
    collapseNarration(text)
      .split(" ")
      .filter((tok) => tok.length >= 2 && !/^\d+$/.test(tok))
  );
}

function tokenJaccard(textA, textB) {
  const setA = tokenizeDescription(textA);
  const setB = tokenizeDescription(textB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function getCanonicalNarrationKey(txn) {
  return txn.normalizedMerchant || collapseNarration(txn.description);
}

function compareRefs(refA, refB) {
  const a = String(refA ?? "").trim().toUpperCase();
  const b = String(refB ?? "").trim().toUpperCase();
  if (!a || !b) return { conflict: false, match: false };
  if (a !== b) return { conflict: true, match: false };
  const alnumLen = a.replace(/[^A-Z0-9]/g, "").length;
  return { conflict: false, match: alnumLen >= 6 };
}

/**
 * Computes base transaction dedupeFingerprint WITHOUT referenceNumber, accountId, or paymentMethod
 * so cross-statement/cross-format copies with vs without a UTR remain directly comparable.
 */
export function computeDedupeFingerprint(txn) {
  if (!txn?.transactionDate || !txn?.currency) return null;
  const dateStr = new Date(txn.transactionDate).toISOString().slice(0, 10);
  const amountFixed = toDecimal(txn.amount).toFixed(4);
  const userScope = txn.userId || "anon";
  const narrationKey = getCanonicalNarrationKey(txn);
  const payload = `${userScope}|${dateStr}|${txn.direction}|${amountFixed}|${txn.currency}|${narrationKey}`;
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function resolveCandidateScopeKey(a, b) {
  if (a.statementId === b.statementId) return "INTRA_STATEMENT";
  if (a.accountId && b.accountId) {
    return a.accountId === b.accountId ? "CROSS_STATEMENT_SAME_ACCOUNT" : "CROSS_ACCOUNT_DISJOINT";
  }
  if (a.paymentMethod === b.paymentMethod) {
    return "CROSS_STATEMENT_UNLINKED_SAME_RAIL";
  }
  return "CROSS_FORMAT_RAIL";
}

function selectClusterPrimary(clusterTxns, existingConfirmedPrimaryIds) {
  const reviewRank = { APPROVED: 0, STAGING: 1, PENDING: 2, REJECTED: 3 };
  return [...clusterTxns].sort((a, b) => {
    const confirmedA = existingConfirmedPrimaryIds.has(a.id) ? 0 : 1;
    const confirmedB = existingConfirmedPrimaryIds.has(b.id) ? 0 : 1;
    if (confirmedA !== confirmedB) return confirmedA - confirmedB;

    const revDiff = (reviewRank[a.reviewStatus] ?? 9) - (reviewRank[b.reviewStatus] ?? 9);
    if (revDiff !== 0) return revDiff;

    const manDiff = (a.isCategoryManual ? 0 : 1) - (b.isCategoryManual ? 0 : 1);
    if (manDiff !== 0) return manDiff;

    const timeA = new Date(a.createdAt).getTime();
    const timeB = new Date(b.createdAt).getTime();
    if (timeA !== timeB) return timeA - timeB;

    return String(a.id).localeCompare(String(b.id));
  })[0];
}

function findDuplicateProposals(txns, targetIdSet, existingMatches) {
  const existingConfirmedPrimaryIds = new Set(
    existingMatches
      .filter((m) => m.matchType === "DUPLICATE" && m.status === "CONFIRMED")
      .map((m) => m.primaryTransactionId)
  );

  // Bucket by UTC date|currency|direction|amount so cross-format / ref-optional copies are inspected together
  const buckets = new Map();
  for (const t of txns) {
    if (!t.transactionDate || !t.currency) continue;
    const dateKey = new Date(t.transactionDate).toISOString().slice(0, 10);
    const key = `${t.userId || "anon"}|${dateKey}|${t.direction}|${toDecimal(t.amount).toFixed(4)}|${t.currency}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
  }

  const proposals = [];

  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;

    // Build connected duplicate components cleanly before choosing 1 canonical primary per cluster
    const parent = new Map(bucket.map((t) => [t.id, t.id]));
    const findRoot = (id) => {
      let cur = id;
      while (parent.get(cur) !== cur) cur = parent.get(cur);
      return cur;
    };
    const union = (a, b) => {
      const ra = findRoot(a);
      const rb = findRoot(b);
      if (ra !== rb) parent.set(rb, ra);
    };

    const pairSignals = new Map();

    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const a = bucket[i];
        const b = bucket[j];
        if (!targetIdSet.has(a.id) && !targetIdSet.has(b.id)) continue;

        const scopeKey = resolveCandidateScopeKey(a, b);
        if (scopeKey === "CROSS_ACCOUNT_DISJOINT") continue;

        const refCheck = compareRefs(a.referenceNumber, b.referenceNumber);
        if (refCheck.conflict) continue;

        const sameNarration = getCanonicalNarrationKey(a) === getCanonicalNarrationKey(b);
        const sim = sameNarration ? 1 : tokenJaccard(a.description, b.description);

        if (!sameNarration && sim < 0.7 && !refCheck.match) continue;

        let pts = a.statementId !== b.statementId ? 70 : 55;
        if (sameNarration) pts += 10;
        else if (sim >= 0.7) pts += 5;

        const sameVerifiedAccount = Boolean(a.accountId && b.accountId && a.accountId === b.accountId);
        if (sameVerifiedAccount) pts += 15;
        if (refCheck.match) pts += 15;

        if (scopeKey === "CROSS_FORMAT_RAIL" && !sameVerifiedAccount) {
          pts = Math.min(pts, 90);
        }

        pts = Math.min(100, pts);
        if (pts < 65) continue;

        union(a.id, b.id);
        const orderedKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        pairSignals.set(orderedKey, { pts, scopeKey, refMatch: refCheck.match, sameVerifiedAccount, sameNarration });
      }
    }

    const clusters = new Map();
    for (const t of bucket) {
      const root = findRoot(t.id);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(t);
    }

    for (const members of clusters.values()) {
      if (members.length < 2) continue;
      const primary = selectClusterPrimary(members, existingConfirmedPrimaryIds);

      for (const member of members) {
        if (member.id === primary.id) continue;
        if (!targetIdSet.has(primary.id) && !targetIdSet.has(member.id)) continue;

        const orderedKey = primary.id < member.id ? `${primary.id}|${member.id}` : `${member.id}|${primary.id}`;
        const sig = pairSignals.get(orderedKey);
        if (!sig) continue;

        const mandatoryIdentity = sig.sameVerifiedAccount || sig.refMatch;
        const canAutoConfirm =
          sig.pts >= 95 &&
          primary.statementId !== member.statementId &&
          mandatoryIdentity &&
          !(sig.scopeKey === "CROSS_FORMAT_RAIL" && !sig.sameVerifiedAccount);

        proposals.push({
          matchType: "DUPLICATE",
          primaryTransaction: primary,
          secondaryTransaction: member,
          matchedAmount: toDecimal(member.amount),
          currency: member.currency,
          confidencePoints: sig.pts,
          confidence: pointsToConfidence(sig.pts),
          autoConfirmEligible: canAutoConfirm,
          reason: canAutoConfirm
            ? `Exact cross-statement duplicate (${sig.sameVerifiedAccount ? "verified account" : "matching reference"})`
            : `Probable duplicate (${sig.scopeKey.toLowerCase()}, score ${(sig.pts / 100).toFixed(2)}) awaiting review`,
          metadata: {
            scopeKey: sig.scopeKey,
            sameVerifiedAccount: sig.sameVerifiedAccount,
            refMatch: sig.refMatch,
            clusterSize: members.length,
          },
        });
      }
    }
  }

  return proposals;
}

function findTransferProposals(txns, targetIdSet) {
  const debits = txns.filter(
    (t) =>
      t.direction === "DEBIT" &&
      t.transactionDate &&
      t.currency &&
      t.statement?.statementType !== "CREDIT_CARD_STATEMENT"
  );
  const credits = txns.filter(
    (t) =>
      t.direction === "CREDIT" &&
      t.transactionDate &&
      t.currency &&
      t.statement?.statementType !== "CREDIT_CARD_STATEMENT"
  );

  const rawCandidates = [];

  for (const deb of debits) {
    const debAmt = toDecimal(deb.amount);
    for (const cred of credits) {
      if (deb.statementId === cred.statementId) continue;
      if ((deb.userId || null) !== (cred.userId || null)) continue;
      if (deb.currency !== cred.currency) continue;
      if (!debAmt.eq(toDecimal(cred.amount))) continue;
      if (!targetIdSet.has(deb.id) && !targetIdSet.has(cred.id)) continue;

      if (deb.accountId && cred.accountId && deb.accountId === cred.accountId) continue;

      const deltaDays = diffDaysUtc(cred.transactionDate, deb.transactionDate);
      if (deltaDays < -1 || deltaDays > 3) continue;

      const refCheck = compareRefs(deb.referenceNumber, cred.referenceNumber);
      if (refCheck.conflict) continue;

      const bothAccountsVerifiedDistinct = Boolean(
        deb.accountId && cred.accountId && deb.accountId !== cred.accountId
      );
      const transferCue =
        TRANSFER_KEYWORDS_RE.test(deb.description) ||
        TRANSFER_KEYWORDS_RE.test(cred.description) ||
        deb.category?.slug === "transfers" ||
        cred.category?.slug === "transfers" ||
        deb.transactionType === "TRANSFER" ||
        cred.transactionType === "TRANSFER";

      if (!refCheck.match && !transferCue && !bothAccountsVerifiedDistinct) {
        continue;
      }

      let pts = 55;
      if (deltaDays === 0) pts += 8;
      else if (deltaDays === 1) pts += 4;
      if (transferCue) pts += 12;
      if (bothAccountsVerifiedDistinct) pts += 15;
      if (refCheck.match) pts += 25;

      // Mandatory Transfer Identity Safety Gate: missing either accountId caps score <= 85 (SUGGESTED_TRANSFER only)
      if (!bothAccountsVerifiedDistinct) {
        pts = Math.min(pts, 85);
      }
      pts = Math.min(100, pts);
      if (pts < 65) continue;

      rawCandidates.push({
        deb,
        cred,
        deltaDays,
        refMatch: refCheck.match,
        transferCue,
        bothAccountsVerifiedDistinct,
        pts,
      });
    }
  }

  // Competing candidate counts per leg (1-to-N ambiguity check)
  const debCount = new Map();
  const credCount = new Map();
  for (const c of rawCandidates) {
    debCount.set(c.deb.id, (debCount.get(c.deb.id) || 0) + 1);
    credCount.set(c.cred.id, (credCount.get(c.cred.id) || 0) + 1);
  }

  return rawCandidates.map((c) => {
    const ambiguous = debCount.get(c.deb.id) > 1 || credCount.get(c.cred.id) > 1;
    let finalPts = c.pts;
    if (ambiguous) {
      finalPts = Math.min(80, Math.max(0, finalPts - 15));
    }

    const canAutoConfirm =
      finalPts >= 90 &&
      !ambiguous &&
      c.bothAccountsVerifiedDistinct &&
      (c.refMatch || c.transferCue);

    return {
      matchType: "TRANSFER",
      primaryTransaction: c.deb,
      secondaryTransaction: c.cred,
      matchedAmount: toDecimal(c.deb.amount),
      currency: c.deb.currency,
      confidencePoints: finalPts,
      confidence: pointsToConfidence(finalPts),
      autoConfirmEligible: canAutoConfirm,
      reason: canAutoConfirm
        ? "Verified cross-account internal transfer"
        : `Suggested internal transfer (${!c.bothAccountsVerifiedDistinct ? "unlinked accountId" : ambiguous ? "competing candidates" : "below auto-confirm threshold"})`,
      metadata: {
        deltaDays: c.deltaDays,
        refMatch: c.refMatch,
        transferCue: c.transferCue,
        bothAccountsVerifiedDistinct: c.bothAccountsVerifiedDistinct,
        ambiguous,
      },
    };
  });
}

function findBillPaymentProposals(txns, targetIdSet) {
  const bankDebits = txns.filter(
    (t) =>
      t.direction === "DEBIT" &&
      t.transactionDate &&
      t.currency &&
      t.statement?.statementType !== "CREDIT_CARD_STATEMENT"
  );
  const ccCredits = txns.filter(
    (t) =>
      t.direction === "CREDIT" &&
      t.transactionDate &&
      t.currency &&
      (t.statement?.statementType === "CREDIT_CARD_STATEMENT" || t.paymentMethod === "credit_card")
  );

  const exactCandidates = [];
  for (const cc of ccCredits) {
    const ccAmt = toDecimal(cc.amount);
    const cardCue = CC_PAYMENT_RECEIVED_RE.test(cc.description);

    for (const bank of bankDebits) {
      if (bank.statementId === cc.statementId) continue;
      if ((bank.userId || null) !== (cc.userId || null)) continue;
      if (bank.currency !== cc.currency) continue;
      if (!targetIdSet.has(bank.id) && !targetIdSet.has(cc.id)) continue;

      const deltaDays = Math.abs(diffDaysUtc(cc.transactionDate, bank.transactionDate));
      if (deltaDays > 5) continue;

      const refCheck = compareRefs(bank.referenceNumber, cc.referenceNumber);
      if (refCheck.conflict) continue;

      if (!ccAmt.eq(toDecimal(bank.amount))) continue;

      const bankCue = BANK_CC_PAYMENT_RE.test(bank.description) || bank.transactionType === "CC_BILL_PAYMENT";
      if (!bankCue && !cardCue && !refCheck.match) continue;

      let pts = 55;
      if (bankCue) pts += 15;
      if (cardCue) pts += 15;
      if (deltaDays <= 2) pts += 5;
      if (refCheck.match) pts += 15;
      pts = Math.min(100, pts);
      if (pts < 65) continue;

      exactCandidates.push({ cc, bank, bankCue, cardCue, refMatch: refCheck.match, deltaDays, pts });
    }
  }

  const bankCount = new Map();
  const ccCount = new Map();
  for (const c of exactCandidates) {
    bankCount.set(c.bank.id, (bankCount.get(c.bank.id) || 0) + 1);
    ccCount.set(c.cc.id, (ccCount.get(c.cc.id) || 0) + 1);
  }

  const proposals = exactCandidates.map((c) => {
    const ambiguous = bankCount.get(c.bank.id) > 1 || ccCount.get(c.cc.id) > 1;
    const finalPts = ambiguous ? Math.min(80, Math.max(0, c.pts - 15)) : c.pts;
    const canAutoConfirm = finalPts >= 90 && !ambiguous && c.bankCue && c.cardCue;

    return {
      matchType: "BILL_PAYMENT",
      primaryTransaction: c.cc, // Card CREDIT is bill leg; bank DEBIT is payment leg
      secondaryTransaction: c.bank,
      matchedAmount: toDecimal(c.cc.amount),
      currency: c.cc.currency,
      confidencePoints: finalPts,
      confidence: pointsToConfidence(finalPts),
      autoConfirmEligible: canAutoConfirm,
      reason: canAutoConfirm
        ? "Verified credit card bill payment matched across bank and card statements"
        : "Suggested credit card bill payment awaiting confirmation",
      metadata: {
        deltaDays: c.deltaDays,
        bankCue: c.bankCue,
        cardCue: c.cardCue,
        refMatch: c.refMatch,
        ambiguous,
        isPartial: false,
      },
    };
  });

  // 2-leg split bank payments summing exactly to 1 CC credit -> always SUGGESTED (cap <= 80)
  const ccWithExact = new Set(exactCandidates.map((c) => c.cc.id));
  for (const cc of ccCredits) {
    if (ccWithExact.has(cc.id)) continue;
    if (!CC_PAYMENT_RECEIVED_RE.test(cc.description)) continue;
    const ccAmt = toDecimal(cc.amount);

    const eligibleSplits = bankDebits.filter((b) => {
      if (b.statementId === cc.statementId) return false;
      if ((b.userId || null) !== (cc.userId || null)) return false;
      if (b.currency !== cc.currency) return false;
      if (!BANK_CC_PAYMENT_RE.test(b.description) && b.transactionType !== "CC_BILL_PAYMENT") return false;
      const d = Math.abs(diffDaysUtc(cc.transactionDate, b.transactionDate));
      return d <= 5 && toDecimal(b.amount).lt(ccAmt);
    });

    for (let i = 0; i < eligibleSplits.length; i += 1) {
      for (let j = i + 1; j < eligibleSplits.length; j += 1) {
        const b1 = eligibleSplits[i];
        const b2 = eligibleSplits[j];
        if (!targetIdSet.has(cc.id) && !targetIdSet.has(b1.id) && !targetIdSet.has(b2.id)) continue;
        if (toDecimal(b1.amount).add(toDecimal(b2.amount)).eq(ccAmt)) {
          const pts = 75;
          for (const leg of [b1, b2]) {
            proposals.push({
              matchType: "BILL_PAYMENT",
              primaryTransaction: cc,
              secondaryTransaction: leg,
              matchedAmount: toDecimal(leg.amount),
              currency: cc.currency,
              confidencePoints: pts,
              confidence: pointsToConfidence(pts),
              autoConfirmEligible: false,
              reason: "Suggested split partial credit card bill payment",
              metadata: { isPartial: true, splitLegCount: 2 },
            });
          }
        }
      }
    }
  }

  return proposals;
}

function findRefundProposals(txns, targetIdSet) {
  const purchases = txns.filter((t) => t.direction === "DEBIT" && t.transactionDate && t.currency);
  const credits = txns.filter((t) => t.direction === "CREDIT" && t.transactionDate && t.currency);

  const rawCandidates = [];

  for (const refTxn of credits) {
    const refAmt = toDecimal(refTxn.amount);
    const hasRefundCue = REFUND_KEYWORDS_RE.test(refTxn.description) || refTxn.transactionType === "REFUND" || refTxn.transactionType === "REVERSAL";
    if (!hasRefundCue) continue;

    for (const pur of purchases) {
      if ((pur.userId || null) !== (refTxn.userId || null)) continue;
      if (pur.currency !== refTxn.currency) continue;
      if (!targetIdSet.has(pur.id) && !targetIdSet.has(refTxn.id)) continue;

      if (pur.accountId && refTxn.accountId && pur.accountId !== refTxn.accountId) continue;
      if ((!pur.accountId || !refTxn.accountId) && pur.paymentMethod !== refTxn.paymentMethod) continue;

      const deltaDays = diffDaysUtc(refTxn.transactionDate, pur.transactionDate);
      if (deltaDays < 0 || deltaDays > 45) continue;

      const purAmt = toDecimal(pur.amount);
      if (refAmt.gt(purAmt)) continue;

      const refCheck = compareRefs(pur.referenceNumber, refTxn.referenceNumber);
      if (refCheck.conflict) continue;

      const exactMerchant = Boolean(
        pur.normalizedMerchant &&
          refTxn.normalizedMerchant &&
          pur.normalizedMerchant === refTxn.normalizedMerchant
      );
      const jaccard = exactMerchant ? 1 : tokenJaccard(pur.description, refTxn.description);
      if (!exactMerchant && jaccard < 0.5 && !refCheck.match) continue;

      const exactAmount = refAmt.eq(purAmt);

      let pts = 50;
      if (exactAmount) pts += 15;
      if (exactMerchant) pts += 15;
      else if (jaccard >= 0.5) pts += 8;
      if (hasRefundCue) pts += 12;
      if (deltaDays <= 3) pts += 5;
      else if (deltaDays <= 14) pts += 2;
      if (refCheck.match) pts += 15;

      if (!exactAmount) {
        pts = Math.min(pts, 85);
      }
      pts = Math.min(100, pts);
      if (pts < 65) continue;

      rawCandidates.push({
        pur,
        refTxn,
        exactAmount,
        exactMerchant,
        jaccard,
        hasRefundCue,
        refMatch: refCheck.match,
        deltaDays,
        pts,
      });
    }
  }

  const purCount = new Map();
  const refCount = new Map();
  for (const c of rawCandidates) {
    purCount.set(c.pur.id, (purCount.get(c.pur.id) || 0) + 1);
    refCount.set(c.refTxn.id, (refCount.get(c.refTxn.id) || 0) + 1);
  }

  return rawCandidates.map((c) => {
    const ambiguous = purCount.get(c.pur.id) > 1 || refCount.get(c.refTxn.id) > 1;
    const finalPts = ambiguous ? Math.min(80, Math.max(0, c.pts - 15)) : c.pts;
    const merchantStrong = c.exactMerchant || c.jaccard >= 0.7 || c.refMatch;
    const canAutoConfirm =
      finalPts >= 92 && !ambiguous && c.exactAmount && merchantStrong && c.hasRefundCue;

    return {
      matchType: "REFUND",
      primaryTransaction: c.pur,
      secondaryTransaction: c.refTxn,
      matchedAmount: toDecimal(c.refTxn.amount),
      currency: c.pur.currency,
      confidencePoints: finalPts,
      confidence: pointsToConfidence(finalPts),
      autoConfirmEligible: canAutoConfirm,
      reason: canAutoConfirm
        ? "Verified full refund/reversal matched to original purchase"
        : `Suggested ${c.exactAmount ? "full" : "partial"} refund link awaiting review`,
      metadata: {
        deltaDays: c.deltaDays,
        exactAmount: c.exactAmount,
        exactMerchant: c.exactMerchant,
        hasRefundCue: c.hasRefundCue,
        refMatch: c.refMatch,
        ambiguous,
      },
    };
  });
}

/**
 * Generates all deterministic reconciliation proposals for eligible transactions.
 */
export function generateReconciliationProposals(eligibleTxns, targetTxnIds, existingMatches = []) {
  const targetSet = new Set(targetTxnIds);
  return [
    ...findDuplicateProposals(eligibleTxns, targetSet, existingMatches),
    ...findBillPaymentProposals(eligibleTxns, targetSet),
    ...findTransferProposals(eligibleTxns, targetSet),
    ...findRefundProposals(eligibleTxns, targetSet),
  ];
}

/**
 * Derives Transaction reconciliation summary fields strictly from authoritative
 * ReconciliationMatch records involving that transaction.
 * Canonical duplicate primary remains included in spend (status NONE unless another role applies).
 */
export function deriveTransactionSummaryState(txn, matchesForTxn) {
  const confirmed = matchesForTxn.filter((m) => m.status === "CONFIRMED");
  const suggested = matchesForTxn.filter((m) => m.status === "SUGGESTED");
  const dismissed = matchesForTxn.filter((m) => m.status === "DISMISSED");

  const txnAmt = toDecimal(txn.amount);
  const exclusionReasons = [];

  const isDuplicateSecondary = confirmed.some(
    (m) => m.matchType === "DUPLICATE" && m.secondaryTransactionId === txn.id
  );
  const isConfirmedBillPay = confirmed.some((m) => m.matchType === "BILL_PAYMENT");
  const isConfirmedTransfer = confirmed.some((m) => m.matchType === "TRANSFER");
  const isRefundCredit = confirmed.some(
    (m) => m.matchType === "REFUND" && m.secondaryTransactionId === txn.id
  );

  const refundPrimaryMatches = confirmed.filter(
    (m) => m.matchType === "REFUND" && m.primaryTransactionId === txn.id
  );
  const refundAllocated = refundPrimaryMatches.reduce(
    (acc, m) => acc.add(toDecimal(m.matchedAmount)),
    new Prisma.Decimal("0")
  );
  const isFullyRefundedPurchase = refundPrimaryMatches.length > 0 && refundAllocated.gte(txnAmt);

  if (isDuplicateSecondary) exclusionReasons.push("Duplicate copy excluded; canonical primary retained");
  if (isConfirmedBillPay) exclusionReasons.push("Confirmed credit card bill payment");
  if (isConfirmedTransfer) exclusionReasons.push("Confirmed internal bank transfer");
  if (isRefundCredit) exclusionReasons.push("Refund credit allocated to purchase(s)");
  if (isFullyRefundedPurchase) exclusionReasons.push("Purchase 100% offset by confirmed refund(s)");

  const isExcludedFromSpend = exclusionReasons.length > 0;
  const exclusionReason = isExcludedFromSpend ? exclusionReasons.join("; ") : null;

  // Derive reconciliationStatus by priority; canonical duplicate primary skips DUPLICATE role
  const confirmedRoles = confirmed.filter(
    (m) => !(m.matchType === "DUPLICATE" && m.primaryTransactionId === txn.id)
  );

  if (confirmedRoles.length > 0) {
    const rank = { DUPLICATE: 0, BILL_PAYMENT: 1, TRANSFER: 2, REFUND: 3 };
    const top = [...confirmedRoles].sort((a, b) => (rank[a.matchType] ?? 9) - (rank[b.matchType] ?? 9))[0];
    const statusMap = {
      DUPLICATE: "CONFIRMED_DUPLICATE",
      BILL_PAYMENT: "CONFIRMED_BILL_PAYMENT",
      TRANSFER: "CONFIRMED_TRANSFER",
      REFUND: "CONFIRMED_REFUND_LINK",
    };

    let reason = top.reason;
    if (top.matchType === "REFUND" && refundPrimaryMatches.length > 0) {
      reason = `${refundPrimaryMatches.length} confirmed refund(s) totaling ${refundAllocated.toFixed(2)} of ${txnAmt.toFixed(2)} ${txn.currency || ""}`.trim();
    }

    return {
      reconciliationStatus: statusMap[top.matchType],
      reconciliationScore: top.confidence,
      reconciliationReason: reason,
      isExcludedFromSpend,
      exclusionReason,
    };
  }

  if (suggested.length > 0) {
    const rank = { DUPLICATE: 0, BILL_PAYMENT: 1, TRANSFER: 2, REFUND: 3 };
    const top = [...suggested].sort((a, b) => {
      const confDiff = toDecimal(b.confidence).cmp(toDecimal(a.confidence));
      if (confDiff !== 0) return confDiff;
      return (rank[a.matchType] ?? 9) - (rank[b.matchType] ?? 9);
    })[0];

    const statusMap = {
      DUPLICATE: "SUGGESTED_DUPLICATE",
      BILL_PAYMENT: "SUGGESTED_BILL_PAYMENT",
      TRANSFER: "SUGGESTED_TRANSFER",
      REFUND: "SUGGESTED_REFUND_LINK",
    };

    return {
      reconciliationStatus: statusMap[top.matchType],
      reconciliationScore: top.confidence,
      reconciliationReason: top.reason,
      isExcludedFromSpend: false,
      exclusionReason: null,
    };
  }

  if (dismissed.length > 0) {
    return {
      reconciliationStatus: "DISMISSED",
      reconciliationScore: null,
      reconciliationReason: "Suggested reconciliation match(es) dismissed",
      isExcludedFromSpend: false,
      exclusionReason: null,
    };
  }

  return {
    reconciliationStatus: "NONE",
    reconciliationScore: null,
    reconciliationReason: null,
    isExcludedFromSpend: false,
    exclusionReason: null,
  };
}
