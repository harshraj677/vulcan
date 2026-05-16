# JIGNASA — Student Portal | AI Execution Prompt

> **What this file is:** A production-grade prompt for Cursor / Claude Code / Copilot to build the Jignasa Student Portal systematically. Every section is a directive. Follow them in order. Do not skip sections. Do not improvise architecture — this document IS the architecture.

> **What already exists:** An admin panel (separate repo) handles question bank CRUD, test creation, test assignment, and institution management. This prompt builds the **student-facing web app** that consumes the shared backend API.

---

## 0. GROUND RULES (Read Before Writing Any Code)

```
1. NEVER generate more than one file at a time. Build incrementally.
2. NEVER skip tests. Write the test FIRST (TDD), then the implementation.
3. NEVER hardcode secrets, API URLs, or credentials. Use environment variables.
4. NEVER send correct answers to the client. All answer checking is server-side.
5. NEVER trust client-side timestamps. All timing is server-authoritative.
6. NEVER commit code you haven't read line by line.
7. Every Mongoose query MUST include { tenantId } filter. No exceptions.
8. Every Express route MUST use the full middleware chain: rateLimit → auth → tenant → role → validate.
9. PRs target `dev` branch. Squash merge only. Branch naming: feature/ISSUE-ID-description.
10. Conventional Commits: feat(scope): description, fix(scope): description, test(scope): description.
```

---

## 1. PROJECT STRUCTURE

