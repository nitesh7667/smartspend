# SmartSpend — Deterministic Statement & Expense Intelligence

SmartSpend is a full-stack financial statement ingestion, reconciliation, and expense-analytics platform built with **Node.js 24 (ES Modules)**, **Express 5**, **PostgreSQL 18**, **Prisma 7**, and **React + Vite**.

All extraction, normalization, categorization, reconciliation, and monetary aggregation run **deterministically without AI/LLM financial inference**, using `Prisma.Decimal(18, 4)` arithmetic, strict per-currency separation, and append-only audit trails.

---

## Key Capabilities

- **Multi-Format Ingestion:** Supports **CSV** (UTF-8 BOM, quoted multiline cells), **Excel (`.xls` / `.xlsx`)** (multi-sheet with raw cell value extraction & `yauzl` ZIP-bomb inspection), and **text-based PDF** (`pdfjs-dist` layout clustering, `/Rotate` support, scanned/encrypted rejection).
- **Safe Normalization & Staging:** Infers document date convention (`DD/MM/YYYY` vs `MM/DD/YYYY`), isolates ambiguous/missing dates or missing currencies into `PENDING` review rather than silently guessing, and enforces a `STAGING -> APPROVED` commit gate.
- **Deterministic Categorization & Rule Learning:** 6-level deterministic rule precedence (`CUSTOM` / `USER_LEARNED` before `SYSTEM`, `priority`, specificity `EXACT > STARTS_WITH > CONTAINS > REGEX`, pattern length, `createdAt`, `id`), ReDoS guard, manual category lock (`isCategoryManual`), and `CategorizationAuditLog`.
- **Cross-Statement Reconciliation Engine:** Detects and resolves **Duplicates**, **Cross-Account Internal Transfers** (requiring distinct non-null `accountId`s for automatic confirmation), **Credit Card Bill Payments**, and **Full / Partial Refunds** (with aggregate allocation caps, fresh-transaction retry on lock-set expansion, and ascending `FOR UPDATE` locking).
- **Reconciliation-Aware Analytics & Formula-Safe Exports:** Multi-currency isolated dashboards supporting `cash_month` vs `purchase_month` attribution, `reviewScope` switching, once-counted transfer exclusion metrics, and exact-Decimal CSV / XLSX exports with spreadsheet formula-injection neutralization.

---

## Tech Stack

| Layer | Technology |
| --- | --- |
| **Runtime** | Node.js `24.x` (`"type": "module"`) |
| **Backend API** | Express `5.3.0`, Zod `4.6.7`, Multer `2.5.0` |
| **Database & ORM** | PostgreSQL `18`, Prisma `7.10.1` (`@prisma/adapter-pg`, `pg`) |
| **Parsers & Export** | `csv-parse`, SheetJS (`xlsx`), `yauzl`, `pdfjs-dist` |
| **Frontend UI** | React `18`, Vite `6`, React Router `6`, Recharts `2`, `lucide-react` |

---

## Repository Structure

```text
smartspend/
├── .gitignore
├── README.md
├── backend/
│   ├── .env.example
│   ├── index.js
│   ├── package.json
│   ├── prisma7.config.ts
│   ├── prisma/
│   │   ├── migrations/        # 6 forward-only SQL migrations
│   │   ├── schema.prisma      # 12 models, 14 enums
│   │   └── seed.js            # 13 system categories + 50 system rules
│   ├── src/                   # Express app, routes, controllers, services, parsers, utils
│   ├── tests/                 # Node test runner suites (13 files, 110 tests)
│   └── uploads/               # Runtime upload staging (.gitignored except .gitkeep)
├── frontend/
│   ├── index.html
│   ├── package.json
│   ├── vite.config.js         # Proxies /api -> http://localhost:5000 (configurable via API_PROXY_TARGET)
│   ├── src/                   # API client, auth extension stub, 7 pages & components
│   └── tests/                 # Formatter & API client unit tests
├── sample-data/               # 4 correlated synthetic statement files (157 rows)
├── scripts/
│   └── import-sample-dataset.mjs  # Safe, repeatable API-driven reviewer import workflow
└── docs/
    ├── ARCHITECTURE.md
    ├── DATABASE_SCHEMA.md
    ├── API_REFERENCE.md
    ├── PIPELINE_SPECIFICATION.md
    ├── SAMPLE_DATASET_EXPECTED_OUTPUTS.md
    └── SUBMISSION_AND_DEMO.md
```

---

## Windows 11 / PowerShell Setup Guide

