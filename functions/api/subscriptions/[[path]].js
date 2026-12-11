const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
});
const now = () => Date.now();
const uid = () => "SH" + crypto.randomUUID().replace(/-/g, "").slice(0, 26).toUpperCase();
const text = (v, max = 180) => String(v ?? "").trim().slice(0, max);

async function userFromRequest(request, env) {
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || !env.FIREBASE_API_KEY) return null;
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(env.FIREBASE_API_KEY), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token })
  });
  if (!r.ok) return null;
  const u = (await r.json()).users?.[0];
  return u?.localId ? { uid: u.localId, email: String(u.email || "").toLowerCase(), name: u.displayName || "" } : null;
}
const isAdmin = (u, env) => Boolean(u?.email && env.ADMIN_EMAIL && u.email === String(env.ADMIN_EMAIL).toLowerCase());
const moneyPaisa = value => {
  const s = String(value ?? "").trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) return null;
  const [a,b=""] = s.split(".");
  return Number(a) * 100 + Number((b + "00").slice(0,2));
};
const asAmount = paisa => (Number(paisa) / 100).toFixed(2);
const planById = (env, id) => env.DB.prepare("SELECT * FROM subscription_plans WHERE id=? AND active=1 AND price_paisa>0").bind(id).first();

async function activateSubscription(env, order) {
  // Calculate the extension from the current active expiry. The guarded order transition
  // makes repeat callbacks/admin clicks idempotent: only the request that changes pending -> paid
  // can write the subscription row.
  const stamp = now();
  const current = await env.DB.prepare("SELECT end_at FROM user_subscriptions WHERE user_uid=? AND status='active'").bind(order.user_uid).first();
  const start = current && current.end_at > stamp ? current.end_at : stamp;
  const plan = await env.DB.prepare("SELECT duration_days FROM subscription_plans WHERE id=?").bind(order.plan_id).first();
  if (!plan) throw new Error("Subscription plan not found.");
  const end = start + Number(plan.duration_days) * 86400000;
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE subscription_payment_orders SET status='paid',verified_at=?,updated_at=? WHERE id=? AND status IN ('pending_manual','gateway_pending')").bind(stamp, stamp, order.id),
    env.DB.prepare(`INSERT INTO user_subscriptions(user_uid,plan_id,order_id,status,start_at,end_at,updated_at)
      SELECT ?,?,?,'active',?,?,?
      WHERE EXISTS (SELECT 1 FROM subscription_payment_orders WHERE id=? AND status='paid' AND verified_at=?)
      ON CONFLICT(user_uid) DO UPDATE SET plan_id=excluded.plan_id,order_id=excluded.order_id,status='active',
      start_at=excluded.start_at,end_at=excluded.end_at,updated_at=excluded.updated_at`)
      .bind(order.user_uid, order.plan_id, order.id, start, end, stamp, order.id, stamp)
  ]);
  if (!results?.[0]?.meta?.changes) {
    const existing = await env.DB.prepare("SELECT status FROM subscription_payment_orders WHERE id=?").bind(order.id).first();
    if (existing?.status !== "paid") throw new Error("Payment order could not be activated.");
  }
}

