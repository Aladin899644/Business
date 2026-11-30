const MAX_FILE = 50 * 1024 * 1024;
const TOTAL_QUOTA = 10 * 1024 * 1024 * 1024;
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function cleanName(name) { return String(name || "file").replace(/[\\/\0-\x1f\x7f]/g, "_").slice(0, 180); }
function uid() { return crypto.randomUUID(); }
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
    const token = action.slice(6);
    const share = await env.DB.prepare("SELECT s.expires_at,f.* FROM shares s JOIN files f ON f.id=s.file_id WHERE s.token=?").bind(token).first();
    if (!share || share.expires_at < Date.now()) return json({ error: "Share link expired or not found." }, 404);
    const object = await env.CLOUD_FILES.get(share.object_key);
    if (!object) return json({ error: "File not found." }, 404);
    return new Response(object.body, { headers: { "content-type": share.mime_type || "application/octet-stream", "content-disposition": "inline; filename*=UTF-8''" + encodeURIComponent(share.name), "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
  }
  const user = await userFromRequest(request, env);
  if (!user) return json({ error: "Please sign in first." }, 401);
  if (action === "me" && request.method === "GET") {
    const used = await env.DB.prepare("SELECT COALESCE(SUM(size),0) AS bytes FROM files").first();
    return json({ user: { email: user.email, name: user.name, admin: isAdmin(user, env) }, usedBytes: used.bytes, quotaBytes: TOTAL_QUOTA });
  }
  if (action === "files" && request.method === "GET") {
    const parent = url.searchParams.get("parent") || "";
    const files = await env.DB.prepare("SELECT id,name,mime_type,size,parent_id,created_at FROM files WHERE owner_uid=? AND COALESCE(parent_id,'')=? ORDER BY created_at DESC").bind(user.uid,parent).all();
    const folders = await env.DB.prepare("SELECT id,name,parent_id,created_at FROM folders WHERE owner_uid=? AND COALESCE(parent_id,'')=? ORDER BY name").bind(user.uid,parent).all();
    return json({ files: files.results, folders: folders.results });
  }
  if (action === "folders" && request.method === "POST") {
    const body = await request.json(); const name = cleanName(body.name).trim(); const parent = body.parentId || null;
    if (!name || name === "file") return json({ error: "Folder name required." },400);
    if (parent && !await env.DB.prepare("SELECT id FROM folders WHERE id=? AND owner_uid=?").bind(parent,user.uid).first()) return json({ error: "Parent folder not found." },404);
    const id=uid(); await env.DB.prepare("INSERT INTO folders(id,owner_uid,name,parent_id,created_at) VALUES(?,?,?,?,?)").bind(id,user.uid,name,parent,Date.now()).run();
    return json({ id,name },201);
  }
  if (action === "upload" && request.method === "POST") {
    const name=cleanName(url.searchParams.get("name")); const parent=url.searchParams.get("parent") || null; const mime=request.headers.get("content-type") || "application/octet-stream"; const size=Number(url.searchParams.get("size") || request.headers.get("content-length") || 0);
    if (!size || size>MAX_FILE) return json({ error: "File must be between 1 byte and 50 MB." },413);
    if (parent && !await env.DB.prepare("SELECT id FROM folders WHERE id=? AND owner_uid=?").bind(parent,user.uid).first()) return json({ error: "Folder not found." },404);
    const usage=await env.DB.prepare("SELECT COALESCE(SUM(size),0) AS bytes FROM files").first();
    if (usage.bytes+size>TOTAL_QUOTA) return json({ error: "The shared 10 GB storage quota is full." },413);
    const id=uid(), key=user.uid+"/"+id;
    await env.CLOUD_FILES.put(key,request.body,{httpMetadata:{contentType:mime}});
    await env.DB.prepare("INSERT INTO files(id,owner_uid,name,mime_type,size,object_key,parent_id,created_at) VALUES(?,?,?,?,?,?,?,?)").bind(id,user.uid,name,mime,size,key,parent,Date.now()).run();
    return json({id,name,size},201);
  }
  if ((action.startsWith("download/") || action.startsWith("preview/")) && request.method === "GET") {
    const preview=action.startsWith("preview/"); const id=action.slice(preview?8:9); const file=await ownedFile(env,id,user.uid);
    if (!file) return json({error:"File not found."},404);
    const object=await env.CLOUD_FILES.get(file.object_key); if(!object)return json({error:"File data missing."},404);
    return new Response(object.body,{headers:{"content-type":file.mime_type||"application/octet-stream","content-disposition":(preview?"inline":"attachment")+"; filename*=UTF-8''"+encodeURIComponent(file.name),"cache-control":"private, no-store","x-content-type-options":"nosniff"}});
  }
  if (action.startsWith("delete/") && request.method === "DELETE") {
    const id=action.slice(7),file=await ownedFile(env,id,user.uid); if(!file)return json({error:"File not found."},404);
    await env.CLOUD_FILES.delete(file.object_key);
    await env.DB.batch([env.DB.prepare("DELETE FROM shares WHERE file_id=?").bind(id),env.DB.prepare("DELETE FROM files WHERE id=? AND owner_uid=?").bind(id,user.uid)]);
    return json({ok:true});
  }
  if (action.startsWith("share/") && request.method === "POST") {
    const id=action.slice(6),file=await ownedFile(env,id,user.uid); if(!file)return json({error:"File not found."},404);
    const token=uid()+uid().replace(/-/g,""),expires=Date.now()+7*24*60*60*1000;
    await env.DB.prepare("INSERT INTO shares(token,file_id,owner_uid,expires_at,created_at) VALUES(?,?,?,?,?)").bind(token,id,user.uid,expires,Date.now()).run();
    return json({url:url.origin+"/api/cloud/share/"+token,expiresAt:expires});
  }
  if (action === "admin" && request.method === "GET") {
    if(!isAdmin(user,env))return json({error:"Admin access required."},403);
    const [totals,users,latest]=await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS files,COALESCE(SUM(size),0) AS bytes FROM files").first(),
      env.DB.prepare("SELECT owner_uid,COUNT(*) AS files,COALESCE(SUM(size),0) AS bytes,MAX(created_at) AS last_upload FROM files GROUP BY owner_uid ORDER BY bytes DESC LIMIT 100").all(),
      env.DB.prepare("SELECT name,mime_type,size,owner_uid,created_at FROM files ORDER BY created_at DESC LIMIT 50").all()
    ]);
    return json({totals,users:users.results,latest:latest.results});
  }
  return json({error:"Not found."},404);
}