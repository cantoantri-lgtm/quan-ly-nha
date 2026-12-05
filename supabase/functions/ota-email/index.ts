// Edge Function: nhận email đặt phòng ezCloud từ Google Apps Script chạy trong Gmail neonestly@gmail.com.
// verify_jwt = false: Apps Script không có JWT, thay bằng mã kết nối (ota_connect.token, SQL 146).
// Các lệnh (POST JSON, luôn kèm "token"):
//   {action:"check", ids:[gmail id…]}      → {need:[id chưa có]}   (để script chỉ gửi email mới)
//   {action:"push", messages:[{id, date, from, subject, html, text}]} → lưu email gốc, đọc, cập nhật ota_bookings
//   {action:"reparse"}                     → đọc lại toàn bộ email đã lưu (khi sửa bộ đọc)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { parseEzcloud, type Parsed } from "./parse.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

type Msg = { id: string; date: string; from?: string; subject: string; html?: string | null; text?: string | null };
type Inbox = { gmail_id: string; received_at: string; sender: string | null; subject: string; body_html: string | null; body_text: string | null };

const MAX_HTML = 300_000;
const MAX_MSGS = 50;

/** Ghi một email đã đọc vào ota_bookings. Email cũ hơn email đã áp dụng thì bỏ qua (thứ tự đến không đảm bảo). */
async function apply(p: Parsed, m: Inbox, defBuilding: string | null) {
  const { data: cur } = await db.from("ota_bookings").select("id, status, last_email_at").eq("code", p.code).maybeSingle();
  if (cur?.last_email_at && new Date(cur.last_email_at) > new Date(m.received_at)) return "cu";
  const row: Record<string, unknown> = {
    code: p.code, ota: p.ota, hotel: p.hotel,
    status: p.kind, status_text: p.status_text,
    guest_name: p.guest_name, guest_email: p.guest_email,
    checkin: p.checkin, checkout: p.checkout, guests: p.guests, rooms: p.rooms, nights: p.nights,
    room_lines: p.room_lines, subtotal: p.subtotal, fees: p.fees, discount: p.discount,
    total: p.total, commission: p.commission, currency: p.currency, note: p.note,
    last_email_at: m.received_at, last_gmail_id: m.gmail_id,
  };
  // email huỷ không có ngày đặt gốc: giữ ngày đặt cũ, ghi thời điểm huỷ
  if (p.kind === "huy") { row.cancelled_at = m.received_at; if (cur) delete row.booked_at; }
  else { row.booked_at = p.booked_at; row.cancelled_at = null; }
  if (p.kind === "huy" && !cur) row.booked_at = null;
  if (cur) {
    const { error } = await db.from("ota_bookings").update(row).eq("id", cur.id);
    if (error) throw error;
    return "sua";
  }
  row.building_id = defBuilding;
  const { error } = await db.from("ota_bookings").insert(row);
  if (error) throw error;
  return "moi";
}

async function processRows(rows: Inbox[]) {
  const { data: conn } = await db.from("ota_connect").select("building_id").eq("id", 1).single();
  rows.sort((a, b) => a.received_at.localeCompare(b.received_at));
  const out = { read: 0, bookings: 0, skipped: 0, errors: 0 };
  for (const m of rows) {
    let code: string | null = null, err: string | null = null;
    try {
      const p = parseEzcloud(m.subject, m.body_html, m.body_text);
      if (!p) err = "Không nhận ra mẫu email";
      else {
        code = p.code;
        if (!p.checkin) err = "Không đọc được ngày nhận / trả phòng";
        const r = await apply(p, m, conn?.building_id ?? null);
        out.read++; if (r === "cu") out.skipped++; else out.bookings++;
      }
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
      out.errors++;
    }
    await db.from("ota_inbox").update({ booking_code: code, parse_error: err }).eq("gmail_id", m.gmail_id);
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: { token?: string; action?: string; ids?: string[]; messages?: Msg[] };
  try { body = await req.json(); } catch { return json({ error: "JSON không hợp lệ" }, 400); }

  const { data: conn } = await db.from("ota_connect").select("token").eq("id", 1).single();
  if (!body.token || !conn || body.token !== conn.token) return json({ error: "Sai mã kết nối" }, 401);

  try {
    if (body.action === "check") {
      const ids = (body.ids ?? []).filter((x) => typeof x === "string" && /^[\w-]{6,40}$/.test(x)).slice(0, 500);
      if (!ids.length) return json({ need: [] });
      const { data, error } = await db.from("ota_inbox").select("gmail_id").in("gmail_id", ids);
      if (error) throw error;
      const have = new Set((data ?? []).map((r) => r.gmail_id));
      return json({ need: ids.filter((x) => !have.has(x)) });
    }

    if (body.action === "push") {
      const msgs = (body.messages ?? []).slice(0, MAX_MSGS).filter((m) => m && typeof m.id === "string" && typeof m.subject === "string");
      const rows: Inbox[] = msgs.map((m) => ({
        gmail_id: m.id,
        received_at: new Date(m.date || Date.now()).toISOString(),
        sender: (m.from ?? "").slice(0, 300) || null,
        subject: m.subject.slice(0, 500),
        body_html: m.html ? m.html.slice(0, MAX_HTML) : null,
        body_text: m.text ? m.text.slice(0, MAX_HTML) : null,
      }));
      if (rows.length) {
        const { error } = await db.from("ota_inbox").upsert(rows, { onConflict: "gmail_id", ignoreDuplicates: true });
        if (error) throw error;
      }
      const out = await processRows(rows);
      await db.from("ota_connect").update({ last_sync: new Date().toISOString(), last_count: rows.length, last_error: out.errors ? `${out.errors} email lỗi` : null }).eq("id", 1);
      return json({ ok: true, saved: rows.length, ...out });
    }

    if (body.action === "ping") {
      await db.from("ota_connect").update({ last_sync: new Date().toISOString(), last_count: 0, last_error: null }).eq("id", 1);
      return json({ ok: true });
    }

    if (body.action === "reparse") {
      const { data, error } = await db.from("ota_inbox").select("gmail_id, received_at, sender, subject, body_html, body_text").order("received_at").limit(2000);
      if (error) throw error;
      return json({ ok: true, ...(await processRows((data ?? []) as Inbox[])) });
    }

    return json({ error: "Lệnh không hợp lệ" }, 400);
  } catch (e) {
    const msg = e instanceof Error ? e.message : (e as { message?: string })?.message ?? String(e);
    await db.from("ota_connect").update({ last_error: msg.slice(0, 300) }).eq("id", 1);
    return json({ error: msg }, 500);
  }
});