```
jignasa-student/
├── client/                          # Next.js 14 frontend
│   ├── app/
│   │   ├── (auth)/                  # Auth pages (no sidebar layout)
│   │   │   ├── login/page.tsx
│   │   │   ├── signup/page.tsx
│   │   │   └── join/[inviteCode]/page.tsx
│   │   ├── (dashboard)/             # Dashboard pages (sidebar layout)
│   │   │   ├── layout.tsx           # AppShell with sidebar + bottom tabs
│   │   │   ├── dashboard/page.tsx   # Home dashboard
│   │   │   ├── tests/page.tsx       # My Tests (assigned list)
│   │   │   ├── results/page.tsx     # All past results
│   │   │   ├── practice/
│   │   │   │   ├── page.tsx         # Practice home
│   │   │   │   └── [topicId]/page.tsx
│   │   │   ├── analytics/page.tsx   # My Performance
│   │   │   ├── leaderboard/page.tsx
│   │   │   ├── badges/page.tsx
│   │   │   └── profile/
│   │   │       ├── page.tsx
│   │   │       ├── edit/page.tsx
│   │   │       └── certificates/page.tsx
│   │   ├── test/                    # Test-taking pages (NO sidebar, fullscreen)
│   │   │   └── [testId]/
│   │   │       ├── page.tsx         # Test info + "Begin Test" button
│   │   │       ├── attempt/
│   │   │       │   └── [attemptId]/page.tsx  # THE TEST SCREEN
│   │   │       └── results/
│   │   │           └── [attemptId]/page.tsx  # Results after submission
│   │   ├── verify/[code]/page.tsx   # Public certificate verification
│   │   ├── layout.tsx               # Root layout (providers, fonts, themes)
│   │   ├── page.tsx                 # Landing page
│   │   └── globals.css
│   ├── components/
│   │   ├── ui/                      # shadcn/ui components (auto-generated)
│   │   ├── layout/
│   │   │   ├── AppShell.tsx         # Sidebar (desktop) + bottom tabs (mobile)
│   │   │   ├── Sidebar.tsx
│   │   │   ├── BottomTabs.tsx
│   │   │   └── TopBar.tsx
│   │   ├── test-taking/
│   │   │   ├── TestTakingScreen.tsx  # Full-screen quiz orchestrator
│   │   │   ├── QuestionRenderer.tsx  # Renders question content (HTML + KaTeX + images)
│   │   │   ├── CountdownTimer.tsx    # MM:SS with server sync + urgency colors
│   │   │   ├── QuestionNavPanel.tsx  # Color-coded grid navigation
│   │   │   ├── ReviewScreen.tsx      # Pre-submit review modal
│   │   │   ├── OfflineIndicator.tsx  # Amber bar when network drops
│   │   │   └── answer-inputs/
│   │   │       ├── MCQAnswer.tsx
│   │   │       ├── MSQAnswer.tsx
│   │   │       ├── FillBlankAnswer.tsx
│   │   │       ├── TrueFalseAnswer.tsx
│   │   │       ├── NumericalAnswer.tsx
│   │   │       ├── MatchAnswer.tsx
│   │   │       └── OrderAnswer.tsx
│   │   ├── dashboard/
│   │   │   ├── TestCard.tsx
│   │   │   ├── ScoreCard.tsx
│   │   │   ├── StreakCounter.tsx
│   │   │   ├── TopicBadge.tsx
│   │   │   └── EmptyState.tsx
│   │   ├── results/
│   │   │   ├── ResultsView.tsx
│   │   │   ├── SectionBreakdown.tsx
│   │   │   └── QuestionReviewAccordion.tsx
│   │   └── shared/
│   │       ├── ConfirmDialog.tsx
│   │       ├── LoadingSkeleton.tsx
│   │       └── ErrorBoundary.tsx
│   ├── hooks/
│   │   ├── useTestSession.ts        # Core test-taking state machine
│   │   ├── useAutoSave.ts           # 30-second auto-save logic
│   │   ├── useCountdown.ts          # Server-synced countdown
│   │   ├── useAuth.ts               # Auth context + JWT management
│   │   └── useApi.ts                # Fetch wrapper with auth headers + error handling
│   ├── lib/
│   │   ├── api/
│   │   │   ├── client.ts            # Base fetch client (JWT injection, error handling)
│   │   │   ├── auth.ts              # login, signup, googleAuth, getMe
│   │   │   ├── tests.ts             # assigned, start, questions, save, submit, results
│   │   │   ├── practice.ts          # review, topicQuestions
│   │   │   ├── analytics.ts         # performance data
│   │   │   └── leaderboard.ts       # rankings
│   │   ├── schemas/
│   │   │   ├── auth.ts              # Zod: loginSchema, signupSchema
│   │   │   └── answers.ts           # Zod: per-type answer validation
│   │   ├── utils/
│   │   │   ├── formatTime.ts        # seconds → MM:SS
│   │   │   ├── cn.ts                # clsx + tailwind-merge
│   │   │   └── constants.ts         # API_URL, question type enums
│   │   └── types/
│   │       ├── test.ts              # Test, TestSection, TestAttempt types
│   │       ├── question.ts          # Question, QuestionPayload types
│   │       ├── response.ts          # Response, Answer types per question type
│   │       └── user.ts              # User, Badge, Certificate types
│   ├── providers/
│   │   ├── AuthProvider.tsx         # JWT context, auto-refresh, redirect on 401
│   │   └── ThemeProvider.tsx        # next-themes wrapper
│   ├── tailwind.config.ts
│   ├── next.config.mjs
│   ├── tsconfig.json
│   └── package.json
│
├── server/                          # Express.js v5 backend
│   ├── src/
│   │   ├── app.ts                   # Express app setup, middleware, route mounting
│   │   ├── server.ts                # HTTP server entry point
│   │   ├── config/
│   │   │   ├── db.ts                # Mongoose connection (MongoDB Atlas)
│   │   │   ├── redis.ts             # ioredis connection
│   │   │   ├── env.ts               # Environment variable validation (Zod)
│   │   │   └── passport.ts          # Passport strategies (Google OAuth + Local + JWT)
│   │   ├── middleware/
│   │   │   ├── auth.ts              # requireAuth, requireRole, requireTenant
│   │   │   ├── validate.ts          # express-validator error handler
│   │   │   ├── rateLimit.ts         # express-rate-limit configs
│   │   │   ├── errorHandler.ts      # Global error handler (500s, validation errors)
│   │   │   └── morgan.ts            # Request logging
│   │   ├── modules/
│   │   │   ├── auth/
│   │   │   │   ├── auth.model.ts    # User, Tenant schemas
│   │   │   │   ├── auth.service.ts  # signup, login, googleCallback, generateJWT
│   │   │   │   ├── auth.routes.ts   # POST /login, /signup, /google, GET /me
│   │   │   │   └── auth.test.ts
│   │   │   ├── tests/
│   │   │   │   ├── test.model.ts    # Test, TestSection, TestQuestion, TestInvite, TestAttempt, Response
│   │   │   │   ├── test.service.ts  # startTest, getQuestions, saveAnswer, submitTest, gradeResponse
│   │   │   │   ├── test.routes.ts   # Student routes: /assigned, /start, /questions, /save, /submit, /results
│   │   │   │   ├── grading.ts       # gradeResponse() for all 7 types + sanitizePayloadForStudent()
│   │   │   │   ├── grading.test.ts  # 15+ TDD tests for grading engine
│   │   │   │   └── test.test.ts     # Integration tests for full flow
│   │   │   ├── practice/
│   │   │   │   ├── practice.service.ts  # SM-2 algorithm, daily review queue
│   │   │   │   └── practice.routes.ts
│   │   │   ├── analytics/
│   │   │   │   ├── analytics.service.ts # Score trends, topic performance, percentile
│   │   │   │   └── analytics.routes.ts
│   │   │   └── leaderboard/
│   │   │       ├── leaderboard.service.ts # Redis SORTED SET operations
│   │   │       └── leaderboard.routes.ts
│   │   ├── workers/
│   │   │   ├── autoSubmit.worker.ts  # BullMQ: find expired attempts, auto-submit
│   │   │   └── email.worker.ts       # BullMQ: send test invite emails via Resend
│   │   ├── lib/
│   │   │   ├── storage.ts            # S3/R2 upload helper (Multer → S3)
│   │   │   ├── queues.ts             # BullMQ queue definitions
│   │   │   └── email.ts              # Resend email helper
│   │   └── types/
│   │       └── express.d.ts          # Extend Express Request with user, tenantId
│   ├── tsconfig.json
│   ├── jest.config.ts
│   └── package.json
│
├── shared/                          # Shared TypeScript types (both repos import)
│   ├── types/
│   │   ├── test.ts
│   │   ├── question.ts
│   │   ├── response.ts
│   │   └── user.ts
│   └── package.json
│
├── .env.example
├── .gitignore
├── README.md
└── HANDBOOK.md                      # Vulcan Dev Handbook (living document)
```

