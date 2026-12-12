import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase, friendlyError } from "../lib/supabase";
import { useSession } from "../lib/session";
import { addDaysISO, ddmm, dow, timeAgo, todayVN } from "../lib/dates";
import { naturalCompare, vnd } from "../lib/money";
import { Combo, Empty, TopBar } from "../components/ui";

/* Đặt phòng OTA (Booking.com…) đọc từ email ezCloud trong Gmail neonestly@gmail.com (SQL 146, Edge Function ota-email).
   Quyền "Đặt phòng OTA": Xem thấy danh sách; Sửa gán toà / phòng, ghi chú và lấy mã kết nối Gmail. */

type Night = { date: string; amount: number };
type RoomLine = { room_type: string; room_code: string | null; rate_plan: string | null; guest: string | null; adults: number | null; children: number | null; infants: number | null; nights: Night[] };
type Booking = {
  id: string; code: string; ota: string | null; hotel: string | null; status: "moi" | "sua" | "huy"; status_text: string | null;
  guest_name: string | null; guest_email: string | null; checkin: string | null; checkout: string | null;
  guests: number | null; rooms: number | null; nights: number | null; room_lines: RoomLine[];
  staff_cancelled_at?: string | null; staff_cancel_reason?: string | null;
  subtotal: number | null; discount: number | null; total: number | null; commission: number | null; currency: string;
  note: string | null; booked_at: string | null; cancelled_at: string | null; last_email_at: string | null;
  building_id: string | null; room_id: string | null; staff_note: string | null;
};
type Building = { id: string; code: string; name: string };
type Room = { id: string; building_id: string; code: string };
type Conn = { token: string; building_id: string | null; last_sync: string | null; last_count: number; last_error: string | null; emails: number; unread?: number };
type View = "sap_den" | "dang_o" | "huy" | "tat_ca" | "ket_noi";

const API = "https://nbxnupvceeyqqwrabjfc.supabase.co/functions/v1/ota-email";
const ST: Record<Booking["status"], string> = { moi: "Mới", sua: "Đã đổi", huy: "Đã huỷ" };
const dt = (ts: string) => new Intl.DateTimeFormat("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(ts));

export default function OtaBookings() {
  const { can, toast } = useSession();
  const admin = can("dat_phong_ota", 2);
  const [view, setView] = useState<View>("sap_den");
  const [rows, setRows] = useState<Booking[] | null>(null);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);

  const load = useCallback(async () => {
    const from = addDaysISO(todayVN(), -90);
    const [b, bl, r] = await Promise.all([
      supabase.from("ota_bookings").select("*").or(`checkout.gte.${from},checkout.is.null`).order("checkin", { ascending: true }).limit(500),
      supabase.from("buildings").select("id,code,name").order("code"),
      supabase.from("rooms").select("id,building_id,code"),
    ]);
    if (b.error) { toast(friendlyError(b.error)); setRows([]); return; }
    setRows((b.data as Booking[]) ?? []);
    setBuildings((bl.data as Building[]) ?? []);
    setRooms(((r.data as Room[]) ?? []).sort((x, y) => naturalCompare(x.code, y.code)));
  }, [toast]);
  useEffect(() => { void load(); }, [load]);

  const today = todayVN();
  const list = useMemo(() => {
    const all = rows ?? [];
    if (view === "huy") return all.filter((x) => x.status === "huy").reverse();
    if (view === "tat_ca") return [...all].reverse();
    if (view === "dang_o") return all.filter((x) => x.status !== "huy" && x.checkin && x.checkout && x.checkin <= today && today < x.checkout);
    return all.filter((x) => x.status !== "huy" && (!x.checkin || x.checkin >= today));
  }, [rows, view, today]);

  return (
    <>
      <TopBar title="Đặt phòng OTA" back />
      <main className="main stack">
        <div className="chips" role="group" aria-label="Lọc đặt phòng">
          {([["sap_den", "Sắp đến"], ["dang_o", "Đang ở"], ["huy", "Đã huỷ"], ["tat_ca", "Tất cả"]] as const).map(([k, l]) => (
            <button key={k} type="button" className="chip" aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>
          ))}
          {admin ? <button type="button" className="chip" aria-pressed={view === "ket_noi"} onClick={() => setView("ket_noi")}>Kết nối Gmail</button> : null}
        </div>
        {view === "ket_noi" ? <Connect buildings={buildings} onChanged={load} /> : rows === null ? <div className="loading">Đang tải…</div> : !list.length ? (
          <Empty title="Chưa có đặt phòng">Đặt phòng mới trên Booking.com, Trip.com sẽ tự hiện ở đây khoảng 5 phút sau khi có email.</Empty>
        ) : (
          <>
            <p className="small muted" style={{ margin: 0 }}>{list.length} đặt phòng · {list.reduce((s, x) => s + (x.nights ?? 0), 0)} đêm · tổng {vnd(list.reduce((s, x) => s + (x.status === "huy" ? 0 : x.total ?? 0), 0))}</p>
            {list.map((b) => <Card key={b.id} b={b} admin={admin} buildings={buildings} rooms={rooms} onSaved={load} />)}
          </>
        )}
      </main>
    </>
  );
}

