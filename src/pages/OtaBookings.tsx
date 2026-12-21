import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase, friendlyError } from "../lib/supabase";
import { useSession } from "../lib/session";
import { addDaysISO, ddmm, dow, timeAgo, todayVN } from "../lib/dates";
import { naturalCompare, vnd } from "../lib/money";
import { Combo, Empty, TopBar } from "../components/ui";
import { checkinPending, OTA_PAY_OPTS, type PayMode, type Stay, type StayRoom } from "../lib/stays";
import { StaySheet } from "./Stays";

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
  pay_hint?: "tai_quay" | "nen_tang" | null; pay_hint_text?: string | null;
  guest_msgs?: { at: string; who: string | null; text: string; gid: string; ch: string }[];
};
type Building = { id: string; code: string; name: string };
type Room = StayRoom & { building_id: string; rent_mode: string | null };
type Conn = { token: string; building_id: string | null; last_sync: string | null; last_count: number; last_error: string | null; emails: number; unread?: number };
type View = "sap_den" | "dang_o" | "huy" | "tat_ca" | "ket_noi";

const API = "https://nbxnupvceeyqqwrabjfc.supabase.co/functions/v1/ota-email";
const ST: Record<Booking["status"], string> = { moi: "Mới", sua: "Đã đổi", huy: "Đã huỷ" };
/** Gom tên nền tảng về một nhãn và một màu cố định (lớp .ota-p-* trong styles.css). */
const PLAT: [RegExp, string, string][] = [
  [/booking/i, "Booking.com", "booking"], [/c?trip/i, "Trip.com", "trip"], [/agoda/i, "Agoda", "agoda"],
  [/expedia/i, "Expedia", "expedia"], [/airbnb/i, "Airbnb", "airbnb"], [/traveloka/i, "Traveloka", "traveloka"],
];
function plat(ota: string | null): { name: string; cls: string } {
  const f = PLAT.find(([re]) => re.test(ota ?? ""));
  return f ? { name: f[1], cls: f[2] } : { name: ota || "Nền tảng khác", cls: "other" };
}
const money = (b: Booking, v: number | null) => (b.currency === "VND" ? vnd(v) : `${v ?? "?"} ${b.currency}`);
const dt = (ts: string) => new Intl.DateTimeFormat("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(ts));

export default function OtaBookings() {
  const { can, toast } = useSession();
  const admin = can("dat_phong_ota", 2);
  const [view, setView] = useState<View>("sap_den");
  const [rows, setRows] = useState<Booking[] | null>(null);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [stays, setStays] = useState<Map<string, Stay[]>>(new Map());   // đặt phòng → các đơn lưu trú, mỗi phòng một đơn (SQL 182)
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    const from = addDaysISO(todayVN(), -90);
    const [b, bl, r] = await Promise.all([
      supabase.from("ota_bookings").select("*").or(`checkout.gte.${from},checkout.is.null`).order("checkin", { ascending: true }).limit(500),
      supabase.from("buildings").select("id,code,name").order("code"),
      supabase.from("rooms").select("id,building_id,code,floor,room_type_id,room_type,status,rent_mode"),
    ]);
    if (b.error) { toast(friendlyError(b.error)); setRows([]); return; }
    const list = (b.data as Booking[]) ?? [];
    setRows(list);
    // đơn lưu trú gắn với từng đặt phòng (SQL 153: tạo khi đặt phòng có toà)
    const ids = list.map((x) => x.id);
    const m = new Map<string, Stay[]>();
    for (let i = 0; i < ids.length; i += 150) {
      const { data } = await supabase.from("stays").select("*").in("ota_booking_id", ids.slice(i, i + 150));
      ((data as Stay[]) ?? []).forEach((st) => { if (st.ota_booking_id) m.set(st.ota_booking_id, [...(m.get(st.ota_booking_id) ?? []), st]); });
    }
    m.forEach((v) => v.sort((a, c) => (a.room_no ?? 1) - (c.room_no ?? 1)));
    setStays(m);
    setBuildings((bl.data as Building[]) ?? []);
    setRooms(((r.data as Room[]) ?? []).sort((x, y) => naturalCompare(x.code, y.code)));
  }, [toast]);
  useEffect(() => { void load(); }, [load]);

  const today = todayVN();
  const list = useMemo(() => {
    const all = rows ?? [];
    if (view === "huy") return all.filter((x) => x.status === "huy").reverse();
    if (view === "tat_ca") return [...all].reverse();
    const covers = (x: Booking) => !!x.checkin && !!x.checkout && x.checkin <= today && today < x.checkout;
    if (view === "dang_o") return all.filter((x) => { const sts = stays.get(x.id) ?? []; return x.status !== "huy" && (sts.length ? sts.some((st) => st.status === "dang_o") : covers(x)); });
    // sắp đến: còn phòng chưa nhận và chưa qua ngày trả phòng (khách đến trễ vẫn hiện)
    return all.filter((x) => { const sts = stays.get(x.id) ?? []; return x.status !== "huy" && !(sts.length && sts.every((st) => ["dang_o", "da_tra", "huy"].includes(st.status))) && (!x.checkout || x.checkout > today); });
  }, [rows, view, today, stays]);
  // Gom theo toà → nền tảng (giữ thứ tự ngày trong từng nhóm)
  const groups = useMemo(() => {
    const byB = new Map<string, Booking[]>();
    for (const b of list) { const k = b.building_id ?? "none"; byB.set(k, [...(byB.get(k) ?? []), b]); }
    const sum = (xs: Booking[]) => xs.reduce((s, x) => s + (x.status === "huy" ? 0 : x.total ?? 0), 0);
    return [...byB.entries()].map(([key, items]) => {
      const bl = buildings.find((x) => x.id === key);
      const byP = new Map<string, { name: string; cls: string; items: Booking[] }>();
      for (const b of items) { const pl = plat(b.ota); const g = byP.get(pl.cls) ?? { ...pl, items: [] }; g.items.push(b); byP.set(pl.cls, g); }
      const plats = [...byP.values()].sort((a, b) => b.items.length - a.items.length).map((g) => {
        const live = g.items.filter((x) => x.status !== "huy");
        const pays = new Set(live.map((x) => x.pay_hint ?? "chua_ro"));
        const pay = pays.size === 0 ? null : pays.size > 1 ? "hỗn hợp" : pays.has("nen_tang") ? "đã trả trên nền tảng" : pays.has("tai_quay") ? "thu tại quầy" : "chưa rõ cách trả";
        return {
          ...g, total: sum(g.items), nights: live.reduce((s, x) => s + (x.nights ?? 0), 0), pay,
          noRoom: live.filter((x) => { const sts = (stays.get(x.id) ?? []).filter((st) => st.status !== "huy"); return sts.length ? sts.some((st) => !st.room_id) : !x.room_id; }).length,
          newMsg: g.items.filter((x) => { const m = x.guest_msgs?.[x.guest_msgs.length - 1]; return !!m && Date.now() - new Date(m.at).getTime() < 24 * 3600_000; }).length,
        };
      });
      return { key, title: bl ? `${bl.code} · ${bl.name}` : "Chưa chọn toà", code: bl?.code ?? "~", count: items.length, total: sum(items), plats };
    }).sort((a, b) => naturalCompare(a.code, b.code));
  }, [list, buildings, stays]);
  const cur = open ? [...stays.values()].flat().find((x) => x.id === open) : undefined;
  const curRooms = useMemo(() => (cur ? rooms.filter((r) => r.building_id === cur.building_id && r.rent_mode === "dem") : []), [cur, rooms]);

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
            {groups.map((g) => (
              <details key={g.key} className="ota-grp" open={groups.length === 1}>
                <summary>
                  <span className="ota-grp-t">{g.title}</span>
                  <span className="ota-grp-s">{g.count} đặt phòng · {vnd(g.total)}</span>
                  <span className="ota-grp-p">{g.plats.map((pl) => <span key={pl.cls} className={`ota-plat ota-p-${pl.cls}`}>{pl.name} {pl.items.length}</span>)}</span>
                </summary>
                <div className="stack" style={{ gap: 10, marginTop: 10 }}>
                  {g.plats.map((pl) => (
                    <details key={pl.cls} className={`ota-sub ota-pb-${pl.cls}`}>
                      <summary className="ota-sum">
                        <span className={`ota-plat ota-p-${pl.cls}`}>{pl.name}</span>
                        <span className="ota-sum-b">
                          <b>{pl.items.length} đặt phòng · {pl.nights} đêm</b>
                          <span className="ota-s">{vnd(pl.total)}{pl.pay ? ` · ${pl.pay}` : ""}</span>
                          {pl.noRoom || pl.newMsg ? (
                            <span className="ota-alert">{[pl.noRoom ? `${pl.noRoom} chưa xếp phòng` : "", pl.newMsg ? `${pl.newMsg} tin nhắn mới` : ""].filter(Boolean).join(" · ")}</span>
                          ) : null}
                        </span>
                      </summary>
                      <div className="stack" style={{ gap: 10, marginTop: 8 }}>
                        {pl.items.map((b) => <Card key={b.id} b={b} stays={stays.get(b.id) ?? []} admin={admin} buildings={buildings} rooms={rooms} onSaved={load}
                          onOpen={(id) => setOpen(id)} onStarted={(id) => { setView("dang_o"); setOpen(id); }} />)}
                      </div>
                    </details>
                  ))}
                </div>
              </details>
            ))}
          </>
        )}
      </main>
      {cur ? <StaySheet stay={cur} rooms={curRooms} canOp={admin} onClose={() => setOpen(null)} onChanged={load} /> : null}
    </>
  );
}

