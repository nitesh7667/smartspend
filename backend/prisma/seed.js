import { prisma, disconnectDatabase } from "../src/config/db.js";

const DEFAULT_CATEGORIES = [
  {
    name: "Food & Dining",
    slug: "food-and-dining",
    description: "Restaurants, food delivery, cafes, and groceries",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Travel & Transportation",
    slug: "travel-and-transportation",
    description: "Rideshare, fuel, flights, trains, tolls, and transit",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Shopping",
    slug: "shopping",
    description: "Retail, e-commerce, electronics, and personal goods",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Entertainment",
    slug: "entertainment",
    description: "Movies, events, games, and leisure activities",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Utilities & Bills",
    slug: "utilities-and-bills",
    description: "Electricity, water, internet, mobile, and gas bills",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Healthcare",
    slug: "healthcare",
    description: "Pharmacies, clinics, hospitals, and medical expenses",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Subscriptions",
    slug: "subscriptions",
    description: "Recurring digital services, streaming, and memberships",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Rent & Housing",
    slug: "rent-and-housing",
    description: "House rent, maintenance, and society charges",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Financial Charges",
    slug: "financial-charges",
    description: "Bank fees, card annual fees, interest, and late charges",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Cash Withdrawals",
    slug: "cash-withdrawals",
    description: "ATM cash withdrawals",
    isSystem: true,
    isExpense: true,
  },
  {
    name: "Transfers",
    slug: "transfers",
    description: "Internal account transfers and credit card bill payments",
    isSystem: true,
    isExpense: false,
  },
  {
    name: "Income",
    slug: "income",
    description: "Salary, interest, dividends, and verified income credits",
    isSystem: true,
    isExpense: false,
  },
  {
    name: "Others",
    slug: "others",
    description: "Miscellaneous or uncategorized transactions",
    isSystem: true,
    isExpense: true,
  },
];

const SYSTEM_RULES = [
  // Income (CREDIT only — explicit salary/interest/dividend evidence; never transfers/refunds)
  { slug: "income", pattern: "SALARY", matchType: "CONTAINS", fieldTarget: "description", direction: "CREDIT", priority: 90, confidence: 0.92, description: "Explicit salary credit" },
  { slug: "income", pattern: "PAYROLL", matchType: "CONTAINS", fieldTarget: "description", direction: "CREDIT", priority: 90, confidence: 0.92, description: "Explicit payroll credit" },
  { slug: "income", pattern: "DIVIDEND", matchType: "CONTAINS", fieldTarget: "description", direction: "CREDIT", priority: 90, confidence: 0.90, description: "Dividend income credit" },
  { slug: "income", pattern: "INTEREST CREDIT", matchType: "CONTAINS", fieldTarget: "description", direction: "CREDIT", priority: 90, confidence: 0.90, description: "Interest earned credit" },
  { slug: "income", pattern: "INT.PD", matchType: "CONTAINS", fieldTarget: "description", direction: "CREDIT", priority: 95, confidence: 0.85, description: "Bank interest paid credit" },

  // Food & Dining
  { slug: "food-and-dining", pattern: "swiggy", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.94 },
  { slug: "food-and-dining", pattern: "zomato", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.94 },
  { slug: "food-and-dining", pattern: "starbucks", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "food-and-dining", pattern: "cafe coffee day", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "food-and-dining", pattern: "blinkit", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "food-and-dining", pattern: "zepto", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "food-and-dining", pattern: "dominos", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 110, confidence: 0.88 },
  { slug: "food-and-dining", pattern: "RESTAURANT", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 150, confidence: 0.80 },

  // Travel & Transportation
  { slug: "travel-and-transportation", pattern: "uber", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.94 },
  { slug: "travel-and-transportation", pattern: "ola", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "travel-and-transportation", pattern: "irctc", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 100, confidence: 0.94 },
  { slug: "travel-and-transportation", pattern: "indigo", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "travel-and-transportation", pattern: "fastag", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "travel-and-transportation", pattern: "makemytrip", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 105, confidence: 0.90 },

  // Shopping
  { slug: "shopping", pattern: "amazon", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "shopping", pattern: "flipkart", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "shopping", pattern: "myntra", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "shopping", pattern: "ikea", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },

  // Subscriptions
  { slug: "subscriptions", pattern: "netflix", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.95 },
  { slug: "subscriptions", pattern: "spotify", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.95 },
  { slug: "subscriptions", pattern: "github", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "subscriptions", pattern: "youtube premium", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 100, confidence: 0.92 },

  // Entertainment
  { slug: "entertainment", pattern: "bookmyshow", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "entertainment", pattern: "pvr", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },

  // Utilities & Bills
  { slug: "utilities-and-bills", pattern: "airtel", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "utilities-and-bills", pattern: "jio", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },
  { slug: "utilities-and-bills", pattern: "ELECTRICITY", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 120, confidence: 0.88 },
  { slug: "utilities-and-bills", pattern: "BESCOM", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 110, confidence: 0.90 },

  // Healthcare
  { slug: "healthcare", pattern: "apollo pharmacy", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "healthcare", pattern: "pharmeasy", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 100, confidence: 0.92 },
  { slug: "healthcare", pattern: "1mg", matchType: "EXACT", fieldTarget: "merchant", direction: "DEBIT", priority: 105, confidence: 0.90 },

  // Rent & Housing
  { slug: "rent-and-housing", pattern: "nobroker", matchType: "CONTAINS", fieldTarget: "both", direction: "DEBIT", priority: 100, confidence: 0.90 },
  { slug: "rent-and-housing", pattern: "HOUSE RENT", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 110, confidence: 0.90 },
  { slug: "rent-and-housing", pattern: "SOCIETY MAINTENANCE", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 110, confidence: 0.90 },

  // Financial Charges
  { slug: "financial-charges", pattern: "ANNUAL FEE", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 95, confidence: 0.92 },
  { slug: "financial-charges", pattern: "LATE FEE", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 95, confidence: 0.92 },
  { slug: "financial-charges", pattern: "FOREX MARKUP", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 95, confidence: 0.92 },
  { slug: "financial-charges", pattern: "BANK CHARGE", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 105, confidence: 0.88 },
  { slug: "financial-charges", pattern: "ATM SURCHARGE", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 100, confidence: 0.90 },

  // Cash Withdrawals
  { slug: "cash-withdrawals", pattern: "ATM WITHDRAWAL", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 95, confidence: 0.94 },
  { slug: "cash-withdrawals", pattern: "ATM WDL", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 95, confidence: 0.94 },
  { slug: "cash-withdrawals", pattern: "CASH WITHDRAWAL", matchType: "CONTAINS", fieldTarget: "description", direction: "DEBIT", priority: 95, confidence: 0.92 },

  // Transfers
  { slug: "transfers", pattern: "SELF TRANSFER", matchType: "CONTAINS", fieldTarget: "description", direction: null, priority: 95, confidence: 0.92 },
  { slug: "transfers", pattern: "CREDIT CARD PAYMENT", matchType: "CONTAINS", fieldTarget: "description", direction: null, priority: 95, confidence: 0.92 },
  { slug: "transfers", pattern: "CC BILL PAYMENT", matchType: "CONTAINS", fieldTarget: "description", direction: null, priority: 95, confidence: 0.92 },
];

