# Subscription Payment Deployment

## Files
- `migrations/0002_subscription_payments.sql`: D1 schema and inactive starter plans.
- `functions/api/subscriptions/[[path]].js`: authenticated API, manual review, SSLCommerz checkout/IPN validation.
- `subscription.html`: responsive checkout page for website and installable PWA.
- Existing Cloud Storage migration remains unchanged.

## Apply migration
From the repository root:
```bash
npx wrangler d1 execute businesshisab-cloud-db --remote --file=migrations/0002_subscription_payments.sql
```
Replace the database name with the exact existing D1 database name if different. The Pages binding must be named `DB`.

## Cloudflare Pages variables/secrets
Set in Workers & Pages → businesshisab → Settings → Variables and Secrets, then redeploy:
- `FIREBASE_API_KEY`: existing Firebase Web API key (used server-side for Identity Toolkit token lookup).
- `ADMIN_EMAIL`: the single Google email allowed to review payments and edit plan prices.
- `MANUAL_BKASH_NUMBER`, `MANUAL_NAGAD_NUMBER`, `MANUAL_ROCKET_NUMBER`: optional receiving merchant numbers.
- `SSLCOMMERZ_MODE`: `sandbox` for tests; `live` only after merchant approval.
- `SSLCOMMERZ_STORE_ID` and `SSLCOMMERZ_STORE_PASSWORD`: store as encrypted secrets, never in GitHub or browser code.

## Set prices
Open `https://businesshisab.pages.dev/subscription.html`, sign in using ADMIN_EMAIL, set the plan prices and activate the desired plans. Starter plans are deliberately inactive and price zero until configured.

## Manual payments
The payer enters payer mobile number and transaction ID. The Admin must independently confirm the exact amount and transaction in the official merchant app/portal before approving. Never ask for PIN or OTP. Use only merchant-approved business collection methods.

## Automatic payments
Obtain SSLCommerz merchant credentials and configure this IPN endpoint in the merchant panel:
`https://businesshisab.pages.dev/api/subscriptions/ipn`
Test in sandbox, including success, failed, cancelled, duplicate IPN, amount mismatch and risk cases. Switch to live only after merchant approval. Provider setup and transaction charges may apply.

## Android
The existing site is a PWA. Link to `/subscription.html` from app navigation; it uses the same Firebase login and API and works in an installed Android PWA while online. This does not create a separate native APK.

## Important
Before live use, test the API and payment flow, add rate limiting/monitoring and appropriate terms, privacy, cancellation and refund policies. Gateway integration is not a substitute for merchant approval or legal/compliance review.