function Card({ b, stays, admin, buildings, rooms, onSaved, onOpen, onStarted }: {
  b: Booking; stays: Stay[]; admin: boolean; buildings: Building[]; rooms: Room[]; onSaved: () => void | Promise<void>;
  onOpen: (stayId: string) => void; onStarted: (stayId: string) => void;
}) {
  const { toast } = useSession();
  const [note, setNote] = useState(b.staff_note ?? "");
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setNote(b.staff_note ?? ""), [b.staff_note]);
  async function cancel() {
    if (!window.confirm(`Huỷ đặt phòng của ${b.guest_name ?? "khách"} (mã ${b.code})${stays.length > 1 ? `, cả ${stays.length} phòng` : ""}?`)) return;
    setBusy(true);
    const { error } = await supabase.rpc("ota_booking_cancel", { p_booking: b.id, p_reason: (why ?? "").trim() });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã huỷ đặt phòng."); setWhy(null); onSaved();
  }
  const bld = buildings.find((x) => x.id === b.building_id);
  // Đơn nhiều phòng (SQL 182): mỗi phòng một đơn lưu trú. Chưa có đơn (chưa chọn toà) thì dùng phòng ghi trên đặt phòng.
  const live = stays.filter((s) => s.status !== "huy");
  const shown = live.length ? live : stays;
  const nRooms = Math.max(b.rooms ?? 1, b.room_lines.length, 1);
  const multi = nRooms > 1 || shown.length > 1;
  const codeOf = (id: string | null) => rooms.find((x) => x.id === id)?.code;
  const assigned = shown.map((s) => codeOf(s.room_id)).filter(Boolean) as string[];
  const single = shown.length === 1 ? shown[0] : undefined;
  const editable = !stays.length || stays.every((s) => s.status === "cho_xep" || s.status === "da_xep" || s.status === "huy");
  const today = todayVN();

  async function restore() {
    setBusy(true);
    const { error } = await supabase.rpc("ota_booking_restore", { p_booking: b.id });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã khôi phục đặt phòng."); await onSaved();
  }
  const roomOpts = useMemo(() => [["none", "Chưa xếp phòng"] as const, ...rooms.filter((r) => r.building_id === b.building_id && (!stays.length || r.rent_mode === "dem")).map((r) => [r.id, `Phòng ${r.code}`] as const)], [rooms, b.building_id, stays.length]);
  const bldOpts = useMemo(() => [["none", "Chưa chọn toà"] as const, ...buildings.map((x) => [x.id, `${x.code} · ${x.name}`] as const)], [buildings]);
  const types = [...new Set(b.room_lines.map((l) => l.room_type))].join(", ");

  async function save(p: Partial<Pick<Booking, "building_id" | "room_id" | "staff_note">>, msg: string) {
    const { error } = await supabase.from("ota_bookings").update(p).eq("id", b.id);
    if (error) { toast(friendlyError(error)); return; }
    toast(msg); onSaved();
  }

  return (
    <div className="card stack ota-card" style={{ padding: 14, gap: 10, opacity: b.status === "huy" ? 0.75 : 1 }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "nowrap", alignItems: "flex-start" }}>
        <div className="ota-guest">{b.guest_name ?? "Khách"}</div>
        <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
          {single ? <StayTag s={single} /> : null}
          <span className={`tag ${b.status === "huy" ? "st-late" : b.status === "moi" ? "st-ok" : ""}`}>{ST[b.status]}</span>
        </span>
      </div>
      <div className="ota-facts">
        <div className="ota-fact">
          <span className="ota-k">Ngày ở</span>
          <span className="ota-v">{b.checkin ? `${dow(b.checkin)} ${ddmm(b.checkin)}` : "?"} → {b.checkout ? `${dow(b.checkout)} ${ddmm(b.checkout)}` : "?"}</span>
          <span className="ota-s">{b.nights != null ? `${b.nights} đêm` : ""}{b.guests != null ? ` · ${b.guests} khách` : ""}{multi ? ` · ${nRooms} phòng` : ""}</span>
        </div>
        <div className="ota-fact">
          <span className="ota-k">{multi ? `Phòng (${nRooms})` : "Phòng"}</span>
          <span className={`ota-v${assigned.length >= (multi ? nRooms : 1) ? "" : " ota-warn"}`}>
            {multi ? (assigned.length ? `${assigned.map((c) => c).join(", ")}${assigned.length < nRooms ? ` · thiếu ${nRooms - assigned.length}` : ""}` : `Chưa xếp ${nRooms} phòng`)
              : (single ? codeOf(single.room_id) : codeOf(b.room_id)) ? `Phòng ${single ? codeOf(single.room_id) : codeOf(b.room_id)}` : "Chưa xếp phòng"}
            {bld ? ` · ${bld.code}` : ""}</span>
          <span className="ota-s">{types || "Chưa rõ loại phòng"}</span>
        </div>
        <div className="ota-fact">
          <span className="ota-k">Tiền phòng</span>
          <span className="ota-v">{money(b, b.total)}</span>
          <span className="ota-s">{b.commission ? `hoa hồng ${vnd(b.commission)}${b.total != null ? ` · còn ${vnd(b.total - b.commission)}` : ""}` : "\u00a0"}</span>
        </div>
        <div className="ota-fact">
          <span className="ota-k">Thanh toán</span>
          <span className={`ota-pay ota-pay-${b.pay_hint ?? "chua_ro"}`}>{b.pay_hint === "nen_tang" ? "Đã trả trên nền tảng" : b.pay_hint === "tai_quay" ? "Thu tại quầy" : "Chưa rõ"}</span>
          {b.pay_hint_text ? <span className="ota-s">{b.pay_hint_text}</span> : null}
        </div>
      </div>
      {b.guest_msgs?.length ? <GuestMsgs msgs={b.guest_msgs} /> : null}
      <p className="small muted" style={{ margin: 0 }}>
        Mã {b.code}{b.status_text ? ` · ${b.status_text}` : ""}
        {b.status === "huy" && b.cancelled_at ? ` · huỷ lúc ${dt(b.cancelled_at)}` : b.booked_at ? ` · đặt lúc ${dt(b.booked_at)}` : ""}
      </p>
      {b.staff_cancelled_at && b.staff_cancel_reason ? <p className="small" style={{ margin: 0 }}>Lý do huỷ trên app: {b.staff_cancel_reason}</p> : null}
      {b.staff_note && !admin ? <p className="small" style={{ margin: 0 }}>Ghi chú: {b.staff_note}</p> : null}

      <details>
        <summary className="small">Chi tiết giá và ghi chú</summary>
        <div className="stack" style={{ gap: 6, marginTop: 8 }}>
          {b.room_lines.map((l, i) => (
            <div key={i} className="small stack" style={{ gap: 2 }}>
              <b>{b.room_lines.length > 1 ? `Phòng ${i + 1}: ` : ""}{l.room_type}{l.rate_plan ? ` · ${l.rate_plan}` : ""}</b>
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
          {shown.length ? (
            <>
              <Combo id={`ota-b-${b.id}`} value={b.building_id ?? "none"} options={bldOpts} label="Toà" disabled={!editable}
                onChange={(v) => void save({ building_id: v === "none" ? null : v, room_id: null }, "Đã chọn toà.")} />
              {shown.map((s) => (
                <RoomSlot key={s.id} b={b} stay={s} n={multi ? nRooms : 1} roomOpts={roomOpts} today={today} onSaved={onSaved} onOpen={onOpen} onStarted={onStarted} />
              ))}
            </>
          ) : (
            <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
              <div style={{ flex: 1 }}><Combo id={`ota-b-${b.id}`} value={b.building_id ?? "none"} options={bldOpts} label="Toà"
                onChange={(v) => void save({ building_id: v === "none" ? null : v, room_id: null }, "Đã chọn toà.")} /></div>
              <div style={{ flex: 1 }}><Combo id={`ota-r-${b.id}`} value={b.room_id ?? "none"} options={roomOpts} label="Phòng" disabled={!b.building_id}
                onChange={(v) => void save({ room_id: v === "none" ? null : v }, "Đã xếp phòng.")} /></div>
            </div>
          )}
          <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
            <input className="input" style={{ flex: 1 }} value={note} placeholder="Ghi chú nội bộ (giờ đến, yêu cầu…)" aria-label="Ghi chú nội bộ" onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="btn secondary" disabled={note === (b.staff_note ?? "")} onClick={() => void save({ staff_note: note.trim() || null }, "Đã lưu ghi chú.")}>Lưu</button>
          </div>
          {b.status === "huy" && (!b.checkout || b.checkout > today) ? (
            <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} disabled={busy}
              onClick={() => window.confirm(`Khôi phục đặt phòng của ${b.guest_name ?? "khách"} (mã ${b.code})? Dùng khi app huỷ theo email nhưng khách vẫn đến, ví dụ khách sạn từ chối yêu cầu huỷ.`) && void restore()}>Khôi phục đặt phòng</button>
          ) : null}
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
      ) : multi && shown.length ? (
        <div className="stack" style={{ gap: 4 }}>
          {shown.map((s) => (
            <div key={s.id} className="row small" style={{ justifyContent: "space-between", gap: 8 }}>
              <span>Phòng {s.room_no ?? 1}/{nRooms}{s.ota_room_type ? ` · ${s.ota_room_type}` : ""}: <b>{codeOf(s.room_id) ? `Phòng ${codeOf(s.room_id)}` : "chưa xếp"}</b></span>
              <StayTag s={s} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function StayTag({ s }: { s: Stay }) {
  const pending = checkinPending(s);
  return s.status === "dang_o" ? <span className={`tag ${pending ? "st-late" : "st-ok"}`}>{pending ? "Đang nhận phòng" : "Đang ở"}</span>
    : s.status === "da_tra" ? <span className="tag">Đã trả phòng</span> : s.status === "huy" ? <span className="tag st-late">Đã huỷ</span> : null;
}

/** Một phòng của đặt phòng: xếp phòng, khách nhận phòng (chọn cách trả tiền), mở đơn lưu trú. Đơn một phòng hiện y như trước. */
function RoomSlot({ b, stay, n, roomOpts, today, onSaved, onOpen, onStarted }: {
  b: Booking; stay: Stay; n: number; roomOpts: (readonly [string, string])[]; today: string;
  onSaved: () => void | Promise<void>; onOpen: (stayId: string) => void; onStarted: (stayId: string) => void;
}) {
  const { toast } = useSession();
  const [pay, setPay] = useState<PayMode>(stay.pay_mode === "nen_tang" ? "nen_tang" : "tai_quay");
  useEffect(() => setPay(stay.pay_mode === "nen_tang" ? "nen_tang" : "tai_quay"), [stay.pay_mode]);
  const [busy, setBusy] = useState(false);
  const waiting = stay.status === "cho_xep" || stay.status === "da_xep";
  const pending = checkinPending(stay);

  async function setRoom(v: string) {
    if (v === "none") return;
    const { data, error } = await supabase.rpc("stay_assign_room", { p_stay: stay.id, p_room: v });
    if (error) { toast(friendlyError(error)); return; }
    toast(Number(data) > 0 ? `Đã xếp phòng. Lưu ý: phòng này có ${data} đơn khác trùng đêm.` : "Đã xếp phòng."); await onSaved();
  }
  async function start() {
    setBusy(true);
    const { error } = await supabase.rpc("stay_start_checkin", { p_stay: stay.id, p_pay_mode: pay });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Khách đã nhận phòng. Chụp CCCD / hộ chiếu để hoàn tất.");
    await onSaved(); onStarted(stay.id);
  }

  const body = (
    <>
      <Combo id={`ota-r-${stay.id}`} value={stay.room_id ?? "none"} options={roomOpts} label={n > 1 ? `Phòng ${stay.room_no ?? 1}` : "Phòng"}
        disabled={!b.building_id || (!waiting && stay.status !== "dang_o")} onChange={(v) => void setRoom(v)} />
      {waiting && stay.room_id && b.status !== "huy" ? (
        stay.checkin > today ? <p className="small muted" style={{ margin: 0 }}>Nhận phòng từ {dow(stay.checkin)} {ddmm(stay.checkin)}.</p> : (
          <div className="stack" style={{ gap: 4 }}>
            <span className="small"><b>Khách nhận phòng</b> · chọn cách thanh toán rồi bấm Lưu</span>
            <div className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
              <div style={{ flex: 1, minWidth: 0 }}><Combo id={`ota-pay-${stay.id}`} value={pay} options={OTA_PAY_OPTS} label="Cách thanh toán" disabled={busy || stay.paid_status === "da_thu"} onChange={(v) => setPay(v)} /></div>
              <button type="button" className="btn" disabled={busy} onClick={() => void start()}>{busy ? "…" : "Lưu"}</button>
            </div>
          </div>
        )
      ) : null}
      {stay.status === "dang_o" ? (
        <button type="button" className={pending ? "btn" : "btn secondary"} onClick={() => onOpen(stay.id)}>
          {pending ? "Hoàn tất nhận phòng (giấy tờ, thu tiền)" : "Xem đơn lưu trú"}</button>
      ) : null}
    </>
  );
  if (n <= 1) return body;
  return (
    <div className="ota-slot stack" style={{ gap: 6 }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "nowrap" }}>
        <span className="small"><b>Phòng {stay.room_no ?? 1}/{n}</b>{stay.ota_room_type ? ` · ${stay.ota_room_type}` : ""} · {stay.guests} khách · {vnd(stay.amount)}</span>
        <StayTag s={stay} />
      </div>
      {body}
    </div>
  );
}

/** Tin nhắn khách gửi qua Booking.com / Trip.com, đọc từ Gmail (SQL 168). Tin mới nhất hiện luôn, tin cũ bấm xem. */
function GuestMsgs({ msgs }: { msgs: NonNullable<Booking["guest_msgs"]> }) {
  const last = msgs[msgs.length - 1];
  const fresh = Date.now() - new Date(last.at).getTime() < 24 * 3600_000;
  return (
    <div className={`ota-chat${fresh ? " is-new" : ""}`}>
      <div className="ota-chat-h"><b>Tin nhắn khách</b>{fresh ? <span className="tag st-late">Mới</span> : null}
        <span className="muted small">{last.ch} · {dt(last.at)}</span></div>
      <p className="ota-bubble">{last.text}</p>
      {msgs.length > 1 ? (
        <details>
          <summary className="small">Xem {msgs.length - 1} tin trước</summary>
          <div className="stack" style={{ gap: 6, marginTop: 6 }}>
            {msgs.slice(0, -1).reverse().map((m) => (
              <div key={m.gid} className="small"><span className="muted">{dt(m.at)}: </span><span style={{ whiteSpace: "pre-wrap" }}>{m.text}</span></div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function script(token: string) {
  return `// Neo Nestly: gửi email đặt phòng ezCloud, Agoda, Trip.com và tin nhắn khách Booking.com / Trip.com trong Gmail này về app quản lý.
// Chạy hàm caiDat một lần. Sau đó Google tự chạy 5 phút một lần, mỗi lần quét email 7 ngày gần nhất.
const API = "${API}";
const TOKEN = "${token}";
const QUERY = '(from:no-reply@ezcloud.vn OR "no-reply@ezcloud.vn" OR from:agoda.com OR from:trip.com OR from:ctrip.com OR from:guest.booking.com OR from:property.booking.com OR from:noreply@booking.com)';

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
      if (/agoda|trip\\.com|ctrip|booking\\.com/i.test(f)) { msgs.push(m); return; }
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
