// Edge Function: nhận email đặt phòng (ezCloud, Trip.com) từ Google Apps Script chạy trong Gmail neonestly@gmail.com.
// verify_jwt = false: Apps Script không có JWT, thay bằng mã kết nối (ota_connect.token, SQL 146).
// Các lệnh (POST JSON, luôn kèm "token"):
//   {action:"check", ids:[gmail id…]}      → {need:[id chưa có]}   (để script chỉ gửi email mới)
//   {action:"push", messages:[{id, date, from, subject, html, text}]} → lưu email gốc, đọc, cập nhật ota_bookings
//   {action:"reparse", codes?:[mã…]}       → đọc lại email đã lưu (khi sửa bộ đọc); có codes thì chỉ các mã đó
// SQL 182: email ezCloud nhiều phòng đọc đủ từng phòng (trước đây dừng ở "Ghi chú:" của phòng đầu).
// SQL 168: còn đọc gợi ý cách thanh toán (pay_hint) và tin nhắn khách Booking.com / Trip.com (guest_msgs).
// SQL 169: email Booking.com báo huỷ / khách xin huỷ miễn phí → huỷ đặt phòng (đơn lưu trú chưa nhận phòng huỷ theo).
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { isBookingDirect, isGuestMsg, parseBookingCancel, parseEzcloud, parseGuestMsg, parseTrip, tripKind, type BookingCancel, type GuestMsg, type Parsed, type TripParsed } from "./parse.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

type Msg = { id: string; date: string; from?: string; subject: string; html?: string | null; text?: string | null };
type Inbox = { gmail_id: string; received_at: string; sender: string | null; subject: string; body_html: string | null; body_text: string | null };

const MAX_HTML = 300_000;
const MAX_MSGS = 50;

type Cur = { id: string; code: string; status: string; last_email_at: string | null; total: number | null; commission: number | null; guest_name: string | null; room_lines: unknown[] | null; checkin: string | null };

/** Đơn đã có: cùng mã, hoặc cùng số đơn (Trip.com gửi "1688903465110087", ezCloud gửi "1688903465110087_OW8C40") */
async function findBooking(code: string): Promise<Cur | null> {
  const base = code.split("_")[0];
  const q = db.from("ota_bookings").select("id, code, status, last_email_at, total, commission, guest_name, room_lines, checkin");
  const { data } = /^\d{8,20}$/.test(base) ? await q.or(`code.eq.${code},code.eq.${base},code.like.${base}_*`) : await q.eq("code", code);
  const rows = (data ?? []) as Cur[];
  return rows.find((r) => r.code === code) ?? rows.sort((a, b) => b.code.length - a.code.length)[0] ?? null;
}

/** Chỉ biết tiền về (net): tính lại giá phòng theo tỉ lệ hoa hồng đã biết của đơn, chưa biết thì hoa hồng 0 */
function fromNet(net: number | null, cur: Cur | null) {
  if (net == null) return { total: cur?.total ?? null, commission: cur?.commission ?? null };
  const t = Number(cur?.total ?? 0), c = Number(cur?.commission ?? 0);
  if (t > 0 && c > 0 && c < t) { const g = Math.round(net / (1 - c / t)); return { total: g, commission: g - net }; }
  return { total: net, commission: 0 };
}

/** Ghi một email ezCloud đã đọc vào ota_bookings. Email cũ hơn email đã áp dụng thì bỏ qua (thứ tự đến không đảm bảo). */
async function apply(p: Parsed, m: Inbox, defBuilding: string | null) {
  const cur = await findBooking(p.code);
  if (cur?.last_email_at && new Date(cur.last_email_at) > new Date(m.received_at)) return "cu";
  const row: Record<string, unknown> = {
    ota: p.ota, hotel: p.hotel,
    status: p.kind, status_text: p.status_text,
    guest_name: p.guest_name, guest_email: p.guest_email,
    checkin: p.checkin, checkout: p.checkout, guests: p.guests, rooms: p.rooms, nights: p.nights,
    room_lines: p.room_lines, subtotal: p.subtotal, fees: p.fees, discount: p.discount,
    total: p.total, commission: p.commission, currency: p.currency, note: p.note,
    last_email_at: m.received_at, last_gmail_id: m.gmail_id,
  };
  if (p.pay) { row.pay_hint = p.pay.mode; row.pay_hint_text = p.pay.text; }
  // ezCloud gửi đơn Trip.com (cTrip) bằng tiền về, hoa hồng 0: giữ tỉ lệ hoa hồng đã đọc từ email Trip.com
  if (/trip/i.test(p.ota ?? "") && !p.commission) Object.assign(row, fromNet(p.total, cur));
  // email huỷ không có ngày đặt gốc: giữ ngày đặt cũ, ghi thời điểm huỷ
  if (p.kind === "huy") { row.cancelled_at = m.received_at; if (cur) delete row.booked_at; }
  else { row.booked_at = p.booked_at; row.cancelled_at = null; }
  if (p.kind === "huy" && !cur) row.booked_at = null;
  if (cur) {
    const { error } = await db.from("ota_bookings").update(row).eq("id", cur.id);
    if (error) throw error;
    return "sua";
  }
  row.code = p.code;
  row.building_id = defBuilding;
  const { error } = await db.from("ota_bookings").insert(row);
  if (error) throw error;
  return "moi";
}

