# CareConnect

A healthcare appointment web application with patient discovery and booking, provider onboarding, clinic and doctor workspaces, and appointment messaging.

**[Public website](https://careconnect.studio)** Â· [Booking design](docs/booking-architecture.md) Â· [Authorization matrix](docs/authorization-matrix.md)

## Application and engineering

The frontend uses React, TypeScript, TanStack Start/Router/Query, Vite and Tailwind CSS. Supabase supplies authentication, PostgreSQL and realtime messaging. Routes and Supabase adapters are kept under `src/routes/` and `src/lib/supabase/`; versioned database migrations and pgTAP tests live under `supabase/`.

- Patients can discover providers, manage their profile and access appointment and messaging screens.
- Clinic, doctor and platform-administration workspaces have separate route and data-access paths. The database policies and RPCs enforce access; hiding a frontend control is not an authorization boundary.
- Booking passes provider, clinic, slot and reason to database RPCs. Patient identity and fees are resolved server-side; constraints and validation handle unavailable slots and competing requests.
- Query keys include account context, private caches are cleared across session changes, and data errors are mapped into actionable UI messages.
- Provider applications and publication are separate workflows; an application submission does not itself make a provider bookable.

These are implemented code paths. Their availability on a deployed instance also depends on applied migrations, account permissions and provider publication state. Public browsing does not establish that a provider is clinically verified or that a real appointment can be fulfilled.

During the December 14, 2026 read-only website check, the home page loaded and displayed empty clinic and doctor listings. No real appointment or message was created.

## Local setup

Use Node.js 22 and npm. Use your own disposable Supabase project for development.

```bash
git clone https://github.com/h4timfr/care-connect-chennai.git
cd care-connect-chennai
npm ci
cp .env.example .env
# Set the matching URL and publishable key for your development project.
npm run dev
```

PowerShell users can use `Copy-Item .env.example .env`. Required browser configuration:

```dotenv
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=your-publishable-key
```

Use a publishable client key, never a service-role key. Preview/staging targets have separate variables documented in `.env.example`. Invalid or missing configuration intentionally blocks the build.

Follow [Supabase setup](docs/supabase-setup.md) for database prerequisites. Migration/reconciliation and release runbooks require explicit environment selection; do not point development tools at production or seed real patient records.

## Checks

```bash
npm run test:unit
npm run typecheck
npm run typecheck:tests
npm run lint
npm run build
npx playwright test
```

The default Playwright configuration starts an isolated synthetic application and refuses an external base URL. Real-service and live-smoke suites are separate opt-in workflows. Unit tests, frontend checks and a synthetic build do not establish that production RLS, realtime delivery or booking concurrency have been validated against the live database.

## Deployment and documentation

The main branch is connected to Vercel. Review a PR and its checks before merging; even documentation changes can start a deployment. SQL and real-service verification have separate workflows and environment requirements.

- [Developer guide and dated deployment notes](DEVELOPMENT.md)
- [Authentication architecture](docs/auth-architecture.md)
- [Provider onboarding](docs/provider-onboarding.md)
- [Security gates](docs/security-gates.md)

Older architecture blueprints and dated reports describe the state at their original revision; current code and migrations take precedence. Existing Lovable integration and project history are retained. Dependencies and services retain their respective licenses; no repository-wide license grant is currently included.
