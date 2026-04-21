# Vulcan Jignasa Server — Setup & Testing Guide

Backend for the Jignasa AI Testing Platform. Express.js 5 + TypeScript + MongoDB + Mongoose.

This backend powers the Question Bank module (creating/managing questions, folders, AI generation).

---

## Prerequisites

| Tool | Version | Required |
|------|---------|----------|
| Node.js | 20+ | Yes |
| npm | 10+ | Yes |
| MongoDB Atlas access | any | Yes (DB URI provided separately) |
| Redis | 6+ | Optional (only for AI question generation) |

---

## 1. Clone & install

```bash
git clone https://github.com/vulcanscodebase/vulcan-jignasa-server-v2.git
cd vulcan-jignasa-server-v2
git checkout questionbank
npm install
```

---

## 2. Create `.env` file

Create a `.env` file in the project root with the following variables. **Get the MongoDB URI from the team lead (do NOT commit this file).**

```env
# MongoDB (ask team lead for the URL)
MONGO_URI=mongodb+srv://<USER>:<PASS>@cluster0.xxxx.mongodb.net/?appName=Cluster0

# JWT secrets (any random strings, but make them unique per environment)
JWT_SECRET=replace-with-any-random-string-1
JWT_REFRESH_SECRET=replace-with-any-random-string-2
SESSION_SECRET=replace-with-any-random-string-3

# Server config
PORT=5001
FRONTEND_URL=http://localhost:3001

# Super admin account (auto-created on first start)
SUPER_ADMIN_EMAIL=Admin@vulcans.com
SUPER_ADMIN_PASSWORD=Admin@123

# Redis (optional — only for AI question generation)
REDIS_URL=redis://localhost:6379

# Gemini API (optional — only for AI question generation)
GEMINI_API_KEY=
```

---

## 3. Start the server

```bash
npm run dev
```

You should see:

```
✅ MongoDB Connected: ac-xxx.mongodb.net
✅ Super Admin already exists: admin@vulcans.com
🚀 Server running on port 5001
```

The API is now at **http://localhost:5001**.

---

## 4. Quick API test

```bash
# Login and get a token
curl -X POST http://localhost:5001/api/admin/login \
  -H "Content-Type: application/json" \
  -d '{"email":"Admin@vulcans.com","password":"Admin@123"}'
```

Expected response: a JSON with `token` and `admin` fields.

---

## 5. Test the Question Bank endpoints

Save the token from step 4, then:

```bash
TOKEN="<paste-token-here>"

# List banks
curl http://localhost:5001/api/folders/banks \
  -H "Authorization: Bearer $TOKEN"

# Create a bank
curl -X POST http://localhost:5001/api/folders/banks \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Test Bank"}'

# Create a question (MCQ)
curl -X POST http://localhost:5001/api/questions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "tenantId":"default",
    "bankId":"default",
    "type":"MCQ",
    "content":"<p>What is 2+2?</p>",
    "difficulty":1,
    "subject":"Math",
    "topic":"Arithmetic",
    "payload":{
      "options":[
        {"text":"3","isCorrect":false},
        {"text":"4","isCorrect":true}
      ]
    }
  }'

# List questions
curl http://localhost:5001/api/questions \
  -H "Authorization: Bearer $TOKEN"
```

---

## All API endpoints

| Endpoint | Purpose |
|----------|---------|
| `POST /api/admin/login` | Admin login |
| `GET /api/admin/me` | Current admin info |
| `POST /api/folders/banks` | Create question bank |
| `GET /api/folders/banks` | List banks |
| `POST /api/folders` | Create folder/subfolder |
| `GET /api/folders/tree/:bankId` | Full folder tree |
| `GET /api/folders/:id` | Folder contents |
| `GET /api/folders/:id/all-questions` | All questions in folder + subfolders (for exams) |
| `POST /api/questions` | Create question |
| `GET /api/questions` | List questions (filter/search/paginate) |
| `GET /api/questions/:id` | Single question |
| `PUT /api/questions/:id` | Update question (versions saved) |
| `DELETE /api/questions/:id` | Soft delete |
| `GET /api/questions/:id/versions` | Version history |
| `POST /api/questions/bulk-import` | Bulk import from JSON/CSV (with dry-run) |
| `POST /api/questions/ai-generate` | AI generate from PDF (needs Redis + Gemini) |
| `GET /api/questions/ai-generate/:jobId` | Poll AI job status |

---

## Question Bank Architecture

```
Tenant
 └─ QuestionBank ("JEE Mains 2025")
     └─ QuestionFolder ("Physics", examTags: ["JEE"])
         └─ QuestionFolder ("Mechanics")
             └─ Question (MCQ, audio, numerical, etc. — 16 types)
```

### 16 question types supported
**Core 7:** MCQ, MSQ, FILL_BLANK, TRUE_FALSE, NUMERICAL, MATCH, ORDER
**Advanced:** CODING, ESSAY, SHORT_ANSWER, CASE_STUDY
**Rich media:** AUDIO_RESPONSE, VIDEO_RESPONSE, HOTSPOT, DIAGRAM, MATH_EXPRESSION

### Moodle-inspired features
- Progressive hints (with per-hint penalty)
- `defaultMark`, `penalty` (0-1), `status` (draft/ready/hidden)
- General/correct/partial/incorrect feedback
- `idNumber` for external cross-system reference
- Content hashing for duplicate detection
- Question versioning with edit history

---

## AI Generation setup (optional)

To enable AI question generation from PDFs:

### Install Redis
```bash
# Windows (Chocolatey)
choco install redis

# Mac
brew install redis

# Linux
sudo apt install redis-server

# Or via Docker
docker run -d -p 6379:6379 --name redis redis
```

### Get a Gemini API key
1. Go to https://ai.google.dev
2. Get an API key (free tier: 15 requests/minute)
3. Add it to `.env` as `GEMINI_API_KEY=...`

### Restart the server
```bash
npm run dev
```

You should see:
```
✅ Redis connected for BullMQ queues
✅ AI Generation Worker started
```

---

## Troubleshooting

| Issue | Fix |
|-------|-----|
| `ECONNREFUSED` on MongoDB | Check your MONGO_URI and IP whitelist in Atlas |
| `JWT_REFRESH_SECRET` error | Make sure all JWT secrets are in `.env` |
| `Redis unavailable` warning | Normal if you don't need AI generation — just a warning |
| Login returns 404 | Super admin wasn't created. Check `SUPER_ADMIN_EMAIL` is a valid email |
| Port 5001 already in use | Kill node processes: `taskkill //F //IM node.exe` (Windows) |

---

## Important notes

- **Do not commit `.env`** — it's in `.gitignore`
- **Only backend code** should go in this repo (no frontend)
- The frontend (admin panel) lives at [vulcan-jignasa-admin-v2](https://github.com/vulcanscodebase/vulcan-jignasa-admin-v2)