---

## 2. TECH STACK (Exact Versions)

### Frontend — `client/package.json`
```json
{
  "dependencies": {
    "next": "^14.2",
    "react": "^18.3",
    "react-dom": "^18.3",
    "typescript": "^5.4",
    "tailwindcss": "^4.0",
    "@tailwindcss/vite": "^4.0",
    "react-hook-form": "^7.51",
    "@hookform/resolvers": "^3.3",
    "zod": "^3.23",
    "lucide-react": "^0.383",
    "@tabler/icons-react": "^3.5",
    "framer-motion": "^11.2",
    "recharts": "^2.12",
    "sonner": "^1.5",
    "vaul": "^0.9",
    "embla-carousel-react": "^8.1",
    "lenis": "^1.1",
    "next-themes": "^0.3",
    "katex": "^0.16",
    "canvas-confetti": "^1.9",
    "@dnd-kit/core": "^6.1",
    "@dnd-kit/sortable": "^8.0"
  }
}
```

### Backend — `server/package.json`
```json
{
  "dependencies": {
    "express": "^5.0",
    "typescript": "^5.4",
    "tsx": "^4.11",
    "mongoose": "^8.4",
    "passport": "^0.7",
    "passport-google-oauth20": "^2.0",
    "passport-local": "^1.0",
    "passport-jwt": "^4.0",
    "jsonwebtoken": "^9.0",
    "jose": "^5.4",
    "bcryptjs": "^2.4",
    "multer": "^2.0",
    "@aws-sdk/client-s3": "^3.590",
    "morgan": "^1.10",
    "cors": "^2.8",
    "helmet": "^7.1",
    "express-rate-limit": "^7.3",
    "express-validator": "^7.1",
    "ioredis": "^5.4",
    "bullmq": "^5.8",
    "resend": "^3.2",
    "pdf-parse": "^1.1"
  }
}
```

