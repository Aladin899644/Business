const MAX_FILE = 50 * 1024 * 1024;
const TOTAL_QUOTA = 10 * 1024 * 1024 * 1024;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function cleanName(name) { return String(name || "file").replace(/[\\/\0-\x1f\x7f]/g, "_").slice(0, 180); }
function uid() { return crypto.randomUUID(); }
function hex(bytes) { return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join(""); }
async function sha256(value) { return hex(await crypto.subtle.digest("SHA-256", value)); }
async function hmac(key, value) {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(value)));
}
function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
async function b2Request(env, method, objectKey, bodyBytes = null, contentType = "") {
  const endpoint = String(env.B2_ENDPOINT || "").replace(/^https?:\\/\\//, "").replace(/\\/$/, "");
  const bucket = String(env.B2_BUCKET || "");
  const region = String(env.B2_REGION || "");
  if (!endpoint || !bucket || !region || !env.B2_KEY_ID || !env.B2_APPLICATION_KEY) throw new Error("Backblaze B2 settings are incomplete.");
  const path = "/" + awsEncode(bucket) + (objectKey ? "/" + objectKey.split("/").map(awsEncode).join("/") : "");
  const url = "https://" + endpoint + path;
  const payloadHash = await sha256(bodyBytes || new Uint8Array());
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\\.\\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalHeaders = "host:" + endpoint + "\\n" + "x-amz-content-sha256:" + payloadHash + "\\n" + "x-amz-date:" + amzDate + "\\n";
  const canonicalRequest = [method, path, "", canonicalHeaders, signedHeaders, payloadHash].join("\\n");
  const scope = dateStamp + "/" + region + "/s3/aws4_request";
  const stringToSign = "AWS4-HMAC-SHA256\\n" + amzDate + "\\n" + scope + "\\n" + await sha256(encoder.encode(canonicalRequest));
  const kDate = await hmac(encoder.encode("AWS4" + env.B2_APPLICATION_KEY), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, "s3");
  const kSigning = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSigning, stringToSign));
  const headers = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    "authorization": "AWS4-HMAC-SHA256 Credential=" + env.B2_KEY_ID + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature
  };
  if (contentType) headers["content-type"] = contentType;
  const response = await fetch(url, { method, headers, body: method === "PUT" ? bodyBytes : undefined });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("Backblaze storage request failed (" + response.status + "). " + detail.slice(0, 300));
  }
  return response;
}
async function userFromRequest(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return null;
  const response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(env.FIREBASE_API_KEY), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token })
  });
  if (!response.ok) return null;
  const user = (await response.json()).users?.[0];
  return user?.localId ? { uid: user.localId, email: String(user.email || "").toLowerCase(), name: user.displayName || "" } : null;
}
function isAdmin(user, env) { return Boolean(user.email && env.ADMIN_EMAIL && user.email === String(env.ADMIN_EMAIL).toLowerCase()); }
async function ownedFile(env, id, userId) {
  return env.DB.prepare("SELECT * FROM files WHERE id=? AND owner_uid=?").bind(id, userId).first();
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const action = parts.slice(2).join("/");
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });

  if (action.startsWith("share/") && request.method === "GET") {
    try {
      const token = action.slice(6);
      const share = await env.DB.prepare("SELECT s.expires_at,f.* FROM shares s JOIN files f ON f.id=s.file_id WHERE s.token=?").bind(token).first();
      if (!share || share.expires_at < Date.now()) return json({ error: "Share link expired or not found." }, 404);
      const object = await b2Request(env, "GET", share.object_key);
      return new Response(object.body, { headers: { "content-type": share.mime_type || "application/octet-stream", "content-disposition": "inline; filename*=UTF-8''" + encodeURIComponent(share.name), "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
    } catch (e) { return json({ error: e.message || "Storage error." }, 502); }
  }

  const user = await userFromRequest(request, env);
  if (!user) return json({ error: "Please sign in first." }, 401);

  if (action === "me" && request.method === "GET") {
    const used = await env.DB.prepare("SELECT COALESCE(SUM(size),0) AS bytes FROM files").first();
    return json({ user: { email: user.email, name: user.name, admin: isAdmin(user, env) }, usedBytes: used.bytes, quotaBytes: TOTAL_QUOTA });
  }
  if (action === "files" && request.method === "GET") {
    const parent = url.searchParams.get("parent") || "";
    const files = await env.DB.prepare("SELECT id,name,mime_type,size,parent_id,created_at FROM files WHERE owner_uid=? AND COALESCE(parent_id,'')=? ORDER BY created_at DESC").bind(user.uid, parent).all();
    const folders = await env.DB.prepare("SELECT id,name,parent_id,created_at FROM folders WHERE owner_uid=? AND COALESCE(parent_id,'')=? ORDER BY name").bind(user.uid, parent).all();
    return json({ files: files.results, folders: folders.results });
  }
  if (action === "folders" && request.method === "POST") {
    const body = await request.json(); const name = cleanName(body.name).trim(); const parent = body.parentId || null;
    if (!name || name === "file") return json({ error: "Folder name required." }, 400);
    if (parent && !await env.DB.prepare("SELECT id FROM folders WHERE id=? AND owner_uid=?").bind(parent, user.uid).first()) return json({ error: "Parent folder not found." }, 404);
    const id = uid(); await env.DB.prepare("INSERT INTO folders(id,owner_uid,name,parent_id,created_at) VALUES(?,?,?,?,?)").bind(id, user.uid, name, parent, Date.now()).run();
    return json({ id, name }, 201);
  }
  if (action === "upload" && request.method === "POST") {
    const name = cleanName(url.searchParams.get("name")); const parent = url.searchParams.get("parent") || null; const mime = request.headers.get("content-type") || "application/octet-stream";
    const bytes = await request.arrayBuffer(); const size = bytes.byteLength;
    if (!size || size > MAX_FILE) return json({ error: "File must be between 1 byte and 50 MB." }, 413);
    if (parent && !await env.DB.prepare("SELECT id FROM folders WHERE id=? AND owner_uid=?").bind(parent, user.uid).first()) return json({ error: "Folder not found." }, 404);
    const usage = await env.DB.prepare("SELECT COALESCE(SUM(size),0) AS bytes FROM files").first();
    if (usage.bytes + size > TOTAL_QUOTA) return json({ error: "The shared 10 GB storage quota is full." }, 413);
    const id = uid(), key = user.uid + "/" + id;
    try {
      await b2Request(env, "PUT", key, bytes, mime);
      await env.DB.prepare("INSERT INTO files(id,owner_uid,name,mime_type,size,object_key,parent_id,created_at) VALUES(?,?,?,?,?,?,?,?)").bind(id, user.uid, name, mime, size, key, parent, Date.now()).run();
    } catch (e) {
      try { await b2Request(env, "DELETE", key); } catch {}
      return json({ error: e.message || "Upload failed." }, 502);
    }
    return json({ id, name, size }, 201);
  }
  if ((action.startsWith("download/") || action.startsWith("preview/")) && request.method === "GET") {
    const preview = action.startsWith("preview/"); const id = action.slice(preview ? 8 : 9); const file = await ownedFile(env, id, user.uid);
    if (!file) return json({ error: "File not found." }, 404);
    try {
      const object = await b2Request(env, "GET", file.object_key);
      return new Response(object.body, { headers: { "content-type": file.mime_type || "application/octet-stream", "content-disposition": (preview ? "inline" : "attachment") + "; filename*=UTF-8''" + encodeURIComponent(file.name), "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
    } catch (e) { return json({ error: e.message || "Download failed." }, 502); }
  }
  if (action.startsWith("delete/") && request.method === "DELETE") {
    const id = action.slice(7), file = await ownedFile(env, id, user.uid); if (!file) return json({ error: "File not found." }, 404);
    try { await b2Request(env, "DELETE", file.object_key); } catch (e) { return json({ error: e.message || "Delete failed." }, 502); }
    await env.DB.batch([env.DB.prepare("DELETE FROM shares WHERE file_id=?").bind(id), env.DB.prepare("DELETE FROM files WHERE id=? AND owner_uid=?").bind(id, user.uid)]);
    return json({ ok: true });
  }
  if (action.startsWith("share/") && request.method === "POST") {
    const id = action.slice(6), file = await ownedFile(env, id, user.uid); if (!file) return json({ error: "File not found." }, 404);
    const token = uid() + uid().replace(/-/g, ""), expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
    await env.DB.prepare("INSERT INTO shares(token,file_id,owner_uid,expires_at,created_at) VALUES(?,?,?,?,?)").bind(token, id, user.uid, expires, Date.now()).run();
    return json({ url: url.origin + "/api/cloud/share/" + token, expiresAt: expires });
  }
  if (action === "admin" && request.method === "GET") {
    if (!isAdmin(user, env)) return json({ error: "Admin access required." }, 403);
    const [totals, users, latest] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS files,COALESCE(SUM(size),0) AS bytes FROM files").first(),
      env.DB.prepare("SELECT owner_uid,COUNT(*) AS files,COALESCE(SUM(size),0) AS bytes,MAX(created_at) AS last_upload FROM files GROUP BY owner_uid ORDER BY bytes DESC LIMIT 100").all(),
      env.DB.prepare("SELECT name,mime_type,size,owner_uid,created_at FROM files ORDER BY created_at DESC LIMIT 50").all()
    ]);
    return json({ totals, users: users.results, latest: latest.results });
  }
  return json({ error: "Not found." }, 404);
}