async function seedCategoriesAndRules() {
  const categoryBySlug = new Map();
  let upsertedCategories = 0;

  for (const category of DEFAULT_CATEGORIES) {
    const existingCategory = await prisma.category.findFirst({
      where: { userId: null, slug: category.slug },
    });
    const saved = existingCategory
      ? await prisma.category.update({
          where: { id: existingCategory.id },
          data: {
            name: category.name,
            description: category.description,
            isSystem: category.isSystem,
            isExpense: category.isExpense,
          },
        })
      : await prisma.category.create({
          data: {
            ...category,
            userId: null,
          },
        });
    categoryBySlug.set(category.slug, saved);
    upsertedCategories += 1;
  }

  let upsertedRules = 0;
  for (const rule of SYSTEM_RULES) {
    const category = categoryBySlug.get(rule.slug);
    if (!category) continue;
    const existingRule = await prisma.categorizationRule.findFirst({
      where: {
        userId: null,
        pattern: rule.pattern,
        matchType: rule.matchType,
        categoryId: category.id,
      },
    });
    if (existingRule) {
      await prisma.categorizationRule.update({
        where: { id: existingRule.id },
        data: {
          fieldTarget: rule.fieldTarget,
          direction: rule.direction,
          priority: rule.priority,
          confidence: rule.confidence,
          description: rule.description || null,
          source: "SYSTEM",
          isActive: true,
        },
      });
    } else {
      await prisma.categorizationRule.create({
        data: {
          userId: null,
          categoryId: category.id,
          pattern: rule.pattern,
          matchType: rule.matchType,
          fieldTarget: rule.fieldTarget,
          direction: rule.direction,
          priority: rule.priority,
          confidence: rule.confidence,
          description: rule.description || null,
          source: "SYSTEM",
          isActive: true,
        },
      });
    }
    upsertedRules += 1;
  }

  console.log(
    `Seeded ${upsertedCategories} system categories and ${upsertedRules} system categorization rules (idempotent).`
  );
}

seedCategoriesAndRules()
  .catch((error) => {
    console.error("Error seeding categories and rules:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDatabase();
  });
