# LPU Shuttle

## Running on Netlify

On Netlify the website is served as static files and the API (`/api/*` and `/config.js`) runs as a Netlify Function in `netlify/functions/api.mts`. Accounts, sessions, bookings, rides, wallet transactions and lost & found reports are stored in Netlify Database (managed Postgres), so they survive redeploys. The table definitions live in `db/schema.ts`, and the migrations in `netlify/database/migrations/` are applied automatically on every deploy. No build command or extra setup is needed.

Optional environment variables: `GOOGLE_MAPS_API_KEY`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`. Test wallet top-ups are available until Razorpay keys are set (or `NODE_ENV` is set to `production`).

Run it locally with `netlify dev`.

## Legacy: Render Free Web Service

The original `server.js` below is kept for reference; the Netlify deployment does not use it.

This is the web version of LPU Shuttle. It uses Node.js and its built-in SQLite module, so there is no Twilio, Neon, Supabase, paid database, or npm database package to configure.

## Features

- Username and password sign-up/sign-in (OTP removed).
- Passwords are stored as salted scrypt hashes, not plain text.
- Built-in SQLite database is created automatically on first start.
- Node.js serves the website and API from one Render Web Service.
- No external database credentials are required.

## Deploy on Render Free

1. Extract this ZIP.
2. Create a GitHub repository and upload the *contents* of this folder (including `package.json`, `package-lock.json`, `render.yaml`, `server.js`, and `public/`).
3. In Render, choose **New + → Web Service** and connect the repository.
4. If Render asks for settings, use:
   - Runtime: **Node**
   - Branch: **main** (or the branch you uploaded)
   - Root Directory: leave blank
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: **Free**
5. Deploy. Render provides an `onrender.com` URL.

The included `render.yaml` pins Node.js 22.13.0 and selects the Free plan. The app uses `node:sqlite`, which requires Node.js 22.5 or later.

## Important: free-plan data storage

The app creates `lpu-shuttle.sqlite` automatically in its project directory. This works without a paid disk or external database, but Render Free uses an ephemeral filesystem. **Accounts, bookings, wallet data, and other saved app data can be lost when the service is redeployed, restarted, or its instance is replaced.** This setup is suitable for a demo/project presentation, not for dependable long-term user records. Persistent storage on Render requires a persistent disk, or you would need an external database.

## Run locally

Install Node.js 22.13 or newer, then run:

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Security and production notes

- Use HTTPS (Render's generated URL provides HTTPS).
- Do not commit `.env` files, credentials, or your local SQLite database.
- The project contains demo shuttle locations and simulated cart movement; verify all campus coordinates and operational details before real use.
- Payment-related demo flows are not a live payment integration. Configure and verify a payment provider before accepting real money.