### Database
```
MongoDB 7.0+ (MongoDB Atlas M0 free tier for dev, M10+ for production)
Redis 7.0+ (Upstash serverless or Railway)
```

---

## 3. ENVIRONMENT VARIABLES

```env
# .env.example — NEVER commit .env to git

# Server
NODE_ENV=development
PORT=5000
MONGODB_URI=mongodb+srv://user:pass@cluster.mongodb.net/jignasa-dev
REDIS_URL=redis://default:pass@redis-host:6379

# Auth
JWT_SECRET=your-256-bit-secret-here
JWT_EXPIRES_IN=7d
GOOGLE_CLIENT_ID=xxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=xxx
GOOGLE_CALLBACK_URL=http://localhost:5000/api/auth/google/callback

# Storage
S3_BUCKET=jignasa-uploads
S3_REGION=auto
S3_ENDPOINT=https://xxx.r2.cloudflarestorage.com
S3_ACCESS_KEY=xxx
S3_SECRET_KEY=xxx

# Email
RESEND_API_KEY=re_xxx

# Client
NEXT_PUBLIC_API_URL=http://localhost:5000/api
NEXT_PUBLIC_APP_URL=http://localhost:3000
```

---

## 4. BUILD ORDER (Follow This Exactly)

### Phase 1: Foundation (Build First, Test Everything)
```
1. server/src/config/env.ts          — Zod-validated environment variables
2. server/src/config/db.ts           — Mongoose connection with retry logic
3. server/src/config/redis.ts        — ioredis connection
4. server/src/config/passport.ts     — Google OAuth + Local + JWT strategies
5. server/src/middleware/*.ts         — All 5 middleware files
6. server/src/modules/auth/          — User + Tenant schemas, auth service, auth routes
7. client/providers/AuthProvider.tsx  — JWT context
8. client/app/(auth)/*               — Login, Signup, Join pages
9. client/components/layout/*        — AppShell, Sidebar, BottomTabs, TopBar
10. client/app/(dashboard)/layout.tsx — Dashboard layout with AppShell
```

### Phase 2: Test Engine Backend (TDD Every Function)
```
11. server/src/modules/tests/test.model.ts      — All 6 schemas
12. server/src/modules/tests/grading.ts          — gradeResponse() + sanitize (TDD FIRST)
13. server/src/modules/tests/grading.test.ts     — 15+ tests BEFORE grading.ts
14. server/src/modules/tests/test.service.ts     — startTest, getQuestions, save, submit
15. server/src/modules/tests/test.routes.ts      — Student routes
16. server/src/workers/autoSubmit.worker.ts      — BullMQ auto-submit
```

### Phase 3: Test-Taking Frontend (The Core UI)
```
17. client/hooks/useCountdown.ts                 — Server-synced timer
18. client/hooks/useAutoSave.ts                  — 30-second save interval
19. client/hooks/useTestSession.ts               — Full state machine
20. client/components/test-taking/CountdownTimer.tsx
21. client/components/test-taking/QuestionNavPanel.tsx
22. client/components/test-taking/QuestionRenderer.tsx
23. client/components/test-taking/answer-inputs/* — All 7 components
24. client/components/test-taking/ReviewScreen.tsx
25. client/components/test-taking/TestTakingScreen.tsx — Orchestrator
26. client/app/test/[testId]/page.tsx             — Test info page
27. client/app/test/[testId]/attempt/[attemptId]/page.tsx — THE TEST SCREEN
```