function Card({ b, admin, buildings, rooms, onSaved }: { b: Booking; admin: boolean; buildings: Building[]; rooms: Room[]; onSaved: () => void }) {
  const { toast } = useSession();
  const [note, setNote] = useState(b.staff_note ?? "");
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setNote(b.staff_note ?? ""), [b.staff_note]);
  async function cancel() {
    if (!window.confirm(`Huỷ đặt phòng của ${b.guest_name ?? "khách"} (mã ${b.code})?`)) return;
    setBusy(true);
    const { error } = await supabase.rpc("ota_booking_cancel", { p_booking: b.id, p_reason: (why ?? "").trim() });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã huỷ đặt phòng."); setWhy(null); onSaved();
  }
  const bld = buildings.find((x) => x.id === b.building_id);
  const room = rooms.find((x) => x.id === b.room_id);
  const roomOpts = useMemo(() => [["none", "Chưa xếp phòng"] as const, ...rooms.filter((r) => r.building_id === b.building_id).map((r) => [r.id, `Phòng ${r.code}`] as const)], [rooms, b.building_id]);
  const bldOpts = useMemo(() => [["none", "Chưa chọn toà"] as const, ...buildings.map((x) => [x.id, `${x.code} · ${x.name}`] as const)], [buildings]);
  const types = [...new Set(b.room_lines.map((l) => l.room_type))].join(", ");

  async function save(p: Partial<Pick<Booking, "building_id" | "room_id" | "staff_note">>, msg: string) {
    const { error } = await supabase.from("ota_bookings").update(p).eq("id", b.id);
    if (error) { toast(friendlyError(error)); return; }
    toast(msg); onSaved();
  }

  return (
    <div className="card stack" style={{ padding: 14, gap: 8, opacity: b.status === "huy" ? 0.75 : 1 }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "nowrap" }}>
        <b style={{ overflowWrap: "anywhere" }}>{b.guest_name ?? "Khách"}</b>
        <span className={`tag ${b.status === "huy" ? "st-late" : b.status === "moi" ? "st-ok" : ""}`}>{ST[b.status]}</span>
      </div>
      <div className="small">
        <b>{b.checkin ? `${dow(b.checkin)} ${ddmm(b.checkin)}` : "?"} → {b.checkout ? `${dow(b.checkout)} ${ddmm(b.checkout)}` : "?"}</b>
        {b.nights != null ? ` · ${b.nights} đêm` : ""}{b.guests != null ? ` · ${b.guests} khách` : ""}{b.rooms && b.rooms > 1 ? ` · ${b.rooms} phòng` : ""}
      </div>
      <div className="small">{types || "Chưa rõ loại phòng"}{bld ? ` · ${bld.code}` : ""}{room ? ` · phòng ${room.code}` : ""}</div>
      <div className="small">
        Tổng <b>{b.currency === "VND" ? vnd(b.total) : `${b.total ?? "?"} ${b.currency}`}</b>
        {b.commission ? ` · hoa hồng ${vnd(b.commission)}` : ""}
        {b.total != null && b.commission != null ? ` · còn ${vnd(b.total - b.commission)}` : ""}
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        {b.ota ?? "OTA"} · mã {b.code}{b.status_text ? ` · ${b.status_text}` : ""}
        {b.status === "huy" && b.cancelled_at ? ` · huỷ lúc ${dt(b.cancelled_at)}` : b.booked_at ? ` · đặt lúc ${dt(b.booked_at)}` : ""}
      </p>
      {b.staff_cancelled_at && b.staff_cancel_reason ? <p className="small" style={{ margin: 0 }}>Lý do huỷ trên app: {b.staff_cancel_reason}</p> : null}
      {b.staff_note && !admin ? <p className="small" style={{ margin: 0 }}>Ghi chú: {b.staff_note}</p> : null}

      <details>
        <summary className="small">Chi tiết giá và ghi chú</summary>
        <div className="stack" style={{ gap: 6, marginTop: 8 }}>
          {b.room_lines.map((l, i) => (
            <div key={i} className="small stack" style={{ gap: 2 }}>
              <b>{l.room_type}{l.rate_plan ? ` · ${l.rate_plan}` : ""}</b>
              {l.adults != null ? <span className="muted">Người lớn {l.adults} · trẻ em {l.children ?? 0}{l.infants ? ` · em bé ${l.infants}` : ""}</span> : null}
              {l.nights.map((n) => (
                <div key={n.date} className="row" style={{ justifyContent: "space-between" }}><span>{dow(n.date)} {ddmm(n.date)}</span><span>{vnd(n.amount)}</span></div>
              ))}
            </div>
          ))}
          {b.discount ? <div className="row small" style={{ justifyContent: "space-between" }}><span>Khuyến mại</span><span>{vnd(b.discount)}</span></div> : null}
          {b.note ? <p className="small muted desc" style={{ margin: 0 }}>{b.note}</p> : null}
          {b.guest_email ? <p className="small muted" style={{ margin: 0, overflowWrap: "anywhere" }}>Email qua OTA: {b.guest_email}</p> : null}
        </div>
      </details>

      {admin ? (
        <div className="stack" style={{ gap: 6 }}>
          <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
            <div style={{ flex: 1 }}><Combo id={`ota-b-${b.id}`} value={b.building_id ?? "none"} options={bldOpts} label="Toà"
              onChange={(v) => void save({ building_id: v === "none" ? null : v, room_id: null }, "Đã chọn toà.")} /></div>
            <div style={{ flex: 1 }}><Combo id={`ota-r-${b.id}`} value={b.room_id ?? "none"} options={roomOpts} label="Phòng" disabled={!b.building_id}
              onChange={(v) => void save({ room_id: v === "none" ? null : v }, "Đã xếp phòng.")} /></div>
          </div>
          <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
            <input className="input" style={{ flex: 1 }} value={note} placeholder="Ghi chú nội bộ (giờ đến, yêu cầu…)" aria-label="Ghi chú nội bộ" onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="btn secondary" disabled={note === (b.staff_note ?? "")} onClick={() => void save({ staff_note: note.trim() || null }, "Đã lưu ghi chú.")}>Lưu</button>
          </div>
          {b.status !== "huy" ? (why === null ? (
            <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start", color: "var(--danger)" }} onClick={() => setWhy("")}>Huỷ đặt phòng</button>
          ) : (
            <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
              <input className="input" style={{ flex: 1 }} value={why} maxLength={300} placeholder="Lý do huỷ, vd. khách không đến, đơn thử" aria-label="Lý do huỷ" onChange={(e) => setWhy(e.target.value)} />
              <button type="button" className="btn" style={{ background: "var(--danger)" }} disabled={busy || why.trim().length < 5} onClick={() => void cancel()}>Huỷ</button>
              <button type="button" className="btn ghost" disabled={busy} onClick={() => setWhy(null)}>Thôi</button>
            </div>
          )) : null}
        </div>
      ) : null}
    </div>
  );
}

