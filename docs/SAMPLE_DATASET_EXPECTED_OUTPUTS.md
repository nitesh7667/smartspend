# SmartSpend Sample Dataset & Verified Outputs

This document pairs the 4 synthetic financial statements in [sample-data/](../sample-data/) with the **actual outputs measured** by running the full API pipeline via [scripts/import-sample-dataset.mjs](../scripts/import-sample-dataset.mjs) against a clean, migrated, seeded PostgreSQL 18 database (`smartspend_sample_verify`).

> All account numbers, entities, UTRs, and amounts are 100% synthetic. No personal or production records are present.

---

## 1. Synthetic Dataset Inventory (169 Raw Rows / 155 Normalized Transactions)

| File | Format | Account Assigned | StatementType (Detected) | Designed Scenarios |
| --- | --- | --- | --- | --- |
| `01_horizon_bank_checking.csv` | CSV (UTF-8 BOM) | `Horizon National Checking` (`BANK_ACCOUNT`, `XX4410`, `INR`) | `BANK_STATEMENT` (`bank_csv_split_debit_credit`) | 3x monthly salaries, recurring bills/groceries/dining/rent/ATM/fees, UTF-8 accents (`CAFÉ LUMIÈRE`), quoted commas, uncategorized credit (`CLIENT REIMBURSEMENT STUDIO ALPHA`), 2x NEFT transfer debits, 2x CC bill payment debits, 1 full refund pair (`FLIPKART` ₹4,999), 1 cross-month partial refund (`URBAN ATTIRE` ₹6,000 Jan -> ₹1,800 Feb), 1 duplicate candidate (`UPI/BLUE BOTTLE COFFEE` ₹680), 1 missing-date CSV error row (`PARKING LOT MUNICIPAL FEE` ₹320), banner + footer summary |
| `02_aurora_credit_card.xlsx` | XLSX (2 Sheets) | `Aurora Platinum Card` (`CREDIT_CARD`, `XX9102`, `null` currency) | `CREDIT_CARD_STATEMENT` (`credit_card_xlsx_amount_with_direction`) | Sheet 1 (`INR_Card_Transactions`): INR card expenses, 2x CC bill payment credits (₹18,500 & ₹22,400), 1 card full refund (`AIRPORT LOUNGE ACCESS` ₹2,500). Sheet 2 (`Foreign_Travel_USD`): 9 USD debits + 1 USD partial refund ($25 on $150 Duty Free) |
| `03_nova_wallet_export.pdf` | PDF (2 Pages, Text-based) | `NovaPay Digital Wallet` (`WALLET`, `NP-WALLET`, `INR`) | `BANK_STATEMENT` (`bank_pdf_split_debit_credit`) | Multi-page PDF text-table wallet topup, cashback promo credit (`PROMO REWARD CREDIT` ₹150), food/transit expenses |
| `04_savings_account.csv` | CSV | `Horizon National Savings` (`BANK_ACCOUNT`, `XX8820`, `INR`) | `BANK_STATEMENT` (`bank_csv_split_debit_credit`) | 2x NEFT transfer credits matching Checking (`UTR20260110TR1` ₹25,000, `UTR20260210TR2` ₹20,000), interest credits (`Income` rule), SIP/utility debits, miscellaneous uncategorized deposit (`₹1,250`), 1 ambiguous slash-date row (`04/05/2026` ₹295) triggering `PENDING` review |

---

## 2. Actual Verified Extraction, Normalization, Categorization & Commit Counts

*(Measured on Pass 1 against a fresh migrated & seeded PostgreSQL database; Pass 2 confirmed idempotency with `0` duplicate registrations and identical totals.)*

| File | Extraction (`total / parsed / skipped / err`) | Normalized | Commit Result |
| --- | --- | --- | --- |
| `01_horizon_bank_checking.csv` | `81 / 77 / 3 / 1` (`COMPLETED_WITH_WARNINGS`) | `77` (`STAGING=77, PENDING=0`) | `APPROVED=77` (1 unnormalized parser `ERROR`: intentional missing-date `PARKING LOT MUNICIPAL FEE` preserved in `RawExtractedRow`) |
| `02_aurora_credit_card.xlsx` | `52 / 48 / 3 / 1` (`COMPLETED_WITH_WARNINGS`) | `48` (`STAGING=48, PENDING=0`) | `APPROVED=48` (1 trailing summary text row `"Total Summary"` flagged `ERROR` in parser; all 48 valid txns normalized) |
| `03_nova_wallet_export.pdf` | `19 / 16 / 2 / 1` (`COMPLETED_WITH_WARNINGS`) | `16` (`STAGING=16, PENDING=0`) | `APPROVED=16` (1 trailing footer `"End of NovaPay Wallet Statement"` flagged `ERROR`; all 16 wallet rows normalized) |
| `04_savings_account.csv` | `17 / 14 / 2 / 1` (`COMPLETED_WITH_WARNINGS`) | `14` (`STAGING=13, PENDING=1`) | `APPROVED=13`, `PENDING=1` (`04/05/2026` ambiguous slash date for ₹295.00 kept in `PENDING` review) |
| **Total** | **`169 raw / 155 parsed / 10 skipped / 4 errors`** | **`155 transactions`** | **`154 APPROVED`, `1 PENDING`** |

---

## 3. Actual Verified Reconciliation Outcomes