### Phase 4: Dashboard & Results
```
28. client/app/(dashboard)/tests/page.tsx         — My Tests
29. client/app/test/[testId]/results/[attemptId]/page.tsx — Results
30. client/app/(dashboard)/results/page.tsx       — All Results
31. client/app/(dashboard)/dashboard/page.tsx     — Home Dashboard
32. client/components/dashboard/*                 — TestCard, ScoreCard, etc.
33. client/components/results/*                   — ResultsView, Breakdown, Accordion
```

### Phase 5: Practice + Analytics + Polish
```
34. server/src/modules/practice/*                 — SM-2 algorithm, routes
35. server/src/modules/analytics/*                — Performance queries, routes
36. server/src/modules/leaderboard/*              — Redis SORTED SET, routes
37. client/app/(dashboard)/practice/*             — Practice pages
38. client/app/(dashboard)/analytics/page.tsx     — Charts (Recharts)
39. client/app/(dashboard)/leaderboard/page.tsx
40. client/app/(dashboard)/badges/page.tsx
41. client/app/(dashboard)/profile/*              — Profile, Edit, Certificates
```

---

## 5. MONGOOSE SCHEMAS

### 5.1 User Schema
```typescript
// server/src/modules/auth/auth.model.ts

const UserSchema = new Schema({
  tenantId:    { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  email:       { type: String, required: true, lowercase: true, trim: true },
  password:    { type: String },           // null for Google OAuth users
  name:        { type: String, required: true, trim: true },
  role:        { type: String, enum: ['SUPER_ADMIN','ORG_ADMIN','TEACHER','STUDENT','PARENT','RECRUITER'], required: true },
  googleId:    { type: String },
  avatarUrl:   { type: String },
  batch:       { type: String },           // e.g. "CSE-2026"
  xp:          { type: Number, default: 0 },
  level:       { type: Number, default: 1 },
  streak:      { type: Number, default: 0 },
  lastActiveAt:{ type: Date, default: Date.now },
  isActive:    { type: Boolean, default: true },
}, { timestamps: true });

UserSchema.index({ tenantId: 1, email: 1 }, { unique: true });
UserSchema.index({ tenantId: 1, role: 1 });
UserSchema.index({ tenantId: 1, batch: 1 });
```

### 5.2 Test Engine Schemas
```
Defined in server/src/modules/tests/test.model.ts.
Refer to the Quiz Engine Implementation Guide for full schema definitions.
6 collections: Test, TestSection, TestQuestion, TestInvite, TestAttempt, Response.
```

CRITICAL RULES for all schemas:
- Every schema has `tenantId` as required + indexed field.
- Every query filters by tenantId. No exceptions.
- Use `{ timestamps: true }` on every schema.
- Compound indexes for frequently queried combinations.
- Unique constraints where applicable (e.g., one attempt per user per test per attempt number).

---

## 6. API ENDPOINTS — Student Portal

### Auth
| Method | Endpoint | Purpose |
|--------|----------|---------|
| POST | /api/auth/signup | Email + password signup. Requires valid inviteCode or tenantId. |
| POST | /api/auth/login | Email + password login. Returns JWT. |
| GET | /api/auth/google | Initiates Google OAuth flow. |
| GET | /api/auth/google/callback | Google OAuth callback. Sets JWT cookie. |
| GET | /api/auth/me | Returns current user profile. Requires JWT. |

### Tests (Student)
| Method | Endpoint | Purpose |
|--------|----------|---------|
| GET | /api/tests/assigned | My assigned tests with attempt history |
| GET | /api/tests/:testId | Test info (duration, rules, marking scheme) |
| POST | /api/tests/:testId/start | Create attempt. Returns attemptId. |
| GET | /api/tests/attempt/:id/questions | Sanitized questions. NO correct answers. |
| POST | /api/tests/attempt/:id/save | Auto-save one answer (Redis + MongoDB). |
| POST | /api/tests/attempt/:id/submit | Submit test. Grade. Return score. |
| GET | /api/tests/attempt/:id/results | Results (if teacher allows). |
| GET | /api/results | All my past results (paginated). |