function script(token: string) {
  return `// Neo Nestly: gửi email đặt phòng ezCloud, Agoda, Trip.com trong Gmail này về app quản lý.
// Chạy hàm caiDat một lần. Sau đó Google tự chạy 5 phút một lần, mỗi lần quét email 7 ngày gần nhất.
const API = "${API}";
const TOKEN = "${token}";
const QUERY = '(from:no-reply@ezcloud.vn OR "no-reply@ezcloud.vn" OR from:agoda.com OR from:trip.com OR from:ctrip.com)';

function caiDat() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("dongBo").timeBased().everyMinutes(5).create();
  dongBo(90);
}

function dongBo(days) {
  var d = typeof days === "number" ? days : 7;
  var msgs = [];
  GmailApp.search(QUERY + " newer_than:" + d + "d", 0, 100).forEach(function (t) {
    t.getMessages().forEach(function (m) {
      var f = m.getFrom();
      if (/agoda|trip\\.com|ctrip/i.test(f)) {
        if (/booking|reservation|đặt phòng|cancel|huỷ|hủy|amend|modif|thay đổi|confirm/i.test(m.getSubject())) msgs.push(m);
        return;
      }
      if (!/Booking/i.test(m.getSubject())) return;
      if (/ezcloud/i.test(f) || m.getBody().indexOf("no-reply@ezcloud.vn") >= 0) msgs.push(m);
    });
  });
  var need = msgs.length ? (goi({ action: "check", ids: msgs.map(function (m) { return m.getId(); }) }).need || []) : [];
  var moi = msgs.filter(function (m) { return need.indexOf(m.getId()) >= 0; });
  if (!moi.length) { goi({ action: "ping" }); return; }
  for (var i = 0; i < moi.length; i += 10) {
    goi({ action: "push", messages: moi.slice(i, i + 10).map(function (m) {
      return { id: m.getId(), date: m.getDate().toISOString(), from: m.getFrom(), subject: m.getSubject(), html: m.getBody(), text: m.getPlainBody() };
    }) });
  }
}

function goi(body) {
  body.token = TOKEN;
  var r = UrlFetchApp.fetch(API, { method: "post", contentType: "application/json", payload: JSON.stringify(body), muteHttpExceptions: true });
  if (r.getResponseCode() >= 300) throw new Error("App báo lỗi " + r.getResponseCode() + ": " + r.getContentText());
  return JSON.parse(r.getContentText());
}
`;
}

