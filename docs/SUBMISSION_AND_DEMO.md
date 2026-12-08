# GitHub Submission Checklist & Demo Recording Plan

## 1. Pre-Commit / Submission Hygiene Checklist

- [ ] **Environment & Secrets Hygiene:** Verify `.gitignore` excludes `backend/.env`, `node_modules/`, `backend/uploads/*`, `frontend/dist/`, and `sample-data/generated-exports/`. Confirm `backend/.env.example` contains placeholder credentials only.
- [ ] **Database Migrations & Seed State:** Run `npx prisma validate` and `npx prisma migrate status` inside `smartspend/backend` (`6` migrations applied, up to date). Keep `backend/uploads/` free of temporary test binaries (only `.gitkeep`).
- [ ] **Automated Test & Build Gates:**
  - Backend full serial suite: `cd backend; npm test` (`110/110` passing across `13` suites).
  - Frontend unit tests: `cd frontend; npm test` (`4/4` passing).
  - Frontend production bundle: `cd frontend; npm run build`.
- [ ] **Synthetic Sample Data:** Confirm `sample-data/` holds only synthetic files (`01_horizon_bank_checking.csv`, `02_aurora_credit_card.xlsx`, `03_nova_wallet_export.pdf`, `04_savings_account.csv`) with zero real PII/credentials.

---

## 2. Demo Recording Walkthrough Plan (~4–5 Minutes)

1. **Repository & Pipeline Overview (30s):**
   - Show clean startup of backend (`npm start` on `:5000`) and frontend (`npm run dev` on `:5173`), plus `/api/health` status in the sidebar footer.
2. **Accounts & Multi-Format Ingestion (60s):**
   - Show `/accounts` (`Horizon Checking`, `Aurora Platinum Card` with nullable currency, `NovaPay Wallet`, `Horizon Savings`).
   - Run `node scripts/import-sample-dataset.mjs` OR upload the 4 files in `/uploads` and walk through `Extract -> Normalize -> Categorize -> Commit`, opening the Statement Inspector modal (`Normalized Preview` & `Immutable Raw Rows`).
   - Demonstrate SHA-256 duplicate protection on re-upload.
3. **Reconciliation & Partial Refunds (60s):**
   - Open `/reconciliation`: show auto-confirmed `TRANSFER`, `BILL_PAYMENT`, and full `REFUND` matches, then confirm a `SUGGESTED` partial refund (`URBAN ATTIRE STORE` ₹1,800) and `SUGGESTED` duplicate (`UPI/BLUE BOTTLE COFFEE` ₹680).
4. **Analytics Dashboard & Attribution Modes (60s):**
   - Open `/dashboard`: highlight strict `INR` vs `USD` currency switcher (never merged!), `cash_month` vs `purchase_month` mode after partial refund confirmation, once-counted `Excluded Transfers (₹45,000.00)`, Recharts monthly trends & top categories, and `Calculation Rules` drawer.
5. **Transaction Tracker, Rule Learning, Review Queue & Exports (60s):**
   - Open `/review` to resolve the ambiguous slash-date `PENDING` row (`04/05/2026`, ₹295.00).
   - Open `/transactions`, inspect raw source + edit audit trail in `TransactionDrawer`, assign a category with `USER_LEARNED` rule creation, and download exact-Decimal CSV/XLSX exports.