### Practice
| Method | Endpoint | Purpose |
|--------|----------|---------|
| GET | /api/practice/review | Today's SM-2 review queue |
| GET | /api/practice/topic/:id | Questions for a topic (wrong-first) |
| POST | /api/practice/response | Save practice answer + update SM-2 card |

### Analytics
| Method | Endpoint | Purpose |
|--------|----------|---------|
| GET | /api/analytics/me | Score trends, topic accuracy, speed data |
| GET | /api/analytics/topic-performance | Per-topic breakdown |

### Leaderboard
| Method | Endpoint | Purpose |
|--------|----------|---------|
| GET | /api/leaderboard?period=weekly | Ranked list + my rank |

### Profile
| Method | Endpoint | Purpose |
|--------|----------|---------|
| PATCH | /api/user/me | Update name, avatar, preferences |
| GET | /api/badges/me | My earned + locked badges |
| GET | /api/certificates/me | My certificates |

---

## 7. THE GRADING ENGINE

This is the most critical code in the entire codebase. TDD is mandatory.

### Rules
```
1. Write grading.test.ts FIRST. Then write grading.ts to make tests pass.
2. Minimum 15 test cases covering all 7 types + edge cases.
3. gradeResponse() is a pure function. No side effects. No database calls.
4. sanitizePayloadForStudent() MUST strip ALL correct answers for ALL 7 types.
5. QA Champion must approve every PR that touches this file.
```

### gradeResponse(type, payload, answer, allowPartialCredit) → { isCorrect, isPartial, partialRatio }

| Type | Correct | Partial | Wrong |
|------|---------|---------|-------|
| MCQ | selectedOptionId === correctOptionId | N/A | Any other option |
| MSQ | All correct, no extra wrong | Correct selected, no wrong (ratio) | Any wrong selected |
| FILL_BLANK | All blanks match (case-insensitive, trimmed) | Some blanks correct (ratio) | All wrong |
| TRUE_FALSE | answer === correctAnswer | N/A | Wrong boolean |
| NUMERICAL | |value - correct| <= tolerance | N/A | Outside tolerance |
| MATCH | All pairs correct | Some pairs correct (ratio) | All wrong |
| ORDER | Exact sequence match | N/A | Any wrong order |

### Score formula per question
```
marks = TestQuestion.marks ?? TestSection.defaultMarks
negMarks = TestQuestion.negativeMarks ?? TestSection.defaultNegativeMarks

if (correct):      marksAwarded = +marks
if (partial):      marksAwarded = marks * partialRatio
if (wrong + attempted): marksAwarded = -negMarks
if (not attempted): marksAwarded = 0      // never penalize skipping
if (bonus):         add to total but NOT to maxScore

totalScore = Math.max(0, sum(marksAwarded))  // clamp at 0
percentage = (totalScore / maxScore) * 100
```

### sanitizePayloadForStudent(type, payload, shuffleOptions, seed) → sanitized payload

```
MCQ:       Return { type, options: [{id, text}] }         — NO correctOptionId
MSQ:       Return { type, options: [{id, text}] }         — NO correctOptionIds
FILL_BLANK: Return { type, blanks: [{id}] }               — NO acceptedAnswers
TRUE_FALSE: Return { type }                                — NO correctAnswer
NUMERICAL:  Return { type, unit? }                         — NO correctValue, NO tolerance
MATCH:      Return { type, leftItems, rightItems(shuffled)} — NO correctPairs
ORDER:      Return { type, items(shuffled) }               — NO correctOrder
```

---

## 8. THE TEST-TAKING STATE MACHINE

