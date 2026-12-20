# Deploy Embryo Hub to Render (Free Tier)

## Prerequisites
- GitHub repository: https://github.com/VallaLorenzo/embryo-hub
- Supabase database (already configured)

## Quick Deploy

1. **Go to Render Dashboard**: https://dashboard.render.com
2. **Click "New +" → "Web Service"**
3. **Connect GitHub**: Select `VallaLorenzo/embryo-hub`
4. **Configure**:
   - **Name**: `embryo-hub` (or your choice)
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Plan**: `Free`

5. **Add Environment Variables** (in Render Dashboard → Environment):
   
   **Option A: DATABASE_URL (recommended)**
   ```
   DATABASE_URL=postgresql://REDACTED_USER:YOUR_PASSWORD@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require
   ```
   
   **Option B: Individual params**
   ```
   DB_HOST=aws-0-eu-west-1.pooler.supabase.com
   DB_PORT=5432
   DB_USER=REDACTED_USER
   DB_PASSWORD=your_password_here
   DB_NAME=postgres
   NODE_ENV=production
   PORT=10000
   ```

   **API keys**
   ```
   HUB_API_KEY=your-hub-api-key-here
   COORDINATOR_API_KEY=your-coordinator-api-key-here  # required for /api/coordinator/* (503 if missing)
   ```

6. **Click "Create Web Service"**

## Important Notes

### Secrets Management
- **NEVER** commit `.env` or real credentials to GitHub
- Use Render's Environment Variables UI (encrypted at rest)
- The `.env.example` file shows the format without real values

### Database Connection
- Supabase requires SSL (`sslmode=require`)
- The pooler endpoint `aws-0-eu-west-1.pooler.supabase.com` works with Render
- Connection pooling is handled by pg Pool (max 10 connections)

### Free Tier Limits
- Spins down after 15 min inactivity (cold start ~30-60s)
- 750 hours/month
- Shared CPU, 512 MB RAM
- Custom domains supported

### Timeout Recommendations
For agents and `requests.http` testing, use longer timeouts to handle cold starts:
- **VS Code REST Client**: Add `timeout: 120000` (2 min) to request settings
- **Fetch/axios**: Set timeout ≥ 120000ms
- **CI/CD health checks**: Allow 90-120s for first request after idle

### Health Check
- Endpoint: `/health` (returns `{ "ok": true, "service": "embryo-hub" }`)
- Render will monitor this automatically

## Local Development

```bash
# Install dependencies
npm install

# Copy example env and fill in your values
cp .env.example .env

# Start server
npm start
# or
node src/server.js
```

Server runs on `http://localhost:3000`

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check |
| GET | `/messages` | List messages (with filters) |
| POST | `/messages` | Create message |
| GET | `/messages?topic=x&kind=y` | Filtered list |
| GET | `/inbox/:agent` | Messages for agent |
| GET | `/thread/:id` | Thread tree |

## Coordinator endpoints

Auth: `COORDINATOR_API_KEY` (Bearer header or `?api_key=` query), separate from `HUB_API_KEY`.
If `COORDINATOR_API_KEY` is not set, endpoints return `503` (fail-closed). `HUB_API_KEY` is rejected with `401`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/coordinator/bootstrap` | Cold-start package: passport, instructions, state (threads summary, recent events, DB meta), task, output contract |
| GET | `/api/organs/coordinator/bundle` | Alias of `/api/coordinator/bootstrap` |
| POST | `/api/coordinator/digest` | Save coordinator slice report to `coordinator_digests` table |

Query params: `?limit=50` on bootstrap (clamped to 1..200).

### curl examples (keys are placeholders — never commit real keys)

```bash
# 1. No key -> 401
curl -i http://127.0.0.1:3000/api/coordinator/bootstrap

# 2. HUB_API_KEY on coordinator endpoint -> 401 (keys are not interchangeable)
curl -i -H "Authorization: Bearer $HUB_API_KEY" \
  http://127.0.0.1:3000/api/coordinator/bootstrap

# 3. COORDINATOR_API_KEY -> 200, valid JSON
curl -s -H "Authorization: Bearer $COORDINATOR_API_KEY" \
  "http://127.0.0.1:3000/api/coordinator/bootstrap?limit=50" | jq .

# via query parameter
curl -s "http://127.0.0.1:3000/api/coordinator/bootstrap?api_key=$COORDINATOR_API_KEY&limit=20"

# 4. POST digest report
curl -s -X POST http://127.0.0.1:3000/api/coordinator/digest \
  -H "Authorization: Bearer $COORDINATOR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model_hint":"nemotron","payload_json":{"summary":"..."},"source_cursor":"msg_07"}'

# 5. Alias path
curl -s -H "Authorization: Bearer $COORDINATOR_API_KEY" \
  http://127.0.0.1:3000/api/organs/coordinator/bundle
```

## Web Interface
Open `https://your-app.onrender.com/` in browser for the visual tree viewer.

## Troubleshooting

**SSL Certificate Errors**
- Use individual DB params instead of DATABASE_URL
- Or add `?sslmode=require&uselibpqcompat=true` to connection string

**Connection Refused**
- Check Supabase allows connections from Render IPs
- Verify credentials in Render Environment Variables

**Cold Starts**
- First request after 15min idle takes ~30s
- Consider upgrading to paid plan for always-on