async function validateSslcommerz(env, valId) {
  const sandbox = String(env.SSLCOMMERZ_MODE || "sandbox").toLowerCase() !== "live";
  const base = sandbox ? "https://sandbox.sslcommerz.com" : "https://securepay.sslcommerz.com";
  const url = new URL(base + "/validator/api/validationserverAPI.php");
  url.searchParams.set("val_id", valId);
  url.searchParams.set("store_id", env.SSLCOMMERZ_STORE_ID || "");
  url.searchParams.set("store_passwd", env.SSLCOMMERZ_STORE_PASSWORD || "");
  url.searchParams.set("format", "json");
  const r = await fetch(url.toString());
  if (!r.ok) throw new Error("Gateway validation request failed.");
  return r.json();
}
async function verifyGatewayOrder(env, tranId, valId) {
  if (!tranId || !valId) throw new Error("Missing gateway transaction reference.");
  const order = await env.DB.prepare("SELECT * FROM subscription_payment_orders WHERE id=? AND mode='automatic'").bind(tranId).first();
  if (!order) throw new Error("Payment order not found.");
  if (order.status === "paid") return order;
  if (order.status !== "gateway_pending") throw new Error("Payment order is not pending.");
  const v = await validateSslcommerz(env, valId);
  const valid = String(v.status || "").toUpperCase() === "VALID" || String(v.status || "").toUpperCase() === "VALIDATED";
  const amount = moneyPaisa(v.amount);
  if (!valid || String(v.tran_id) !== order.id || amount !== Number(order.amount_paisa) ||
      String(v.currency || "").toUpperCase() !== "BDT" || String(v.risk_level || "0") !== "0") {
    throw new Error("Gateway validation did not match this order.");
  }
  await env.DB.prepare("UPDATE subscription_payment_orders SET provider_val_id=?,provider_tran_id=?,updated_at=? WHERE id=? AND status='gateway_pending'")
    .bind(text(valId, 80), text(v.bank_tran_id || v.tran_id, 100), now(), order.id).run();
  await activateSubscription(env, order);
  return order;
}
async function getBody(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(await request.text()));
  return request.json();
}