/** Ghi email Trip.com: đơn đã có (thường từ ezCloud) thì bổ sung tiền / hoa hồng và cập nhật đổi, huỷ; chưa có thì tạo mới */
async function applyTrip(p: TripParsed, m: Inbox, defBuilding: string | null) {
  const cur = await findBooking(p.code);
  const newer = !cur?.last_email_at || new Date(cur.last_email_at) <= new Date(m.received_at);
  let money: Record<string, unknown> = {};
  if (p.kind === "moi" && p.total != null && p.net != null) {
    if (newer) money = { total: p.total, commission: p.commission };
    // email nhận đơn cũ hơn email đã áp dụng: chỉ lấy tỉ lệ hoa hồng, áp vào số tiền về đang có (từ ezCloud)
    else if (cur && !Number(cur.commission ?? 0) && Number(cur.total ?? 0) > 0) money = fromNet(Number(cur.total), { ...cur, total: p.total, commission: p.commission });
  } else if (p.kind === "sua" && newer) money = fromNet(p.net, cur);
  if (!cur) {
    const row: Record<string, unknown> = {
      code: p.code, ota: p.ota, hotel: p.hotel, status: p.kind, status_text: p.status_text,
      guest_name: p.guest_name, checkin: p.checkin, checkout: p.checkout, guests: p.guests, rooms: p.rooms, nights: p.nights,
      room_lines: p.room_lines, currency: "VND", note: p.note, building_id: defBuilding,
      last_email_at: m.received_at, last_gmail_id: m.gmail_id, ...money,
      cancelled_at: p.kind === "huy" ? m.received_at : null,
      ...(p.pay ? { pay_hint: p.pay.mode, pay_hint_text: p.pay.text } : {}),
    };
    const { error } = await db.from("ota_bookings").insert(row);
    if (error) throw error;
    return "moi";
  }
  const row: Record<string, unknown> = { ...money };
  if (!cur.guest_name && p.guest_name) row.guest_name = p.guest_name;
  if (!(cur.room_lines ?? []).length && p.room_lines.length) row.room_lines = p.room_lines;
  if (p.note) row.note = p.note;
  if (p.pay?.mode) { row.pay_hint = p.pay.mode; row.pay_hint_text = p.pay.text; }
  if (newer) {
    row.status = p.kind; row.status_text = p.status_text;
    row.last_email_at = m.received_at; row.last_gmail_id = m.gmail_id;
    if (p.kind === "huy") row.cancelled_at = m.received_at;
    else { row.cancelled_at = null; if (p.checkin && p.checkout) Object.assign(row, { checkin: p.checkin, checkout: p.checkout, nights: p.nights }); }
  }
  if (!Object.keys(row).length) return "cu";
  const { error } = await db.from("ota_bookings").update(row).eq("id", cur.id);
  if (error) throw error;
  return newer ? "sua" : "cu";
}

const normName = (s: string | null | undefined) =>
  (s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).sort().join(" ");

/** Gắn tin nhắn khách vào đặt phòng: theo số đơn, không có thì theo tên khách (đơn còn hiệu lực quanh ngày nhắn) */
async function applyMsg(g: GuestMsg, m: Inbox) {
  type Row = { id: string; code: string; guest_name: string | null; checkout: string | null; guest_msgs: Msg2[] | null };
  let b: Row | null = null;
  if (g.code) {
    const cur = await findBooking(g.code);
    if (cur) b = (await db.from("ota_bookings").select("id, code, guest_name, checkout, guest_msgs").eq("id", cur.id).single()).data as Row | null;
  }
  if (!b && g.guest) {
    const want = normName(g.guest);
    const from = new Date(new Date(m.received_at).getTime() - 3 * 86400_000).toISOString().slice(0, 10);
    const { data } = await db.from("ota_bookings").select("id, code, guest_name, checkout, guest_msgs")
      .ilike("ota", g.channel === "Trip.com" ? "%trip%" : "%booking%").gte("checkout", from).order("checkin", { ascending: false }).limit(200);
    const hits = ((data ?? []) as Row[]).filter((r) => normName(r.guest_name) === want);
    b = hits.length === 1 ? hits[0] : hits.find((r) => !/^\d+$/.test(r.code)) ?? hits[0] ?? null;
  }
  if (!b) return null;
  const list = (b.guest_msgs ?? []).filter((x) => x.gid !== m.gmail_id);
  list.push({ at: m.received_at, who: g.guest, text: g.text, gid: m.gmail_id, ch: g.channel });
  list.sort((x, y) => x.at.localeCompare(y.at));
  const { error } = await db.from("ota_bookings").update({ guest_msgs: list.slice(-50) }).eq("id", b.id);
  if (error) throw error;
  return b.code;
}
type Msg2 = { at: string; who: string | null; text: string; gid: string; ch: string };

