# HROS Backend Service & Real-Time Engine

This directory contains the production Node.js, Express, TypeScript, and Prisma backend for **HROS**.

## Architecture & Features
- **Express REST API**: Clean RESTful routes under `/api/v1`
- **Database**: Neon Serverless PostgreSQL with Prisma ORM (21 relational entities, indexes, and referential constraints)
- **Authentication**: Argon2/Bcrypt password hashing, JWT sessions, HTTP-only secure cookies
- **One-Admin Rule**: Workspace-level enforcement of strictly one primary Administrator
- **RBAC**: Server-side role-based access control (`ADMIN` vs `USER`) on every protected endpoint
- **Real-Time Collaboration**: Socket.IO server with JWT authenticated connections and room-level authorization
- **Automated Schedulers**: Background cron jobs (`node-cron`) for overdue task alerts, upcoming deadline reminders, and scheduled announcement publication
- **Email Service**: Transactional email dispatch with delivery tracking in Neon (`EmailDelivery` table)
- **Object Storage**: Persistent upload storage with type and size validation
- **Centralized Error Handling**: Safe error formatting without leaking stack traces or database schema details in production
- **System Audit Logs**: Real-time recording of security and administrative actions

## Directory Structure
```
backend/
├── prisma/
│   └── schema.prisma         # Prisma data schema & relations
├── src/
│   ├── config/               # Environment & system configurations
│   ├── controllers/          # API endpoint logic & handlers
│   ├── database/             # Prisma client instance & connectivity check
│   ├── middlewares/          # Auth, RBAC, Validation, Error, Rate Limiting
│   ├── routes/               # API routes under /api/v1
│   ├── scripts/              # CLI administrator setup utility
│   ├── services/             # Auth, Email, Socket, Storage, Scheduler, Audit
│   ├── __tests__/            # Automated unit and integration tests
│   └── index.ts              # Entry point & server bootstrap
├── package.json
├── tsconfig.json
├── jest.config.js
├── .env.example
├── README.md
└── DEPLOYMENT.md
```

## Available Scripts
```bash
# Generate Prisma Client
npm run prisma:generate

# Apply migrations to Neon
npm run prisma:migrate

# Setup First Admin via CLI
npm run setup:admin -- --name "Admin Name" --email "admin@company.com" --password "Password123!"

# Run automated tests
npm test

# Build production TypeScript code
npm run build

# Start production server
npm start
```
