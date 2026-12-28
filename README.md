# QuizForge AI

[![CI](https://github.com/hamed-vasheghani/QuizForge-AI/actions/workflows/ci.yml/badge.svg)](https://github.com/hamed-vasheghani/QuizForge-AI/actions/workflows/ci.yml)

**QuizForge AI is a deployed full-stack study platform that turns PDF notes into source-grounded practice quizzes, tracks performance over time, and generates targeted practice from a learner's weak areas.**

[Production](https://quizfromnotes.com) · [Backend API](https://api.quizfromnotes.com) · [API health](https://api.quizfromnotes.com/api/health) · [Windows preview](desktop/README.md)

> The production application supports the full learner workflow: sign in → upload PDF → process text → generate quiz → answer → score → save → history/analytics → weak-area practice.

---

## Why this project

QuizForge AI started as a PDF-to-quiz application and grew into a production-oriented full-stack project. It demonstrates authentication, structured AI output, deterministic validation and grading, persistent user history, mastery analytics, Redis-backed caching and rate limiting, automated browser/integration testing, observability, Docker development, and cloud deployment.

### Engineering highlights

- **Grounded AI generation** — questions, answers, explanations, and source pages must be supported by the uploaded PDF.
- **Bounded large-document retrieval** — full extracted PDFs remain cached for source access while generation selects a deterministic page-grounded context within the AI input budget.
- **Selective OCR fallback** — selectable-text PDFs keep the fast PyMuPDF path, while sparse raster/image pages can be OCR'd with Tesseract before quiz generation.
- **Structured validation** — FastAPI/Pydantic schemas and deterministic validators reject malformed generated quizzes and grading rubrics before they reach the browser.
- **Stable document identity** — SHA-256 document identity keeps history associated with the same PDF even when a file is renamed.
- **Adaptive practice** — saved attempts are analyzed by question type and source page to create new weak-area quizzes rather than simply repeating missed questions.
- **Production caching** — Redis caches extracted document data and eligible generated quizzes and supports source-page retrieval without repeatedly loading full processed documents.
- **Distributed coordination** — Redis also backs per-user rate limiting, generation single-flight locking, and operational metrics, with safe process-local fallbacks where designed.
- **Automated quality gates** — pytest, frontend coverage thresholds, StrykerJS mutation testing, lint/build checks, Playwright + axe browser tests, real local-stack integration, deterministic performance budgets, API-contract drift checks, database migration verification, security audits, and post-deploy production verification run through GitHub Actions.
- **Privacy-conscious observability** — structured logs and performance metrics avoid PDF text, bearer tokens, user IDs, Redis keys, raw provider errors, and default IP-bearing Uvicorn access logs.

---

## Product flow

1. **Sign in** through AWS Cognito.
2. **Upload a PDF** and extract selectable text with PyMuPDF, using Tesseract OCR only for sparse raster/image pages when needed.
3. **Configure a quiz** with 5, 10, or 15 questions, difficulty, and question type.
4. **Generate** a source-grounded quiz through FastAPI and OpenAI or use Local AI on a compatible Windows preview.
5. **Answer and review** multiple-choice, true/false, and short-answer questions with explanations and source-page references.
6. **Save results** through the API to PostgreSQL.
7. **Analyze progress** using quiz history, score trends, mastery tracking, weak question types, and weak source pages.
8. **Practice weak areas** with a new targeted quiz focused on recent mistakes without repeating the original missed questions.

---

## Screenshots

### Upload, process, and configure

![QuizForge PDF upload, processing, and quiz settings](docs/screenshots/upload-and-settings.png)

### Answer review and explanations

![QuizForge answer review with explanations](docs/screenshots/generated-quiz.png)

> The website contains the current history/mastery analytics and targeted weak-area practice UI. Older screenshots of those views were intentionally removed so the portfolio does not show stale production screens.

---

## Features

### Quiz generation

- PDF upload and selectable-text extraction
- English Tesseract OCR fallback for sparse scanned/image-based raster pages
- Clear rejection when a scan remains unreadable after OCR
- Bounded context retrieval for large text PDFs while preserving original source-page numbers
- 5, 10, or 15 questions
- Easy, Medium, and Hard difficulty
- Multiple Choice, True / False, Short Answer, or Mixed modes
- AI-generated explanations
- Source-page references and authenticated **View Source** retrieval
- Prompt-injection-resistant instructions that treat PDF content as untrusted study material rather than instructions
- Deterministic validation and one regeneration attempt when AI output violates the quiz/grading contract
- Processed-document reuse so later generations can reference a user-scoped document SHA instead of retransmitting the PDF bytes
- Generate New Quiz cache bypass while still reusing safe processed-document work

### Quiz experience

- Question navigator
- Unanswered-question detection
- Overall score and per-type score breakdown
- Retry Incorrect
- Generate New Quiz
- Deterministic short-answer grading with concept, exact, and numeric modes
- Compatible numeric-unit conversion for common mass, length, volume, time, percentage, and temperature answers
- Optional conservative AI review for borderline short-answer paraphrases
- Lazy source-page retrieval with bounded frontend caching

### Personalized learning

- Persistent quiz history
- Stable PDF identity across renamed copies
- Lazy-loaded history
- Cursor-based history pagination
- Performance analytics
- Recent score trends
- Weak question-type detection
- Weak source-page detection
- Targeted weak-area practice
- Avoidance of previously missed question text when generating follow-up practice
- Mastery tracking based on repeated recent evidence rather than a single high score

### Authentication and account flows

- Sign up and sign in
- Email confirmation
- Sign out
- Forgot password
- Password recovery/reset
- Cognito access tokens for protected backend requests
- Automatic session refresh/retry for expired frontend API requests

---

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React, TypeScript, Vite, HTML/CSS |
| Backend | Python, FastAPI, Pydantic, HTTPX |
| PDF processing | PyMuPDF + Tesseract OCR |
| AI | OpenAI structured responses, optional Qwen on Windows |
| Database | PostgreSQL |
| Authentication | AWS Cognito |
| Caching / rate limiting / coordination | Redis-compatible service |
| Hosting / TLS | AWS Lightsail + Caddy |
| Testing | pytest, Node test runner + coverage, StrykerJS, Playwright, axe |
| CI / DevOps | GitHub Actions, Docker, Docker Compose, Supabase CLI for local tests |

---

## Architecture

```mermaid
flowchart TD
    U["Browser or Windows app"] --> I["AWS Cognito"]
    U --> C["Caddy on Lightsail"]
    C --> F["React frontend"]
    C --> A["FastAPI"]
    A --> P["PostgreSQL"]
    A --> R["Redis-compatible cache"]
    A --> D["PyMuPDF and Tesseract"]
    A --> O["OpenAI"]
    U -->|Windows preview only| Q["Local Qwen"]
```

### Responsibility boundaries

- **React** owns the interface, deterministic client-side grading, quiz session state, saved-history views, analytics and weak-area selection.
- **Cognito** authenticates users. FastAPI verifies access tokens and enforces account ownership before granting access to protected data.
- **PostgreSQL** stores quiz history behind the API.
- **FastAPI** owns PDF processing, server secrets, request validation, cloud provider calls, quiz validation, rate limits and cache coordination.
- **PyMuPDF** extracts selectable text and page boundaries. Sparse pages containing raster images can fall back to **Tesseract OCR**; normal text pages avoid OCR cost.
- **Redis** provides document/quiz/source caches, per-user rate limits, generation single-flight locking, and operational metrics. Correctness paths degrade safely when Redis is unavailable according to the backend fallback design.
- **OpenAI** generates structured quiz data and performs conservative semantic review for selected borderline short answers. Provider output is not trusted merely because it parses.
- **Windows Local AI** uses a restricted desktop bridge for supported quizzes and targeted practice. Authentication and document processing still require online services.

### Main request paths

| Flow | Path |
| --- | --- |
| Sign in | Client → Cognito |
| Upload/process PDF | Browser → FastAPI → PyMuPDF / optional Tesseract OCR → Redis |
| Generate quiz | Cloud client → FastAPI → Redis / OpenAI |
| Verify protected request | FastAPI → Cognito token verification |
| Save/load history | Client → FastAPI → account-scoped PostgreSQL history |
| View cited source | Browser → FastAPI → user-scoped processed source cache |
| Weak-area practice | Analytics → Cloud AI or supported desktop Local AI → new grounded quiz |

---

## Redis caching, rate limiting, and coordination

Quiz generation can involve PDF extraction and an external AI request, so QuizForge separates reusable document work from generated-quiz caching.

- **Document cache** — reuses extracted/OCR-processed PDF pages for the same authenticated user/document.
- **Processed-document/source cache** — retains server-side page data so the browser can generate again using `document_sha256` and lazily fetch cited pages without resending full PDF bytes.
- **Quiz cache** — reuses an already generated quiz for an identical eligible request.
- **Single-flight lock** — prevents duplicate concurrent work for identical quiz-generation requests; explicit fresh-generation requests remain fresh while being serialized.
- **Rate limits** — quiz generation and semantic answer review use separate per-user policies.
- **Metrics** — Redis stores aggregate counters and bounded timing samples used by the authenticated admin metrics endpoint.

The local example sets these document and quiz cache lifetimes.

```text
Document cache: 86400 seconds (24 hours)
Quiz cache:      86400 seconds (24 hours)
```

Default quiz-generation rate limit:

```text
10 requests per 600 seconds
```

Redis failures do not silently disable security or fabricate cache success. Rate limiting falls back to process-local enforcement, while cache/processed-document paths follow their explicit safe-degradation behavior.

---

## Security and production engineering

QuizForge treats authentication, AI output, uploaded documents, external providers, persistent data, caches, and logs as separate trust boundaries.

| Area | Implementation |
| --- | --- |
| Authentication | Protected FastAPI routes require a Cognito access token in production. Invalid or expired sessions return `401`. Verification outages fail closed with a generic `503`. |
| Data isolation | The API scopes history to the authenticated account. Legacy Supabase tests also check row-level security and restricted browser privileges. |
| Secret handling | OpenAI and other server-only credentials remain in backend environment variables. Example environment files contain placeholders only. |
| CORS / browser boundary | Backend CORS uses an explicit environment-controlled allowlist and restricted methods/headers. |
| Security headers | Production responses are checked for anti-sniffing, referrer, framing, permissions, and transport-security headers. |
| PDF / request validation | Uploads must be PDFs, are capped at 15 MB, and are parsed by PyMuPDF. Sparse raster pages may use local Tesseract OCR. Quiz generation validates question settings, focus pages, weak-area inputs, processed-document identity, bounded context selection, and returned source-page grounding. |
| AI trust boundary | PDF text is treated as data, not instructions. OpenAI output must satisfy Pydantic schemas and deterministic structural/grading/source-page validation before reaching the client. |
| Abuse protection | Quiz generation and semantic answer review are independently rate-limited; distributed Redis enforcement has bounded in-memory fallback behavior. |
| Cache isolation | Cache/document identities are scoped by authenticated user plus document/request identity. |
| Admin surface | `/api/admin/metrics` requires both a valid session and membership in `ADMIN_USER_IDS`; access fails closed when the allowlist is absent. |
| Observability / privacy | Structured logs record operational metadata and timing data without request bodies, bearer tokens, PDF text, user IDs, Redis keys, or raw provider exception messages. OCR logs record counts/timing rather than recognized text. |

### Failure behavior

- **Token verification service unavailable** → protected requests fail closed with a generic `503`.
- **Redis rate-limit backend unavailable** → rate limiting falls back to in-memory enforcement.
- **Redis cache unavailable** → cache work degrades safely rather than returning fabricated hits.
- **OCR runtime unavailable** → scanned-PDF processing fails with a generic `503`; recognized text is not logged.
- **Scan remains unreadable after OCR** → the request is rejected with a clear `400` asking for a clearer scan or text-based PDF.
- **OpenAI/provider error** → the server logs only redacted operational metadata and returns a generic provider failure.
- **Malformed AI output** → deterministic validation rejects it; one regeneration attempt is allowed before returning an error.
- **Unexpected request failure** → structured observability records request ID, route, duration, and exception type without raw request/provider content.

### Production privacy hardening

The backend Docker image starts FastAPI with the following command.

```bash
uvicorn main:app --host 0.0.0.0 --port 8000 --no-access-log
```

The `--no-access-log` flag disables Uvicorn's default IP-bearing access log while QuizForge's own structured request middleware retains privacy-conscious operational fields. The Docker image also packages Tesseract and English language data so scanned-PDF OCR has the same runtime in CI and production.

---

## Testing and CI

QuizForge uses several verification layers. Workflows are **path-sensitive**: a pull request or push starts CI, while backend, frontend, browser, integration, security, migration, and mutation jobs run or intentionally skip according to the files changed. The stable **Required PR gate** accepts successful relevant CI jobs or intentional skips without requiring every leaf job individually.

| Layer | Workflow / job | What it protects |
| --- | --- | --- |
| Backend | **CI → Backend tests** | API behavior, auth enforcement, PDF/OCR validation, Redis behavior, metrics, AI review normalization, generated-quiz validation, deterministic performance budgets, API-contract drift, Docker build, real OCR container smoke |
| Frontend | **CI → Frontend checks** | domain logic tests, coverage thresholds, grading, numeric units, history consistency, fallback logic, document identity, analytics/mastery, pagination, lint and production build |
| Mutation quality | **Mutation testing → Frontend StrykerJS** | Whether frontend business-logic tests actually detect deliberate behavioral mutations rather than only executing covered lines |
| Browser | **CI → Playwright E2E** | authentication UI, upload/generate/score flows, source retrieval, history, weak-area practice, keyboard behavior, and automated axe WCAG A/AA scans |
| Real local stack | **Local stack integration** | Browser + local Supabase + FastAPI + Redis, authenticated backend boundary, RLS isolation, migrations, and document cache behavior |
| Database | **Database migrations** | Rebuilds local Supabase from zero and verifies schema/security reproducibility |
| Dependencies | **Security checks** | `pip-audit` and npm dependency audits on dependency changes plus scheduled/manual runs |
| Legacy public boundary | **Deployment smoke** | Read-only deployed Vercel/Render wiring, health, headers, CORS, and unauthenticated admin protection |
| Legacy authenticated boundary | **Authenticated deployment canary** | Deployed Vercel login + real Supabase browser session + protected Render token/CORS acceptance without PDF upload, OpenAI use, or quiz-history writes |

### Backend tests

The backend pytest suite covers API contracts, authentication requirements, PDF validation/extraction, OCR selection and failure behavior, stable document identity, Redis caching/rate limiting, processed-document/source caching, large-document retrieval, generation coordination, observability, admin metrics, answer review, and deterministic generated-quiz validation.

CI starts a disposable `redis:7-alpine` service through `TEST_REDIS_URL`, so real-Redis tests exercise actual protocol/TTL/locking behavior without touching production Redis. It also builds the production backend Docker image and runs `scripts/verify_ocr_runtime.py` inside that image, which creates an image-only PDF and verifies that the packaged Tesseract runtime recovers usable text.

The deterministic backend benchmark gates two network-free workloads:

```text
40-page PyMuPDF extraction p95 budget:            50 ms
100 × 15-question quiz-validation p95 budget:   120 ms
```

### Frontend logic checks

The frontend uses Node 22's built-in test runner. CI runs:

```bash
npm run test:coverage
npm run lint
npm run build
```

The source-only coverage gates are:

```text
Lines:     90%
Branches:  80%
Functions: 90%
```

Dependency auditing is owned by the separate **Security checks** workflow rather than duplicated in normal frontend CI.

### Mutation testing

QuizForge uses **StrykerJS** against the frontend's pure TypeScript business-logic modules. Stryker makes temporary code mutations and runs the existing frontend tests against them; a failing test kills the mutant, while a surviving mutant identifies behavior the current tests did not distinguish.

The permanent workflow is `.github/workflows/mutation-testing.yml`. It runs:

- manually through `workflow_dispatch`
- weekly on its schedule
- on pull requests that change the mutation setup or `frontend/src/lib/*.ts`

The Stryker configuration uses the existing `npm test` command, mutates the selected `src/lib` logic modules, and uploads HTML and JSON reports for individual mutant inspection. Its configured score bands are informational (`high: 80`, `low: 60`); there is currently no mutation-score `break` threshold, so the workflow is used to expose meaningful surviving mutants rather than encourage artificial tests solely to reach a number.

Run it locally with:

```bash
cd frontend
npm ci
npm run test:mutation
```

### Playwright E2E

The standard browser suite currently includes:

- `quizforge.spec.ts` — authentication UI, upload/process/generate, answering/scoring, explanations/source pages, save/history, weak-area practice, and invalid-login handling
- `short-answer-history.spec.ts` — short-answer grading/history persistence and document identity behavior
- `source-page-cache.spec.ts` — lazy source retrieval and frontend source-cache behavior
- `accessibility.spec.ts` — keyboard/semantic assertions plus axe scans of signed-out and authenticated UI states

Standard Playwright tests mock external services at the browser network layer so CI stays deterministic and does not spend OpenAI credits.

A separate integration Playwright configuration runs against local Supabase, FastAPI, and Redis for real cross-service verification. The legacy canary uses separate Playwright configuration and dedicated credentials.

### Deployment verification

Verify the approved Lightsail release and its actual checks on [protected main](https://github.com/hamed-vasheghani/QuizForge-AI/blob/main/README.md#current-architecture). Application CI alone cannot prove what is deployed.

The legacy `deployment-smoke.yml` checks Vercel assets, Render health, security headers, unauthenticated admin denial and CORS without signing in, uploading PDFs, writing data or calling OpenAI. Its historical automatic path waited 60 seconds after successful main CI, then triggered `authenticated-canary.yml` on success. Scheduled or manual smoke runs skipped that trigger. The canary used a dedicated Supabase session and an unavailable document to exercise protected requests without generating quizzes or changing history. These workflows do not verify Lightsail.

### Run the main checks locally

```bash
# Backend
cd backend
pip install -r requirements-dev.txt
python -m pytest -q
python scripts/benchmark_backend.py --check
python scripts/generate_api_contract.py --check

# Frontend
cd ../frontend
npm ci
npm run test:coverage
npm run lint
npm run build
npm run test:mutation

# Standard E2E (repository root)
npm ci --prefix e2e
npx --prefix e2e playwright install chromium
npm --prefix e2e test
```

To verify the same OCR runtime used by production:

```bash
cd backend
docker build -t quizforge-backend .
docker run --rm quizforge-backend python scripts/verify_ocr_runtime.py
```

See `.github/workflows/` and `e2e/README.md` for the complete CI and integration commands.

---

## Local development

### Prerequisites

- Git
- Python 3.11.16 (repository runtime baseline)
- Node.js 22+
- Redis, or Docker Desktop
- Supabase project for the legacy local configuration
- OpenAI API key
- Tesseract OCR with English language data **only if running the backend manually and testing scanned PDFs**; the Docker image installs it automatically

### Option 1 — Docker Compose

```bash
git clone --branch application/production https://github.com/hamed-vasheghani/QuizForge-AI.git
cd QuizForge-AI
```

Create local environment files from the committed examples:

```text
backend/.env.example  → backend/.env
frontend/.env.example → frontend/.env.local
```

Use development-only Supabase and OpenAI settings for this local stack.

```bash
docker compose up --build
```

Local services:

```text
Frontend  http://localhost:5173
Backend   http://localhost:8000
Redis     internal Docker service
```

Stop the stack with:

```bash
docker compose down
```

### Option 2 — Run services manually

Backend:

```bash
cd backend
python -m venv .venv
```

Windows PowerShell:

```powershell
.\.venv\Scripts\Activate.ps1
```

macOS/Linux:

```bash
source .venv/bin/activate
```

Install and run:

```bash
pip install -r requirements.txt
uvicorn main:app --reload
```

When Redis runs directly on the machine, use a URL such as:

```env
REDIS_URL=redis://127.0.0.1:6379/0
```

Frontend, in another terminal:

```bash
cd frontend
npm ci
npm run dev
```

---

## Environment variables

The committed `.env.example` files describe local development. Keep these legacy settings separate from production. The backend example includes the following values.

```env
OPENAI_API_KEY=your_openai_api_key
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_PUBLISHABLE_KEY=your_publishable_key
ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173

REDIS_URL=redis://redis:6379/0
QUIZ_RATE_LIMIT=10
QUIZ_RATE_WINDOW_SECONDS=600
ANSWER_REVIEW_RATE_LIMIT=20
ANSWER_REVIEW_RATE_WINDOW_SECONDS=600
QUIZ_CACHE_TTL_SECONDS=86400
QUIZ_CACHE_VERSION=v1
QUIZ_GENERATION_LOCK_TTL_SECONDS=120
QUIZ_GENERATION_WAIT_SECONDS=30
DOCUMENT_CACHE_TTL_SECONDS=86400
DOCUMENT_CACHE_MAX_BYTES=1500000
DOCUMENT_CACHE_VERSION=v2

LOG_LEVEL=INFO
```

Frontend configuration uses:

```env
VITE_SUPABASE_URL=
VITE_SUPABASE_PUBLISHABLE_KEY=
VITE_API_URL=http://127.0.0.1:8000
```

Never commit real secret values.

---

## Production deployment

AWS Lightsail serves the React frontend and FastAPI behind Caddy TLS. Production uses Cognito, PostgreSQL and Redis-compatible caching. Supabase remains available for bounded, non-persistent proof of ownership when linking pre-migration accounts. Keep production secrets outside the repository.

[Release promotion on main](https://github.com/hamed-vasheghani/QuizForge-AI/blob/main/.github/workflows/lightsail-release-promote.yml) requires separate authorization. Merging application code does not authorize deployment.

---

## Current limitations

- OCR currently targets English text on raster/image-based PDF pages. Low-quality scans, non-English scans, or pages composed only of vector graphics may remain unreadable.
- Password-protected PDFs remain unsupported.
- Large text PDFs are supported through a bounded 100,000-character generation context, so one quiz may sample only part of a document whose extracted text exceeds that budget.
- Cloud generation requires an external provider request on cache miss or bypass. Local generation has [separate readiness and mode limits](desktop/README.md#local-ai-on-windows).
- Processed-document/cache data is intentionally temporary and can expire, requiring the PDF to be processed again.

---

## Repository structure

```text
QuizForge-AI/
├── backend/              FastAPI API, PDF/OCR processing, Redis integration, tests
├── desktop/              Windows Electron shell, offline reader and Local AI
├── frontend/             React + TypeScript app, unit/coverage + Stryker mutation tests
├── e2e/                  Playwright mocked E2E, local-stack integration, deployed canary
├── docs/screenshots/     README product screenshots
├── scripts/              CI, verification and operations tooling
├── supabase/migrations/  Database/RLS migrations
├── supabase/tests/       Schema/security reproducibility checks
├── .github/workflows/    CI, integration, mutation, migration, security, smoke/canary workflows
├── docker-compose.yml    Local full-stack development
└── render.yaml           Legacy Render configuration
```

---

## Author

**Hamed Vasheghani Farahani**  
Computer Science student at Concordia University.

GitHub: https://github.com/hamed-vasheghani