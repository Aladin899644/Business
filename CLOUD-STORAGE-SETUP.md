# Cloud Storage setup for businesshisab.pages.dev

This adds a private Cloudflare R2-backed file manager at /cloud/ and API routes at /api/cloud/*.

## Cloudflare resources
1. Create an R2 bucket named businesshisab-cloud-files. Keep it private; do not enable public access.
2. Create a D1 database named businesshisab-cloud-db.
3. Apply migrations/0001_cloud_storage.sql with Wrangler or the D1 console.
4. In Pages project businesshisab > Settings > Bindings, add R2 binding CLOUD_FILES and D1 binding DB.
5. Add Pages environment variables FIREBASE_API_KEY (the web API key for Firebase project sera-business-hub) and ADMIN_EMAIL (your exact Google login email).
6. Redeploy Pages after adding bindings and variables.
7. Open https://businesshisab.pages.dev/cloud/

## D1 schema
Run: npx wrangler d1 execute businesshisab-cloud-db --remote --file=migrations/0001_cloud_storage.sql

## Important
- The R2 bucket is private. Never publish it or put R2 secret keys in browser code.
- Firebase Authentication verifies the existing Google sign-in. The API validates Firebase ID tokens with Firebase Identity Toolkit.
- Files are private to their owner. Share links are bearer links that expire after 7 days.
- This first version accepts files up to 50 MB each and enforces a shared 10 GB total quota.
- R2 free tier is 10 GB-month; exceeding free allowances can incur charges.
- Set ADMIN_EMAIL in Pages environment variables; do not commit it.
- Test with two Google accounts before production use.
