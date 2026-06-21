# Deployment guide — Vulcan Jignasa

Three apps, two platforms:

| App | Repo | Platform | Why |
|-----|------|----------|-----|
| API / backend | `vulcan-jignasa-server-v2` | **Railway / Render** | Express + persistent Mongo pool + background workers (auto-submit, BullMQ). Not a serverless fit. |
| Admin panel | `vulcan-jignasa-admin-v2` | **Vercel** | Next.js |
| Student app (quizing) | `vulcan-jignasa-quizing-v2` | **Vercel** | Next.js |

Deploy order: **server first** (get its public URL), then the two front-ends pointing at it.

---

## 1. Backend → Railway (or Render)

Build/run is already wired: `npm run build` (tsc → `dist/`) then `npm start` (`node dist/server.js`). Listens on `process.env.PORT`. `typescript` is a runtime dependency so the build works in prod.

**Railway:** New Project → Deploy from GitHub → pick `vulcan-jignasa-server-v2`. It auto-detects Node, runs build + start. Add the env vars below. Copy the generated domain, e.g. `https://vulcan-api.up.railway.app`.

**Render:** New → Web Service → repo → Build `npm install && npm run build` → Start `npm start`.

### Required env vars (server)
Copy from `.env.example`. Minimum to boot:
```
NODE_ENV=production
MONGO_URI=...                # Atlas (allow the host's IP / 0.0.0.0/0)
JWT_SECRET=...               # long random
JWT_REFRESH_SECRET=...       # long random (different)
SESSION_SECRET=...           # long random
SUPER_ADMIN_EMAIL=...
SUPER_ADMIN_PASSWORD=...
FRONTEND_URL=https://<student-app>.vercel.app    # for CORS + email links
ADMIN_URL=https://<admin-app>.vercel.app         # for CORS
# optional extra origins (e.g. vercel preview deploys), comma-separated:
CORS_EXTRA_ORIGINS=https://<admin>-git-main-you.vercel.app
# feature integrations (only if used):
GEMINI_API_KEY=...           REDIS_URL=...
RAZORPAY_KEY_ID=...          RAZORPAY_KEY_SECRET=...   RAZORPAY_WEBHOOK_SECRET=...
```
> CORS is env-driven: `FRONTEND_URL` + `ADMIN_URL` + `CORS_EXTRA_ORIGINS` are the allowed origins. Set these to the actual Vercel URLs or logins will be blocked.
> `DEV_MODE` must be unset/false in production (startup refuses `DEV_MODE=true` when `NODE_ENV=production`).

---

## 2. Front-ends → Vercel

Both build clean (`next build`). Deploy each as its own Vercel project (separate repos).

### Admin (`vulcan-jignasa-admin-v2`)
```
NEXT_PUBLIC_API_URL = https://<server-url>/api
```

### Student / quizing (`vulcan-jignasa-quizing-v2`)
```
NEXT_PUBLIC_API_URL       = https://<server-url>/api
NEXT_PUBLIC_APP_URL       = https://<student-app>.vercel.app   # its own URL
NEXT_PUBLIC_RAZORPAY_KEY_ID = rzp_...                          # only if payments used
```

### CLI (run from each repo dir)
```
vercel login            # once
vercel link             # link/create the project
vercel env add NEXT_PUBLIC_API_URL production   # paste value; repeat per var
vercel --prod           # deploy
```

---

## After deploy
1. Set the server's `FRONTEND_URL` / `ADMIN_URL` to the real Vercel URLs and redeploy the server (CORS).
2. Atlas: allow the server host's outbound IP (Railway/Render → Atlas Network Access).
3. Smoke test: open the admin URL → log in as the super admin → confirm pods/tests load.
