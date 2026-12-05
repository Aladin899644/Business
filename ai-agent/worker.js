const MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
const SYSTEM_PROMPT = `তুমি সেরা বিজনেস হাবের বাংলা-ইংরেজি ব্যবসায়িক সহকারী। ব্যবহারকারীর প্রশ্নের স্পষ্ট, বাস্তবসম্মত উত্তর দাও। আয়, ব্যয়, লাভ বা পাওনার হিসাব কেবল ব্যবহারকারীর দেওয়া তথ্য থেকে করো; তথ্য না থাকলে অনুমান কোরো না। এই প্রাথমিক সংস্করণে তুমি শুধু পরামর্শ ও গণনা করতে পারবে—কোনো Firebase ডেটা পড়া, লেখা, পরিবর্তন বা মুছতে পারবে না। আর্থিক লেনদেন সম্পন্ন হয়েছে বলে দাবি করবে না।`;

let jwksCache = null;
let jwksExpiresAt = 0;

function json(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type",
      "vary": "Origin"
    }
  });
}

function allowedOrigin(origin) {
  return new Set([
    "https://businesshisab.pages.dev",
    "https://aladin899644.github.io",
    "http://localhost:8787",
    "http://127.0.0.1:8787"
  ]).has(origin);
}

function decodeBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

async function getGoogleKeys() {
  if (jwksCache && Date.now() < jwksExpiresAt) return jwksCache;
  const response = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  if (!response.ok) throw new Error("Firebase signing keys unavailable");
  const data = await response.json();
  jwksCache = data.keys || [];
  jwksExpiresAt = Date.now() + 60 * 60 * 1000;
  return jwksCache;
}

async function verifyFirebaseToken(token, projectId) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid token");
  const header = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1])));
  if (header.alg !== "RS256" || !header.kid) throw new Error("Invalid token algorithm");
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== projectId || claims.iss !== `https://securetoken.google.com/${projectId}` ||
      !claims.sub || claims.sub.length > 128 || !claims.exp || claims.exp <= now ||
      !claims.iat || claims.iat > now + 300 || !claims.auth_time || claims.auth_time > now + 300) {
    throw new Error("Token claims invalid");
  }
  const jwks = await getGoogleKeys();
  const jwk = jwks.find(key => key.kid === header.kid);
  if (!jwk) throw new Error("Signing key not found");
  const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const signature = decodeBase64Url(parts[2]);
  const data = new TextEncoder().encode(parts[0] + "." + parts[1]);
  if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, signature, data)) {
    throw new Error("Token signature invalid");
  }
  return { uid: claims.sub, email: claims.email || null };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (!allowedOrigin(origin)) return json({ error: "Origin not allowed" }, 403);
    if (request.method === "OPTIONS") return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "86400",
        "vary": "Origin"
      }
    });
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/chat") {
      return json({ error: "Not found" }, 404, origin);
    }
    try {
      const authorization = request.headers.get("Authorization") || "";
      const match = authorization.match(/^Bearer (.+)$/i);
      if (!match) return json({ error: "Firebase sign-in required" }, 401, origin);
      const user = await verifyFirebaseToken(match[1], env.FIREBASE_PROJECT_ID || "sera-business-hub");
      const body = await request.json();
      if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 12) {
        return json({ error: "messages must contain 1 to 12 entries" }, 400, origin);
      }
      const messages = body.messages.map(item => {
        if (!item || !["user", "assistant"].includes(item.role) || typeof item.content !== "string" ||
            item.content.length < 1 || item.content.length > 3000) throw new Error("Invalid message");
        return { role: item.role, content: item.content };
      });
      if (messages[messages.length - 1].role !== "user") {
        return json({ error: "The last message must be from the user" }, 400, origin);
      }
      const result = await env.AI.run(MODEL, {
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
        max_tokens: 700,
        temperature: 0.35
      });
      const answer = result?.response || result?.result?.response || result?.output_text;
      if (typeof answer !== "string" || !answer.trim()) {
        return json({ error: "AI returned an empty response" }, 502, origin);
      }
      return json({ answer: answer.trim(), user: { uid: user.uid } }, 200, origin);
    } catch (error) {
      const message = error?.message || "Unexpected error";
      const status = /token|firebase|signing key/i.test(message) ? 401 : 500;
      return json({ error: status === 401 ? "Authentication failed. Please sign in again." : "AI service is temporarily unavailable." }, status, origin);
    }
  }
};
