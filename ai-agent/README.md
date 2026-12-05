# Sera Business Hub — AI Agent foundation

This folder contains the first isolated AI backend. It does not modify the existing accounting pages or Firebase collections.

## What this stage provides
- Cloudflare Workers AI chat using `@cf/meta/llama-3.1-8b-instruct-fp8-fast`.
- Firebase ID-token verification (Google Secure Token signing keys).
- CORS allowlist for the production Pages site and the GitHub Pages origin.
- A chat-only endpoint: `POST /api/chat`.
- No Firebase business-data access and no transaction-writing tools yet.

## Deploy (Cloudflare dashboard)
1. Open **Workers & Pages** → **Create** → **Worker**.
2. Name it `sera-business-hub-ai`.
3. Open the Worker → **Settings** → **Bindings** → **Add** → **Workers AI**.
4. Set the binding variable name to `AI`.
5. Open **Edit code** and replace the starter code with `worker.js` from this folder, or deploy this folder using Wrangler.
6. Set the variable `FIREBASE_PROJECT_ID` to `sera-business-hub` under **Settings → Variables**.
7. Deploy and copy the Worker URL. Do not add any AI provider key to browser JavaScript.

## Local deployment with Wrangler
Requires Node.js and Wrangler:
```bash
cd ai-agent
npx wrangler deploy
```

## API contract
Request:
```http
POST /api/chat
Authorization: Bearer FIREBASE_ID_TOKEN
Content-Type: application/json
```
```json
{
  "messages": [
    { "role": "user", "content": "আজ ৫০০০ টাকা বিক্রি ও ২০০০ টাকা খরচ হয়েছে। লাভ কত?" }
  ]
}
```
Response:
```json
{ "answer": "নিট লাভ ৩,০০০ টাকা।", "user": { "uid": "firebase-user-id" } }
```

## Important limitations
- Workers AI Free has a daily neuron allowance, not unlimited free usage. Usage can stop when the daily allowance is exhausted.
- This first stage is an AI chat foundation only. It must not claim to have saved transactions or accessed private business records.
- Before adding agent actions, implement server-side authorization and Firestore rules so every query is constrained to the authenticated user's UID. Destructive or financial actions must require explicit confirmation.
- Test Google and Firebase sign-in on the deployed domain before enabling the AI UI.