export async function onRequest({ request, env }) {
  if (!env.DB) return json({ error: "D1 binding DB is missing." }, 503);
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/subscriptions\/?/, "").replace(/\/$/, "");
  const method = request.method.toUpperCase();

  // Gateway callbacks and IPN are server-to-server/public endpoints. Always validate with the gateway.
  if (path === "ipn" && method === "POST") {
    try {
      const body = await getBody(request);
      if (String(body.status || "").toUpperCase() !== "VALID") return json({ received: true, ignored: true });
      await verifyGatewayOrder(env, text(body.tran_id, 40), text(body.val_id, 100));
      return json({ received: true });
    } catch (e) { return json({ error: e.message || "IPN verification failed." }, 400); }
  }
  if (path.startsWith("callback/") && method === "POST") {
    const kind = path.split("/")[1];
    try {
      const body = await getBody(request);
      const tranId = text(body.tran_id, 40);
      if (kind === "success") await verifyGatewayOrder(env, tranId, text(body.val_id, 100));
      else if (tranId) await env.DB.prepare("UPDATE subscription_payment_orders SET status=?,updated_at=? WHERE id=? AND status='gateway_pending'")
        .bind(kind === "cancel" ? "cancelled" : "failed", now(), tranId).run();
    } catch (e) {
      const dest = new URL("/subscription.html?payment=verification_failed", url.origin);
      return Response.redirect(dest.toString(), 303);
    }
    return Response.redirect(new URL("/subscription.html?payment=" + (kind === "success" ? "verified" : kind), url.origin).toString(), 303);
  }

  const user = await userFromRequest(request, env);
  if (!user) return json({ error: "প্রথমে Google দিয়ে লগইন করুন।" }, 401);

  if (path === "plans" && method === "GET") {
    const plans = await env.DB.prepare("SELECT id,title_bn,title_en,duration_days,price_paisa,currency FROM subscription_plans WHERE active=1 AND price_paisa>0 ORDER BY duration_days").all();
    const methods = [];
    if (env.MANUAL_BKASH_NUMBER) methods.push({ id: "bkash", label: "bKash", number: env.MANUAL_BKASH_NUMBER });
    if (env.MANUAL_NAGAD_NUMBER) methods.push({ id: "nagad", label: "Nagad", number: env.MANUAL_NAGAD_NUMBER });
    if (env.MANUAL_ROCKET_NUMBER) methods.push({ id: "rocket", label: "Rocket", number: env.MANUAL_ROCKET_NUMBER });
    return json({ plans: plans.results, manualMethods: methods, automaticAvailable: Boolean(env.SSLCOMMERZ_STORE_ID && env.SSLCOMMERZ_STORE_PASSWORD) });
  }

  if (path === "me" && method === "GET") {
    const [sub, orders] = await Promise.all([
      env.DB.prepare(`SELECT s.*,p.title_bn,p.title_en FROM user_subscriptions s JOIN subscription_plans p ON p.id=s.plan_id WHERE s.user_uid=?`).bind(user.uid).first(),
      env.DB.prepare("SELECT id,plan_id,amount_paisa,method,mode,status,created_at,verified_at,admin_note FROM subscription_payment_orders WHERE user_uid=? ORDER BY created_at DESC LIMIT 20").bind(user.uid).all()
    ]);
    return json({ subscription: sub || null, orders: orders.results });
  }

  if (path === "manual" && method === "POST") {
    try {
      const body = await request.json();
      const plan = await planById(env, text(body.planId, 40));
      const methodId = text(body.method, 20);
      const allowed = { bkash: env.MANUAL_BKASH_NUMBER, nagad: env.MANUAL_NAGAD_NUMBER, rocket: env.MANUAL_ROCKET_NUMBER };
      if (!plan) return json({ error: "এই Subscription plan বর্তমানে চালু নেই।" }, 400);
      if (!allowed[methodId]) return json({ error: "এই Manual payment method সেটআপ করা হয়নি।" }, 400);
      const trx = text(body.transactionId, 100);
      const payer = text(body.payerAccount, 30);
      if (trx.length < 5 || !/^01\d{9}$/.test(payer)) return json({ error: "সঠিক Transaction ID এবং ১১ সংখ্যার মোবাইল নম্বর দিন।" }, 400);
      const id = uid();
      await env.DB.prepare(`INSERT INTO subscription_payment_orders
        (id,user_uid,user_email,plan_id,amount_paisa,currency,method,mode,status,payer_account,customer_trx_id,created_at,updated_at)
        VALUES(?,?,?,?,?,'BDT',?,'manual','pending_manual',?,?,?,?)`)
        .bind(id,user.uid,user.email,plan.id,plan.price_paisa,methodId,payer,trx,now(),now()).run();
      return json({ ok: true, orderId: id, status: "pending_manual", amountPaisa: plan.price_paisa }, 201);
    } catch (e) { return json({ error: e.message?.includes("UNIQUE") ? "এই Transaction ID আগে জমা দেওয়া হয়েছে।" : (e.message || "Request save failed.") }, 400); }
  }

  if (path === "automatic" && method === "POST") {
    if (!env.SSLCOMMERZ_STORE_ID || !env.SSLCOMMERZ_STORE_PASSWORD) return json({ error: "Automatic payment এখনো merchant credentials দিয়ে configure করা হয়নি।" }, 503);
    try {
      const body = await request.json();
      const plan = await planById(env, text(body.planId, 40));
      const customerPhone = text(body.phone, 11);
      if (!/^01[3-9]\\d{8}$/.test(customerPhone)) return json({ error: "Automatic payment-এর জন্য সঠিক বাংলাদেশি মোবাইল নম্বর দিন।" }, 400);
      if (!plan) return json({ error: "এই Subscription plan বর্তমানে চালু নেই।" }, 400);
      const id = uid(), sandbox = String(env.SSLCOMMERZ_MODE || "sandbox").toLowerCase() !== "live";
      await env.DB.prepare(`INSERT INTO subscription_payment_orders
        (id,user_uid,user_email,plan_id,amount_paisa,currency,method,mode,status,created_at,updated_at)
        VALUES(?,?,?,?,?,'BDT','sslcommerz','automatic','gateway_pending',?,?)`)
        .bind(id,user.uid,user.email,plan.id,plan.price_paisa,now(),now()).run();
      const base = url.origin;
      const params = new URLSearchParams({
        store_id: env.SSLCOMMERZ_STORE_ID, store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
        total_amount: asAmount(plan.price_paisa), currency: "BDT", tran_id: id,
        success_url: base + "/api/subscriptions/callback/success",
        fail_url: base + "/api/subscriptions/callback/fail",
        cancel_url: base + "/api/subscriptions/callback/cancel",
        ipn_url: base + "/api/subscriptions/ipn",
        cus_name: text(user.name || user.email, 60), cus_email: user.email,
        cus_add1: "Bangladesh", cus_city: "Dhaka", cus_country: "Bangladesh",
        cus_phone: customerPhone, shipping_method: "NO",
        product_name: text(plan.title_en, 100), product_category: "Subscription",
        product_profile: "non-physical-goods"
      });
      const endpoint = sandbox ? "https://sandbox.sslcommerz.com/gwprocess/v4/api.php" : "https://securepay.sslcommerz.com/gwprocess/v4/api.php";
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: params });
      const result = await response.json();
      if (!response.ok || result.status !== "SUCCESS" || !result.GatewayPageURL) {
        await env.DB.prepare("UPDATE subscription_payment_orders SET status='failed',updated_at=? WHERE id=?").bind(now(),id).run();
        return json({ error: "Gateway checkout তৈরি করা যায়নি। Merchant setup পরীক্ষা করুন।" }, 502);
      }
      return json({ ok: true, orderId: id, checkoutUrl: result.GatewayPageURL });
    } catch (e) { return json({ error: e.message || "Automatic payment failed." }, 400); }
  }

  if (path.startsWith("admin/")) {
    if (!isAdmin(user, env)) return json({ error: "Admin access required." }, 403);
    const action = path.slice(6);
    if (action === "pending" && method === "GET") {
      const rows = await env.DB.prepare(`SELECT o.*,p.title_bn FROM subscription_payment_orders o
        JOIN subscription_plans p ON p.id=o.plan_id WHERE o.status='pending_manual' ORDER BY o.created_at ASC LIMIT 100`).all();
      return json({ pending: rows.results });
    }
    if (action === "review" && method === "POST") {
      const body = await request.json(), id = text(body.orderId, 50), decision = text(body.decision, 10);
      const order = await env.DB.prepare("SELECT * FROM subscription_payment_orders WHERE id=? AND mode='manual' AND status='pending_manual'").bind(id).first();
      if (!order || !["approve","reject"].includes(decision)) return json({ error: "Pending payment পাওয়া যায়নি।" }, 404);
      if (decision === "approve") {
        await activateSubscription(env, order);
      } else {
        await env.DB.prepare("UPDATE subscription_payment_orders SET status='rejected',admin_note=?,updated_at=? WHERE id=? AND status='pending_manual'")
          .bind(text(body.note,250),now(),id).run();
      }
      return json({ ok: true, status: decision === "approve" ? "paid" : "rejected" });
    }
    if (action === "plans" && method === "GET") {
      const rows = await env.DB.prepare("SELECT * FROM subscription_plans ORDER BY duration_days").all();
      return json({ plans: rows.results });
    }
    if (action === "plans" && method === "POST") {
      const body = await request.json(), id = text(body.planId,40), price = moneyPaisa(body.priceTaka);
      const active = body.active === true;
      if (price === null || (active && price < 1000)) return json({ error: "সঠিক মূল্য দিন; Gateway-এর জন্য ন্যূনতম ৳১০।" },400);
      const result = await env.DB.prepare("UPDATE subscription_plans SET price_paisa=?,active=?,updated_at=? WHERE id=?")
        .bind(price,active ? 1 : 0,now(),id).run();
      if (!result.meta.changes) return json({ error: "Plan পাওয়া যায়নি।" },404);
      return json({ ok:true });
    }
  }
  return json({ error: "Not found." }, 404);
}