```
useTestSession hook manages:

States: LOADING → ACTIVE → REVIEWING → SUBMITTING → SUBMITTED → ERROR

LOADING:
  - Fetch GET /api/tests/attempt/:id/questions
  - Parse sections, questions, existing answers
  - Calculate timeRemaining from serverTime
  - Transition → ACTIVE

ACTIVE:
  - Timer countdown (every 1 second, from server-synced time)
  - Answer changes update local state immediately (optimistic)
  - Auto-save fires every 30 seconds (POST /save)
  - Flag toggle updates local state + queues save
  - Navigation: goToQuestion(sectionIdx, questionIdx)
  - If timer === 0 → transition to SUBMITTING (auto-submit)
  - If user clicks "Review & Submit" → transition to REVIEWING

REVIEWING:
  - Show ReviewScreen modal
  - List all questions with status
  - User can go back → ACTIVE
  - User confirms → SUBMITTING

SUBMITTING:
  - Flush all unsaved answers (batch save)
  - POST /submit
  - On success → SUBMITTED
  - On error → ERROR with retry option

SUBMITTED:
  - Redirect to results page
  - Clear all intervals (timer, auto-save)

ERROR:
  - Show error message
  - "Retry" button → attempt submit again
  - "Go back to test" → ACTIVE (if timer not expired)
```

---

## 9. COMPONENT SPECIFICATIONS

### CountdownTimer
```
Props: expiresAt (Date), serverTime (Date), onExpire ()
Behavior:
  - Calculate remaining = expiresAt - serverTime (NOT Date.now())
  - Decrement every 1 second
  - Display: MM:SS
  - >= 5 min: default color (text-foreground)
  - < 5 min: amber (text-amber-500), gentle pulse
  - < 1 min: red (text-red-500), faster pulse
  - < 30s: red, aggressive pulse animation
  - === 0: call onExpire()
```

### QuestionNavPanel
```
Props: sections, answers (Map), flags (Set), current {section, question}, onNavigate
Display: grid of numbered squares per section
Colors:
  - Answered: bg-green-500 text-white
  - Not visited: bg-muted text-muted-foreground
  - Flagged: bg-amber-500 text-white
  - Visited but empty: bg-red-100 text-red-500 (border only)
  - Current: ring-2 ring-primary
Click: calls onNavigate(sectionIdx, questionIdx)
Mobile: renders inside Vaul bottom drawer
```

### Answer Input Components (7 types)
```
All follow the same interface:
Props: payload (sanitized), answer (current value), onChange (newAnswer)

MCQAnswer:     shadcn/ui RadioGroup. One selection.
MSQAnswer:     shadcn/ui Checkbox group. Multiple selections.
FillBlankAnswer: Input fields, one per blank. Array of {id, answer}.
TrueFalseAnswer: Two large Button components (TRUE / FALSE). Toggle state.
NumericalAnswer: Input type="number". Optional unit display.
MatchAnswer:   @dnd-kit/sortable for drag-drop pairing. Fallback: select dropdowns on mobile.
OrderAnswer:   @dnd-kit/sortable for drag-drop reordering. Touch-friendly.
```

---

## 10. TESTING REQUIREMENTS

### Backend (Jest + Supertest)
```
File                    What to Test                          Min Cases
grading.test.ts         gradeResponse() all 7 types           15+
sanitize.test.ts        sanitizePayloadForStudent() all types  7 (one per type)
test.service.test.ts    Full flow: start → save → submit      10+
test.routes.test.ts     Auth (401), role (403), valid (200)   12+
auth.test.ts            Signup, login, JWT, Google OAuth       8+
```

### Frontend (Vitest + React Testing Library)
```
File                         What to Test                     Min Cases
useTestSession.test.ts       Timer, auto-save, state machine  8+
CountdownTimer.test.tsx      Colors at 5min/1min, onExpire    4
QuestionNavPanel.test.tsx    Colors, click navigation         4
AnswerInput/*.test.tsx       One test per type                7
ReviewScreen.test.tsx        Status display, confirm submit   3
```

