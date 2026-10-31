# HROS — Production Deployment & Operations Guide

This guide provides step-by-step instructions for deploying, configuring, and maintaining the **HROS** backend, database, email delivery, real-time WebSockets, and background workers in production.

---

## 1. System Requirements & Architecture

- **Runtime**: Node.js 18+ (tested on Node v24 LTS)
- **Database**: Neon Serverless PostgreSQL
- **Real-Time Communication**: Socket.IO over HTTP/HTTPS
- **Background Jobs**: `node-cron` integrated worker
- **File Storage**: Cloudinary Media & Object Storage (with local fallback)
- **Email Service**: Transactional email (SMTP / SendGrid / Resend)

---

## 2. Neon Serverless PostgreSQL Configuration

1. Create a project on [Neon.tech](https://neon.tech).
2. Retrieve your connection strings from the Neon Console:
   - **Pooled connection string** (for application traffic):
     ```
     DATABASE_URL=postgresql://user:password@ep-xxxx-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require
     ```
   - **Direct connection string** (for schema migrations):
     ```
     DIRECT_URL=postgresql://user:password@ep-xxxx.us-east-2.aws.neon.tech/neondb?sslmode=require
     ```
3. Set both variables in your production environment.
4. Execute database migrations:
   ```bash
   cd backend
   npx prisma migrate deploy
   ```

---

## 3. Initial Administrator Initialization

HROS enforces strictly **one active Administrator** for workspace integrity. To initialize the primary admin securely:

### Option A: Command Line Interface (Recommended)
Run the automated setup utility in your terminal:
```bash
cd backend
npm run setup:admin -- --name "Alexandra Davis" --email "admin@company.com" --password "YourSuperSecurePassword123!"
```

### Option B: Guided Web Wizard
1. Navigate to `/setup` on your deployed frontend (automatically prompted if no admin exists).
2. Enter the full name, email, and master password.
3. The system enforces the One-Admin rule: it validates that no prior admin exists and initializes the account directly.

---

## 4. Environment Variables Reference

Create your production environment with the variables defined in `backend/.env.example`:

| Variable | Description | Example |
| :--- | :--- | :--- |
| `NODE_ENV` | Environment mode | `production` |
| `PORT` | Listening HTTP port | `5000` |
| `FRONTEND_URL` | Public frontend URL (used in email links) | `https://hros.yourcompany.com` |
| `BACKEND_URL` | Public backend URL | `https://api-hros.yourcompany.com` |
| `DATABASE_URL` | Neon pooled PostgreSQL connection string | `postgresql://...-pooler...` |
| `DIRECT_URL` | Neon direct connection string for migrations | `postgresql://...` |
| `JWT_SECRET` | Secret key for signing session tokens (32+ chars) | `32+ random characters` |
| `COOKIE_SECRET` | Secret key for cookie signing | `32+ random characters` |
| `EMAIL_PROVIDER` | Email driver (`smtp` or `log`) | `smtp` |
| `EMAIL_FROM` | Sender header | `HROS Workspace <notifications@yourcompany.com>` |
| `SMTP_HOST` | Transactional SMTP host | `smtp.resend.com` or `smtp.sendgrid.net` |
| `SMTP_PORT` | SMTP port | `587` |
| `SMTP_USER` | SMTP username | `resend` |
| `SMTP_PASSWORD` | SMTP API key / password | `re_xxxxxxxxxxxx` |
| `SMTP_SECURE` | Use TLS (true for 465, false for 587) | `false` |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary cloud name | `your_cloud_name` |
| `CLOUDINARY_API_KEY` | Cloudinary API Key | `123456789012345` |
| `CLOUDINARY_API_SECRET` | Cloudinary API Secret | `xxxxxxxxxxxxxxxxxxxxxxxxxxx` |
| `CLOUDINARY_URL` | Alternative single Cloudinary connection URI | `cloudinary://api_key:secret@cloud_name` |
| `CORS_ORIGINS` | Permitted origins (comma-separated) | `https://hros.yourcompany.com` |

---

## 5. Hosting Backend & Real-Time WebSockets

Because HROS uses persistent WebSocket connections (`Socket.IO`) and background scheduler jobs, deploy the backend to a container or platform that supports WebSockets:
- **Render.com** (Web Service with Docker or Node environment)
- **Railway.app** (Node.js Service)
- **Fly.io**
- **AWS ECS / Fargate**
- **DigitalOcean App Platform / Droplet**

### Build and Run
```bash
cd backend
npm install --production=false
npm run build
npm run prisma:generate
npm start
```

---

## 6. Email DNS Records (SPF, DKIM, DMARC)

To prevent invitation emails from landing in spam:
- **SPF**: Add `include:sendgrid.net` (or your provider's SPF record) to your domain's TXT records.
- **DKIM**: Add the CNAME / TXT keys generated in your email provider's console.
- **DMARC**: Configure `v=DMARC1; p=reject; rua=mailto:dmarc@yourcompany.com`.

---

## 7. Health Checks & Monitoring

Verify system health anytime via:
```bash
GET /api/v1/health
```
Returns:
```json
{
  "status": "healthy",
  "app": "HROS API Service",
  "version": "1.0.0",
  "timestamp": "2026-10-27T10:00:00.000Z",
  "uptime": 1245.8,
  "environment": "production",
  "database": {
    "connected": true
  }
}
```

---

## 8. Backup & Disaster Recovery

1. **Database Snapshots**: Neon provides point-in-time recovery (PITR) up to 30 days. Enable automatic daily backups in the Neon Console.
2. **File Storage**: Ensure persistent attachments in `./uploads` or S3 bucket versioning is enabled.
3. **Secret Rotation**:
   - To rotate `JWT_SECRET`, deploy the new secret. Existing user tokens will cleanly invalidate, requiring users to log in again.
   - Database credentials can be updated anytime by modifying `DATABASE_URL` and `DIRECT_URL`.