**Auto-Confirmed Matches (`6` total — `CONFIRMED`):**
1. **`TRANSFER` (₹25,000.00 INR):** `NEFT TRANSFER TO OWN SAVINGS XX8820` -> `NEFT CREDIT FROM CHECKING XX4410` (both legs excluded; counted once in `excludedTransferTotal`).
2. **`TRANSFER` (₹20,000.00 INR):** `NEFT TRANSFER TO OWN SAVINGS XX8820` -> `NEFT CREDIT FROM CHECKING XX4410`.
3. **`BILL_PAYMENT` (₹18,500.00 INR):** `CREDIT CARD PAYMENT AURORA CARD XX9102` -> `PAYMENT RECEIVED THANK YOU - AURORA XX9102`.
4. **`BILL_PAYMENT` (₹22,400.00 INR):** `CREDIT CARD PAYMENT AURORA CARD XX9102` -> `PAYMENT RECEIVED THANK YOU - AURORA XX9102`.
5. **`REFUND` (₹4,999.00 INR):** `FLIPKART ELECTRONICS HEADSET` -> `REFUND FLIPKART ELECTRONICS HEADSET` (full refund debit excluded from expense; refund credit excluded from income).
6. **`REFUND` (₹2,500.00 INR):** `AIRPORT LOUNGE ACCESS` -> `REFUND AIRPORT LOUNGE ACCESS`.

**Suggested Matches Awaiting Manual Review (`3` total — `SUGGESTED`):**
1. **`DUPLICATE` (₹680.00 INR, confidence `0.80`):** Intra-statement `UPI/BLUE BOTTLE COFFEE` pair in Checking CSV (one with `UTR60307BBC01`, one blank reference).
2. **`REFUND` (₹1,800.00 INR, confidence `0.85`):** Cross-month partial refund (`URBAN ATTIRE STORE PURCHASE` Jan ₹6,000.00 -> `PARTIAL REFUND URBAN ATTIRE STORE` Feb ₹1,800.00).
3. **`REFUND` ($25.00 USD, confidence `0.85`):** Partial refund (`SINGAPORE AIRPORT DUTY FREE` $150.00 -> `PARTIAL REFUND` $25.00).

> **Note on `cash_month` vs `purchase_month` before vs after manual confirmation:** Because the two partial refunds cap at `0.85` (`SUGGESTED`), `cash_month` and `purchase_month` return identical totals immediately after import (`partialRefundOffset = 0.00`) until a reviewer confirms those partial refund matches in `/reconciliation`.

---

## 4. Actual Verified Analytics Metrics (`reviewScope=approved`, `refundMode=cash_month`)

### Per-Currency Summary Totals (Strict Currency Isolation)

| Metric | `INR` (144 Approved Txns) | `USD` (10 Approved Txns) |
| --- | --- | --- |
| `totalIncome` | `361,935.00` | `0.00` |
| `otherCashInflows` | `12,700.00` (`5` credits) | `25.00` (`1` credit) |
| `unclassifiedCredits` | `12,700.00` (`5` credits) | `25.00` (`1` credit) |
| `grossExpense` | `261,500.50` | `327.25` |
| `partialRefundOffset` | `0.00` | `0.00` |
| `totalExpense` | `261,500.50` | `327.25` |
| `cashOutflow` | `268,999.50` | `327.25` |
| `refundInflows` | `7,499.00` | `0.00` |
| **`netCashFlow`** | **`113,134.50`** | **`-302.25`** |

### Excluded Breakdown (`INR`)
- `excludedDuplicateTotal`: `0.00` (until the `SUGGESTED` ₹680 duplicate is confirmed)
- `excludedTransferTotal`: `45,000.00` (once-counted sum of ₹25,000 + ₹20,000 pairs)
- `excludedBillPaymentTotal`: `40,900.00` (₹18,500 + ₹22,400)
- `excludedFullRefundDebitTotal`: `7,499.00` (₹4,999 + ₹2,500)

### Monthly Trends Verified (`cash_month`, Approved)
- **2026-01 (`INR`, 47 txns):** Income `120,610.00`, Other Inflows `9,500.00`, Cash Outflow `89,518.50`, Refund Inflows `2,500.00`, Net Cash Flow **`43,091.50`**
- **2026-02 (`INR`, 46 txns):** Income `120,645.00`, Other Inflows `1,800.00`, Cash Outflow `86,610.50`, Refund Inflows `4,999.00`, Net Cash Flow **`40,833.50`**
- **2026-02 (`USD`, 5 txns):** Other Inflows `25.00`, Cash Outflow `222.25`, Net Cash Flow **`-197.25`**
- **2026-03 (`INR`, 51 txns):** Income `120,680.00`, Other Inflows `1,400.00`, Cash Outflow `92,870.50`, Net Cash Flow **`29,209.50`**
- **2026-03 (`USD`, 5 txns):** Cash Outflow `105.00`, Net Cash Flow **`-105.00`**

### Category Spend Breakdown Verified (`INR` + `USD`, Approved)
- **INR:** `Others` (`87,738.00` / 49 txns), `Rent & Housing` (`84,000.00` / 3), `Shopping` (`19,418.00` / 7), `Travel & Transportation` (`16,175.00` / 10), `Cash Withdrawals` (`15,000.00` / 3), `Food & Dining` (`14,461.50` / 22), `Utilities & Bills` (`11,145.00` / 8), `Entertainment` (`6,530.00` / 7), `Healthcare` (`4,580.00` / 5), `Subscriptions` (`2,453.00` / 7).
- **USD:** `Others` (`317.25` / 8 txns), `Subscriptions` (`10.00` / 1 txn — GitHub Pro).

### Exports Verified
- `GET /api/transactions/export?format=csv` -> `155` rows (`X-Export-Row-Count: 155`)
- `GET /api/transactions/export?format=xlsx` -> `155` rows (`X-Export-Row-Count: 155`)