### Critical Tests (Must Never Fail)
```
1. gradeResponse() returns correct score for every question type
2. sanitizePayloadForStudent() strips ALL correct answers for ALL types
3. Timer expiry triggers auto-submit
4. Cross-tenant isolation: Tenant A cannot see Tenant B's data
5. Max attempts enforcement
6. Expired attempt cannot accept new answers
```

---

## 11. ANTI-CHEAT CHECKLIST

Before any release, verify:

```
[ ] GET /questions response contains NO correctOptionId, correctAnswer,
    acceptedAnswers, correctPairs, or correctOrder for ANY question type
[ ] startedAt and expiresAt are set from server's new Date(), not from request body
[ ] Client timer syncs from serverTime in API response, not Date.now()
[ ] submitTest() rejects submissions more than 10 seconds after expiresAt
[ ] Only 1 IN_PROGRESS attempt per user per test at a time
[ ] Different students get different question orders (seeded shuffle)
[ ] Same student gets same order on resume (deterministic seed)
[ ] Redis keys have TTL (1 hour) — don't leak data
[ ] All Mongoose queries include { tenantId: req.tenantId }
[ ] Rate limiting on /save endpoint (max 2 req/sec per user)
```

---

## 12. DEPLOYMENT

### Development
```bash
# Terminal 1: Backend
cd server && npm run dev    # tsx watch src/server.ts

# Terminal 2: Frontend
cd client && npm run dev    # next dev

# Terminal 3: Workers
cd server && npm run worker # tsx src/workers/autoSubmit.worker.ts
```

### Production
```
Frontend:  Vercel (connect client/ directory)
Backend:   Railway or Render (connect server/ directory)
Database:  MongoDB Atlas (M10+ with replica set)
Redis:     Upstash (serverless, auto-scaling)
Storage:   Cloudflare R2 (S3-compatible, zero egress)
Workers:   Same Railway/Render instance as backend (separate process)
```

### CI/CD (GitHub Actions)
```yaml
# .github/workflows/ci.yml
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - run: cd server && npm ci && npm test
      - run: cd client && npm ci && npm test
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cd server && npm ci && npm run lint
      - run: cd client && npm ci && npm run lint
```

---

## 13. CONVENTIONS

### File naming
```
Components:  PascalCase.tsx     (TestTakingScreen.tsx)
Hooks:       camelCase.ts       (useTestSession.ts)
Utils:       camelCase.ts       (formatTime.ts)
Routes:      module.routes.ts   (test.routes.ts)
Services:    module.service.ts  (test.service.ts)
Models:      module.model.ts    (test.model.ts)
Tests:       module.test.ts     (grading.test.ts)
Types:       camelCase.ts       (test.ts)
```

### Code style
```
- Strict TypeScript everywhere. No `any` except in Mongoose Mixed fields.
- Async/await over .then() chains.
- Early returns over deeply nested if/else.
- Named exports over default exports (except page.tsx which Next.js requires default).
- Functions longer than 15 lines get a comment explaining INTENT, not mechanics.
- No magic numbers. Use named constants.
- One responsibility per file.
```

### Git
```
- Branch: feature/T01-test-schemas
- Commit: feat(quiz): add grading engine for MCQ and MSQ types
- PR: squash merge to dev only
- Release: Sprint Lead merges dev → main, tags v1.0.0
```

---

## 14. QUICK REFERENCE

### Start new feature
```bash
git checkout dev && git pull origin dev
git checkout -b feature/T01-description
# Write failing test first (TDD)
# Write minimum code to pass
# Refactor, run tests again, commit
git push -u origin feature/T01-description
# Open Draft PR immediately
```

### Test commands
```bash
cd server && npm test                    # All backend tests
cd server && npm test -- grading         # Just grading tests
cd client && npm test                    # All frontend tests
cd client && npm test -- CountdownTimer  # Just one component
```

### Conventional commits
```
feat(quiz): add timer countdown component
fix(auth): handle expired JWT on page refresh
test(grading): add MSQ partial credit edge cases
chore(deps): upgrade mongoose to 8.4
docs(readme): add setup instructions
refactor(api): extract validation middleware
```