/** Huỷ đặt phòng theo email Booking.com. Đơn đã huỷ hoặc có email mới hơn (đổi đơn sau đó) thì bỏ qua. */
async function applyCancel(c: BookingCancel, m: Inbox) {
  const cur = await findBooking(c.code);
  if (!cur) return { code: null, skipped: true };
  if (cur.status === "huy" || (cur.last_email_at && new Date(cur.last_email_at) > new Date(m.received_at))) return { code: cur.code, skipped: true };
  const { error } = await db.from("ota_bookings").update({
    status: "huy", cancelled_at: m.received_at, last_email_at: m.received_at, last_gmail_id: m.gmail_id,
    status_text: c.request ? "Khách xin huỷ miễn phí (Booking.com): nhớ trả lời trên Booking.com" : "Booking.com báo huỷ",
  }).eq("id", cur.id);
  if (error) throw error;
  return { code: cur.code, skipped: false };
}

async function processRows(rows: Inbox[]) {
  const { data: conn } = await db.from("ota_connect").select("building_id").eq("id", 1).single();
  rows.sort((a, b) => a.received_at.localeCompare(b.received_at));
  const out = { read: 0, bookings: 0, skipped: 0, errors: 0 };
  for (const m of rows) {
    let code: string | null = null, err: string | null = null;
    try {
      if (isGuestMsg(m.sender, m.subject)) {
        const g = parseGuestMsg(m.sender, m.subject, m.body_html, m.body_text);
        if (!g) err = "Không đọc được nội dung tin nhắn";
        else { code = await applyMsg(g, m); if (!code) err = "Tin nhắn chưa ghép được với đặt phòng nào"; else out.read++; }
        await db.from("ota_inbox").update({ booking_code: code, parse_error: err }).eq("gmail_id", m.gmail_id);
        continue;
      }
      if (isBookingDirect(m.sender)) {
        // email Booking.com không phải báo huỷ (hoá đơn, sao kê, hợp đồng…): bỏ qua, không báo lỗi
        const c = parseBookingCancel(m.sender, m.subject, m.body_html, m.body_text);
        if (c) { const r = await applyCancel(c, m); code = r.code; out.read++; if (r.skipped) out.skipped++; else out.bookings++; if (!r.code) err = "Không có đặt phòng " + c.code + " trong app"; }
        await db.from("ota_inbox").update({ booking_code: code, parse_error: err }).eq("gmail_id", m.gmail_id);
        continue;
      }
      if (/trip\.com|ctrip/i.test(m.sender ?? "")) {
        // email Trip.com không phải đặt phòng (tài khoản, nhắc xác nhận, yêu cầu chờ duyệt…): bỏ qua, không báo lỗi
        const t = tripKind(m.subject) ? parseTrip(m.subject, m.body_html, m.body_text) : null;
        if (t) {
          code = t.code;
          if (!t.checkin && t.kind !== "huy") err = "Không đọc được ngày nhận / trả phòng";
          const r = await applyTrip(t, m, conn?.building_id ?? null);
          out.read++; if (r === "cu") out.skipped++; else out.bookings++;
        } else if (tripKind(m.subject)) err = "Không nhận ra mẫu email";
        await db.from("ota_inbox").update({ booking_code: code, parse_error: err }).eq("gmail_id", m.gmail_id);
        continue;
      }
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
  let body: { token?: string; action?: string; ids?: string[]; messages?: Msg[]; codes?: string[] };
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
      // codes: chỉ đọc lại email của các mã đặt phòng này (an toàn hơn đọc lại toàn bộ)
      const codes = (body.codes ?? []).filter((x) => typeof x === "string" && /^[\w-]{3,60}$/.test(x)).slice(0, 100);
      let q = db.from("ota_inbox").select("gmail_id, received_at, sender, subject, body_html, body_text").order("received_at").limit(2000);
      if (codes.length) q = q.in("booking_code", codes);
      const { data, error } = await q;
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