function Connect({ buildings, onChanged }: { buildings: Building[]; onChanged: () => void }) {
  const { toast } = useSession();
  const [c, setC] = useState<Conn | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("ota_connect_info");
    if (error) setErr(friendlyError(error)); else setC(data as Conn);
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function set(building: string | null, newToken = false) {
    const { error } = await supabase.rpc("ota_connect_set", { p_building: building, p_new_token: newToken });
    if (error) { toast(friendlyError(error)); return; }
    toast(newToken ? "Đã đổi mã. Nhớ dán lại đoạn mã mới vào Google Apps Script." : "Đã lưu toà mặc định."); void load(); onChanged();
  }
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); toast("Đã chép đoạn mã."); } catch { toast("Không chép được, anh bôi đen đoạn mã rồi chép tay."); }
  }

  if (err) return <p className="small muted">{err}</p>;
  if (!c) return <div className="loading">Đang tải…</div>;
  const alive = c.last_sync && Date.now() - new Date(c.last_sync).getTime() < 20 * 60_000;
  const code = script(c.token);
  const bldOpts = [["none", "Chưa chọn"] as const, ...buildings.map((x) => [x.id, `${x.code} · ${x.name}`] as const)];

  return (
    <section className="stack">
      <div className="card stack" style={{ padding: 14 }}>
        <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
          <b>Gmail neonestly@gmail.com</b>
          <span className={`tag ${alive ? "st-ok" : ""}`}>{alive ? "Đang chạy" : c.last_sync ? `Ngừng · ${timeAgo(c.last_sync)}` : "Chưa kết nối"}</span>
        </div>
        <p className="small muted" style={{ margin: 0 }}>
          Đã nhận {c.emails} email.{c.last_sync ? ` Lần chạy cuối ${dt(c.last_sync)}${c.last_count ? `, nhận ${c.last_count} email mới` : ""}.` : ""}
          {c.last_error ? ` Lỗi: ${c.last_error}` : ""}
          {c.unread ? ` ${c.unread} email chưa đọc được (thường là mẫu email mới của Agoda / Trip.com): báo đội phát triển để thêm bộ đọc.` : ""}
        </p>
        <label className="stack small" style={{ gap: 4 }}>
          Toà nhận khách đặt qua OTA
          <Combo id="ota-def-bld" value={c.building_id ?? "none"} options={bldOpts} onChange={(v) => void set(v === "none" ? null : v)} label="Toà mặc định" />
        </label>
      </div>

      <div className="card stack" style={{ padding: 14 }}>
        <h2 className="small" style={{ margin: 0 }}>Cài một lần trên máy tính</h2>
        <ol className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
          <li>Mở <b>script.google.com</b>, đăng nhập đúng tài khoản <b>neonestly@gmail.com</b>, bấm <b>Dự án mới</b>.</li>
          <li>Xoá hết chữ có sẵn, dán đoạn mã bên dưới vào, bấm biểu tượng lưu.</li>
          <li>Ở ô chọn hàm phía trên, chọn <b>caiDat</b>, bấm <b>Chạy</b>.</li>
          <li>Google hỏi quyền: chọn tài khoản neonestly, bấm <b>Nâng cao</b> → <b>Đi tới dự án</b> → <b>Cho phép</b>. Dự án chỉ đọc email ezCloud và gửi về app.</li>
          <li>Quay lại trang này, trạng thái chuyển "Đang chạy" và các đặt phòng 90 ngày gần nhất hiện trong danh sách.</li>
        </ol>
        <textarea className="input" readOnly value={code} rows={8} style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }} aria-label="Đoạn mã Google Apps Script" onFocus={(e) => e.currentTarget.select()} />
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn" onClick={() => void copy(code)}>Chép đoạn mã</button>
          <button type="button" className="btn secondary" onClick={() => void set(c.building_id, true)}>Đổi mã kết nối</button>
        </div>
        <p className="small muted" style={{ margin: 0 }}>Đoạn mã có mã kết nối riêng, không gửi cho người ngoài. Nếu lỡ gửi, bấm "Đổi mã kết nối" rồi dán lại đoạn mã mới.</p>
      </div>
    </section>
  );
}
