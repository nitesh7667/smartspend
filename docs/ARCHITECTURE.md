# SmartSpend System Architecture

SmartSpend uses a layered modular monolith written in Node.js ES Modules, separating HTTP validation, deterministic domain pipelines, atomic PostgreSQL concurrency control, and a React/Vite analytical UI.

## High-Level Component Architecture

```mermaid
flowchart TB
    subgraph Client["Frontend (smartspend-frontend · React 18 + Vite 6)"]
        UI["7 Pages: Dashboard, Uploads, Tracker, Reconciliation, Categories, Accounts, Review"]
        ApiClient["ESM API Client + Exact Decimal Formatter"]
        AuthHook["AuthExtensionContext (Non-intrusive single-workspace slot)"]
        UI --> AuthHook
        UI --> ApiClient
    end

    subgraph API["Backend API Layer (smartspend-backend · Express 5)"]
        Router["Routes: /api/health, /uploads, /statements, /accounts, /categories, /rules, /transactions, /reconciliation, /analytics"]
        Validate["Zod Request Validators (validate.middleware.js)"]
        UploadSec["Multer + FileSecurity (Ext, MIME, Magic Bytes, UTF-8, SHA-256)"]
        ErrMid["Central Error Middleware (AppError, Multer, Zod, Prisma)"]
        Router --> Validate
        Router --> UploadSec
        Router --> ErrMid
    end

    subgraph Pipeline["Deterministic Domain Services"]
        Extract["Extraction Service + Parsers (CSV, XLS/XLSX+yauzl, PDF pdfjs-dist)"]
        Norm["Normalization Service (Date Inference, Currency Gate, STAGING/PENDING)"]
        Cat["Categorization Engine (6-Level Rule Precedence, ReDoS Guard)"]
        Rec["Reconciliation Engine (Duplicate, Transfer, Bill Payment, Partial/Full Refund)"]
        Analytics["Analytics & Export Service (Prisma.Decimal Cash/Purchase Views, Formula-Safe CSV/XLSX)"]
    end

    subgraph Data["Persistence Layer"]
        Prisma["Prisma 7 Client (@prisma/adapter-pg)"]
        PG[("PostgreSQL 18")]
        Disk["backend/uploads/ (UUIDv4-named statement files)"]
        Prisma --> PG
    end

    ApiClient -- "HTTP /api/* (Vite Proxy :5173 -> :5000)" --> Router
    Validate --> Extract
    Validate --> Norm
    Validate --> Cat
    Validate --> Rec
    Validate --> Analytics
    UploadSec --> Disk
    Extract --> Disk
    Extract --> Prisma
    Norm --> Prisma
    Cat --> Prisma
    Rec --> Prisma
    Analytics --> Prisma
```

---

## Pipeline State Transitions & Lock Hierarchy

```mermaid
flowchart LR
    U["Upload (POST /api/uploads)"] --> |"Statement: PENDING"| E["Extract (POST /extract)"]
    E --> |"RawExtractedRow VALID / WARNING / ERROR / SKIPPED_SUMMARY"| N["Normalize (POST /normalize)"]
    N --> |"Clean rows -> STAGING; Missing/Ambiguous date or currency -> PENDING"| C["Categorize (POST /categorize)"]
    C --> |"Statement: PREVIEW_READY"| CM["Commit (POST /commit)"]
    CM --> |"STAGING -> APPROVED (PENDING stays PENDING)"| R["Reconcile (POST /reconciliation/run)"]
    R --> |"CONFIRMED excludes double-counted legs; SUGGESTED awaits review"| A["Analytics & Export (/api/analytics/*, /api/transactions/export)"]
```

### PostgreSQL Concurrency & Locking Design
- **Statement-scoped mutations** (`extract`, `normalize`, `commit`, `categorize`, `assign-statement`, `editTransactionDetails`): acquire row locks in deterministic **Statement -> Transaction** order (`SELECT ... FOR UPDATE`) and reject concurrent modifications when `Statement.status === "PROCESSING"`.
- **Cross-statement reconciliation mutations** (`runReconciliation`, `confirm`, `dismiss`, `unlink`, `createManualMatch`): execute inside an outer fresh-`prisma.$transaction` retry loop (maximum **3 attempts**) acquiring **Statement -> Transaction** locks strictly in ascending UUID order. If post-lock neighborhood discovery expands, the transaction aborts without writes and retries with the expanded lock set, returning `409 RECONCILIATION_CONCURRENCY_CONFLICT` if contention persists after 3 attempts.
- **Categorization hit-count deadlock guard:** `hitIncrements` rule IDs are sorted ascending before updating `CategorizationRule.hitCount`.
