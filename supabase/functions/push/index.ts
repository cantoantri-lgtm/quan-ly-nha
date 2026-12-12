// Edge Function: đẩy thông báo của app lên điện thoại (Web Push, SQL 165).
// verify_jwt = false. Các lệnh (POST JSON):
//   {action:"key"}                        → {key} khoá công khai VAPID (tạo lần đầu, lưu push_config; khoá riêng không ra khỏi máy chủ)
//   {action:"send", token, id}            → đẩy thông báo notifications.id tới các máy người nhận đã bật (token = push_config.hook_token, chỉ trigger SQL biết)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import webpush from "npm:web-push@3.6.7";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

type Cfg = { vapid_public: string | null; vapid_private: string | null; hook_token: string };
async function config(): Promise<Cfg & { vapid_public: string; vapid_private: string }> {
  const { data } = await db.from("push_config").select("vapid_public, vapid_private, hook_token").eq("id", 1).single();
  const c = data as Cfg;
  if (c.vapid_public && c.vapid_private) return c as Cfg & { vapid_public: string; vapid_private: string };
  const k = webpush.generateVAPIDKeys();
  // chỉ ghi khi chưa có (hai lần gọi cùng lúc không ghi đè nhau)
  await db.from("push_config").update({ vapid_public: k.publicKey, vapid_private: k.privateKey }).eq("id", 1).is("vapid_public", null);
  const { data: again } = await db.from("push_config").select("vapid_public, vapid_private, hook_token").eq("id", 1).single();
  return again as Cfg & { vapid_public: string; vapid_private: string };
}

/** Thông báo → trang mở khi bấm (giống trang Thông báo trong app) */
function urlOf(t: string | null, id: string | null, customer: boolean) {
  switch (t) {
    case "task": return id ? `/viec/${id}` : "/thong-bao";
    case "project": return id ? `/du-an/${id}` : "/thong-bao";
    case "request": return id ? `/van-phong/${id}` : "/thong-bao";
    case "feedback": return id ? `/phan-anh/${id}` : "/thong-bao";
    case "customer": return customer ? "/thong-tin" : `/khach-hang/${id}`;
    case "bill": return customer ? "/thanh-toan-cua-toi" : "/thu-tien-khach";
    case "building_meter": return id ? `/toa/${id}/dien-nuoc` : "/thong-bao";
    case "building": return id ? `/toa/${id}` : "/thong-bao";
    case "vat_day": return "/hoa-don-gtgt";
    case "viewing": return "/lich-xem-phong";
    case "ota_booking": case "ota_message": return "/dat-phong-ota";
    default: return "/thong-bao";
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: { action?: string; token?: string; id?: string };
  try { body = await req.json(); } catch { return json({ error: "JSON không hợp lệ" }, 400); }
  try {
    const c = await config();
    if (body.action === "key") return json({ key: c.vapid_public });

    if (body.action === "send") {
      if (!body.token || body.token !== c.hook_token) return json({ error: "Sai mã" }, 401);
      const { data: n } = await db.from("notifications").select("id, user_id, title, body, entity_type, entity_id").eq("id", body.id ?? "").maybeSingle();
      if (!n) return json({ ok: true, sent: 0 });
      const [{ data: subs }, { data: prof }] = await Promise.all([
        db.from("push_subscriptions").select("id, endpoint, p256dh, auth, fail_count").eq("user_id", n.user_id),
        db.from("profiles").select("role").eq("id", n.user_id).maybeSingle(),
      ]);
      webpush.setVapidDetails("https://neo-nestly.vercel.app", c.vapid_public, c.vapid_private);
      const payload = JSON.stringify({
        title: String(n.title ?? "Thông báo").slice(0, 120),
        body: String(n.body ?? "").slice(0, 300),
        url: urlOf(n.entity_type, n.entity_id, prof?.role === "khach_hang"),
        tag: n.id,
      });
      let sent = 0;
      for (const s of subs ?? []) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 24 * 3600, urgency: "high" });
          sent++;
          await db.from("push_subscriptions").update({ last_ok_at: new Date().toISOString(), fail_count: 0 }).eq("id", s.id);
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode ?? 0;
          // 404 / 410: máy đã tắt nhận hoặc gỡ app → xoá; lỗi khác: đếm, quá 10 lần thì xoá
          if (code === 404 || code === 410 || s.fail_count >= 10) await db.from("push_subscriptions").delete().eq("id", s.id);
          else await db.from("push_subscriptions").update({ fail_count: s.fail_count + 1 }).eq("id", s.id);
        }
      }
      return json({ ok: true, sent });
    }
    return json({ error: "Lệnh không hợp lệ" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