### Prerequisites

- **Node.js `24.12.0+`** (with npm)
- **PostgreSQL `18.x`** running locally on port `5432`
- **PowerShell 5.1+** (commands below use `;` rather than `&&` for PowerShell 5.1 compatibility)

### 1. Create Database & Configure Environment

Create an empty PostgreSQL database (for example, `smartSpend`), then configure `backend\.env`:

```powershell
cd c:\Users\nites\Desktop\smartSpend\smartspend\backend
Copy-Item .env.example .env
```

Edit `backend\.env` and set `DATABASE_URL` to your PostgreSQL credentials:

```env
DATABASE_URL="postgresql://postgres:<your_password>@localhost:5432/smartSpend?schema=public"
```

### 2. Install Dependencies, Generate Prisma Client, Migrate & Seed

```powershell
# Backend setup
cd c:\Users\nites\Desktop\smartSpend\smartspend\backend
npm install
npx prisma generate
npx prisma migrate deploy
node prisma/seed.js

# Frontend setup
cd c:\Users\nites\Desktop\smartSpend\smartspend\frontend
npm install
```

### 3. Run the Application (Two Terminals)

**Terminal 1 — Backend API (`http://localhost:5000`):**

```powershell
cd c:\Users\nites\Desktop\smartSpend\smartspend\backend
npm start
```

**Terminal 2 — Frontend UI (`http://localhost:5173`):**

```powershell
cd c:\Users\nites\Desktop\smartSpend\smartspend\frontend
npm run dev
```

Open `http://localhost:5173` in your browser. By default (when `VITE_API_BASE_URL` is unset), Vite proxies `/api/*` requests to `http://localhost:5000` (override with `$env:API_PROXY_TARGET` if running the backend on another port).

### Connecting Local or Vercel Frontend to the Render Backend

1. **Frontend (`frontend/.env.local` for local dev, or Vercel project env vars):**
   Set `VITE_API_BASE_URL` to the backend origin without a trailing `/api`:
   ```env
   VITE_API_BASE_URL=https://smartspend-1-3i4t.onrender.com
   ```
2. **Backend Render environment variables:**
   - **`CORS_ORIGINS`**: Must list exact allowed origins (no `*` wildcard) with credentials enabled — include `http://localhost:5173` for local frontend testing, and **also add your future Vercel frontend origin** (e.g., `http://localhost:5173,https://your-app.vercel.app`) once deployed.
   - **`COOKIE_SAME_SITE`**: Set `COOKIE_SAME_SITE=none` on Render so cross-origin `smartspend_refresh` HttpOnly cookies work over HTTPS (enforces `Secure=true`; local HTTP development defaults to `COOKIE_SAME_SITE=lax`).

---

## Importing the Synthetic Sample Dataset

With the backend running (`npm start`), run the repeatable reviewer script from the repository root:

```powershell
cd c:\Users\nites\Desktop\smartSpend\smartspend
node scripts/import-sample-dataset.mjs
```

- Uses the live REST pipeline (`Upload -> Extract -> Normalize -> Account Assignment -> Categorize -> Commit -> Reconcile -> Analytics -> Export`).
- **Non-destructive:** Does not truncate or reset existing data and handles repeated runs idempotently via SHA-256 duplicate detection.
- Writes exported reports to `sample-data\generated-exports\sample-transactions.csv` and `sample-transactions.xlsx`.
- See [docs/SAMPLE_DATASET_EXPECTED_OUTPUTS.md](docs/SAMPLE_DATASET_EXPECTED_OUTPUTS.md) for verified counts and financial totals.

---

## Verification Commands

```powershell
# Backend full serial integration & unit suite (110 tests)
cd c:\Users\nites\Desktop\smartSpend\smartspend\backend
npm test

# Prisma schema & migration status check
npx prisma validate
npx prisma migrate status

# Frontend unit tests & production bundle
cd c:\Users\nites\Desktop\smartSpend\smartspend\frontend
npm test
npm run build
```

---

## Documentation Index

- [System Architecture](docs/ARCHITECTURE.md)
- [Database Schema & ER Diagram](docs/DATABASE_SCHEMA.md)
- [REST API Reference](docs/API_REFERENCE.md)
- [Deterministic Pipeline Specification](docs/PIPELINE_SPECIFICATION.md)
- [Sample Dataset & Verified Outputs](docs/SAMPLE_DATASET_EXPECTED_OUTPUTS.md)
- [Submission Checklist & Demo Plan](docs/SUBMISSION_AND_DEMO.md)
