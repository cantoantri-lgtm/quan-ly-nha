import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { addDaysISO, ddmm, ddmmyyyy, dow, todayVN } from "../lib/dates";
import { naturalCompare, parseMoney, vnd } from "../lib/money";
import { ID_NAME, ID_PHOTOS, ID_TYPES, idError, normId, type IdType } from "../lib/idDoc";
import { uploadFile } from "../lib/files";
import { saveWorkbook } from "../lib/xlsx";
import { buildingBank, NO_BANK_MSG, type PaySettings } from "../lib/vietqr";
import { checkinPending, coversNight, OTA_PAY_OPTS, PAY_MODE_LABEL, SRC_LABEL, STATUS_LABEL, type PayMode, type Stay, type StayRoom, type StayType } from "../lib/stays";
import { Combo, Empty, Sheet, TopBar } from "../components/ui";
import PayQR from "../components/PayQR";
import "../rooms.css";
import "../stays.css";

/* Khách lưu trú qua ngày (SQL 153, anh Trí chốt 11/12/2026).
   ezCloud lo kênh bán và giá; trang này lo vận hành tại toà: lịch phòng, đơn, nhận / trả phòng, thu chuyển khoản,
   bảng giá đêm (Leader sale sửa), danh sách khai báo lưu trú. Quyền thật nằm ở CSDL (luu_tru_can_op, RPC stay_*). */

type Tab = "lich" | "don" | "gia" | "khai_bao" | "tien_ve";
type BRow = { id: string; code: string; name: string };

export default function Stays() {
  const { bid } = useParams();
  const nav = useNavigate();
  const [list, setList] = useState<BRow[] | null>(null);
  useEffect(() => {
    supabase.from("rooms").select("building_id, buildings(id, code, name)").eq("rent_mode", "dem").then(({ data }) => {
      const m = new Map<string, BRow>();
      (data ?? []).forEach((r) => { const b = (r as unknown as { buildings: BRow | null }).buildings; if (b) m.set(b.id, b); });
      const arr = [...m.values()].sort((a, b) => naturalCompare(a.code, b.code));
      setList(arr);
      if (!bid && arr.length === 1) nav(`/luu-tru/${arr[0].id}`, { replace: true });
    });
  }, [bid, nav]);
  if (bid) return <StayBuilding bid={bid} name={list?.find((b) => b.id === bid)?.code ?? ""} />;
  return (
    <>
      <TopBar title="Khách lưu trú" back />
      <main className="main stack">
        {list === null ? <div className="loading">Đang tải…</div> : !list.length ? (
          <Empty title="Chưa có phòng thuê theo đêm">Trong trang toà, sửa phòng và chọn hình thức "Theo đêm" để dùng chức năng này.</Empty>
        ) : list.map((b) => <Link key={b.id} className="card row" style={{ padding: 14, justifyContent: "space-between" }} to={`/luu-tru/${b.id}`}><b>{b.code}</b><span className="muted">{b.name}</span></Link>)}
      </main>
    </>
  );
}

function StayBuilding({ bid, name }: { bid: string; name: string }) {
  const { toast, isManager, isAccountant } = useSession();
  const payer = isManager || isAccountant;
  const [tab, setTab] = useState<Tab>("lich");
  const [rooms, setRooms] = useState<StayRoom[]>([]);
  const [types, setTypes] = useState<StayType[]>([]);
  const [stays, setStays] = useState<Stay[] | null>(null);
  const [canOp, setCanOp] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    const from = addDaysISO(todayVN(), -45);
    const [r, t, s, op] = await Promise.all([
      supabase.from("rooms").select("id, code, floor, room_type_id, room_type, status").eq("building_id", bid).eq("rent_mode", "dem"),
      supabase.from("room_types").select("id, name, nightly_price, ota_names").eq("building_id", bid).order("sort"),
      supabase.from("stays").select("*").eq("building_id", bid).gte("checkout", from).order("checkin").limit(600),
      supabase.rpc("luu_tru_can_op", { b: bid }),
    ]);
    if (s.error) { toast(friendlyError(s.error)); setStays([]); return; }
    setRooms(((r.data as StayRoom[]) ?? []).sort((a, b) => naturalCompare(a.code, b.code)));
    setTypes((t.data as StayType[]) ?? []);
    setStays((s.data as Stay[]) ?? []);
    setCanOp(!!op.data);
  }, [bid, toast]);
  useEffect(() => { void load(); }, [load]);

  const waiting = (stays ?? []).filter((s) => s.status === "cho_xep");
  const cur = stays?.find((s) => s.id === open) ?? null;
  return (
    <>
      <TopBar title={`Khách lưu trú${name ? ` · ${name}` : ""}`} back="/luu-tru" />
      <main className="main stack">
        <div className="chips" role="group" aria-label="Mục">
          {([["lich", "Lịch phòng"], ["don", "Đơn lưu trú"], ["gia", "Bảng giá đêm"], ["khai_bao", "Khai báo lưu trú"], ...(payer ? [["tien_ve", "Tiền nền tảng về"]] : [])] as [Tab, string][]).map(([k, l]) => (
            <button key={k} type="button" className="chip" aria-pressed={tab === k} onClick={() => setTab(k)}>
              {l}{k === "don" && waiting.length ? <span className="n">{waiting.length}</span> : null}</button>
          ))}
        </div>
        {canOp && (tab === "lich" || tab === "don") ? (
          <div className="row"><button type="button" className="btn" onClick={() => setCreating(true)}>+ Đơn khách trực tiếp</button></div>
        ) : null}
        {waiting.length && tab === "lich" ? (
          <div className="card stack st-wait" style={{ padding: 12, gap: 6 }}>
            <b>{waiting.length} đơn OTA chờ xếp phòng</b>
            {waiting.map((s) => (
              <button key={s.id} type="button" className="st-wait-row" onClick={() => setOpen(s.id)}>
                <span>{s.guest_name} · {ddmm(s.checkin)} → {ddmm(s.checkout)} · {s.nights} đêm</span>
                <span className="muted small">{SRC_LABEL[s.source]}{s.ota_room_type ? ` · ${s.ota_room_type}` : ""}</span>
              </button>
            ))}
          </div>
        ) : null}
        {stays === null ? <div className="loading">Đang tải…</div>
          : tab === "lich" ? <Calendar rooms={rooms} stays={stays} onOpen={setOpen} />
          : tab === "don" ? <StayList stays={stays} rooms={rooms} onOpen={setOpen} />
          : tab === "gia" ? <Rates types={types} rooms={rooms} onSaved={load} />
          : tab === "tien_ve" ? <Payouts bid={bid} rooms={rooms} onDone={load} />
          : <Register bid={bid} name={name} />}
      </main>
      {cur ? <StaySheet stay={cur} rooms={rooms} canOp={canOp} onClose={() => setOpen(null)} onChanged={load} /> : null}
      {creating ? <NewStay bid={bid} rooms={rooms} types={types} onClose={() => setCreating(false)} onCreated={async (id) => { setCreating(false); await load(); setOpen(id); }} /> : null}
    </>
  );
}

/* ---------- Lịch phòng: dòng = phòng, cột = đêm ---------- */
function Calendar({ rooms, stays, onOpen }: { rooms: StayRoom[]; stays: Stay[]; onOpen: (id: string) => void }) {
  const wide = typeof window !== "undefined" && window.matchMedia("(min-width: 900px)").matches;
  const n = wide ? 14 : 7;
  const [start, setStart] = useState(todayVN());
  const days = useMemo(() => Array.from({ length: n }, (_, i) => addDaysISO(start, i)), [start, n]);
  const live = stays.filter((s) => s.status !== "huy");
  if (!rooms.length) return <Empty title="Toà chưa có phòng thuê theo đêm" />;
  return (
    <section className="stack" style={{ gap: 8 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <button type="button" className="btn ghost sm" onClick={() => setStart(addDaysISO(start, -n))}>‹ Trước</button>
        <button type="button" className="btn ghost sm" onClick={() => setStart(todayVN())}>Hôm nay</button>
        <button type="button" className="btn ghost sm" onClick={() => setStart(addDaysISO(start, n))}>Sau ›</button>
      </div>
      <div className="st-cal-wrap">
        <table className="st-cal">
          <thead><tr><th>Phòng</th>{days.map((d) => <th key={d} className={d === todayVN() ? "today" : undefined}>{dow(d)}<br />{ddmm(d)}</th>)}</tr></thead>
          <tbody>{rooms.map((r) => (
            <tr key={r.id}>
              <th scope="row">{r.code}<div className="muted small">{r.room_type ?? ""}</div></th>
              {days.map((d) => {
                const here = live.filter((s) => s.room_id === r.id && coversNight(s, d));
                if (!here.length) return <td key={d} />;
                const s = here[0];
                const first = s.checkin === d || d === days[0];
                return (
                  <td key={d} className={`st-cell st-${s.status}${here.length > 1 ? " st-clash" : ""}`}>
                    <button type="button" onClick={() => onOpen(s.id)} title={`${s.guest_name} · ${ddmm(s.checkin)} → ${ddmm(s.checkout)}`}>
                      {here.length > 1 ? `⚠ ${here.length} đơn` : first ? s.guest_name.split(" ").slice(-1)[0] : ""}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className="muted small" style={{ margin: 0 }}>Bấm vào ô có khách để xem đơn. Ô có dấu ⚠ là phòng có 2 đơn trùng đêm, sale kiểm tra lại.</p>
    </section>
  );
}

/* ---------- Danh sách đơn ---------- */
type LF = "cho_xep" | "sap_den" | "dang_o" | "da_tra" | "tat_ca";
function StayList({ stays, rooms, onOpen }: { stays: Stay[]; rooms: StayRoom[]; onOpen: (id: string) => void }) {
  const [f, setF] = useState<LF>("sap_den");
  const today = todayVN();
  const code = (id: string | null) => rooms.find((r) => r.id === id)?.code;
  const list = stays.filter((s) => f === "tat_ca" ? true : f === "cho_xep" ? s.status === "cho_xep" : f === "sap_den" ? s.status === "da_xep" && s.checkout > today
    : f === "dang_o" ? s.status === "dang_o" : s.status === "da_tra" || s.status === "huy");
  return (
    <section className="stack">
      <div className="chips" role="group" aria-label="Lọc đơn">
        {([["sap_den", "Chờ nhận phòng"], ["cho_xep", "Chờ xếp phòng"], ["dang_o", "Đang ở"], ["da_tra", "Đã trả / huỷ"], ["tat_ca", "Tất cả"]] as [LF, string][]).map(([k, l]) => (
          <button key={k} type="button" className="chip" aria-pressed={f === k} onClick={() => setF(k)}>{l}</button>
        ))}
      </div>
      {!list.length ? <Empty title="Không có đơn" /> : list.map((s) => (
        <button key={s.id} type="button" className="card st-item" onClick={() => onOpen(s.id)}>
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
            <b>{s.guest_name}</b>
            <span className={`tag ${s.paid_status === "da_thu" ? "st-ok" : s.pay_mode === "nen_tang" ? "" : "st-late"}`}>
              {s.paid_status === "da_thu" ? "Đã thu" : s.pay_mode === "nen_tang" ? "Nền tảng thu" : "Chưa thu"}</span>
          </div>
          {checkinPending(s) ? <div className="small" style={{ color: "var(--late)" }}>Chưa hoàn tất nhận phòng (giấy tờ / tiền)</div> : null}
          <div className="small">{dow(s.checkin)} {ddmm(s.checkin)} → {dow(s.checkout)} {ddmm(s.checkout)} · {s.nights} đêm · {s.guests} khách</div>
          <div className="small">{code(s.room_id) ? `Phòng ${code(s.room_id)}` : "Chưa xếp phòng"} · {STATUS_LABEL[s.status]} · {SRC_LABEL[s.source]} · <b>{vnd(s.amount)}</b></div>
        </button>
      ))}
    </section>
  );
}

/* ---------- Chi tiết đơn: xếp phòng, thu tiền, nhận / trả phòng ---------- */
/** tid: khách đã gắn với đơn từ lúc đặt phòng (SQL 160), chỉ cần bổ sung ảnh giấy tờ nếu thiếu */
type Guest = { key: number; name: string; idType: IdType; idNo: string; nationality: string; photos: Record<string, File | null>; tid?: string; tail?: string; hasPhotos?: boolean };
type GuestRow = { tenant_id: string; full_name: string; id_type: IdType; id_tail: string; nationality: string | null; has_photos: boolean };
let gseq = 0;
const newGuest = (name = ""): Guest => ({ key: ++gseq, name, idType: "cccd", idNo: "", nationality: "", photos: {} });

export function StaySheet({ stay: s, rooms, canOp, onClose, onChanged }: { stay: Stay; rooms: StayRoom[]; canOp: boolean; onClose: () => void; onChanged: () => Promise<void> | void }) {
  const { toast, isLeadUp } = useSession();
  const [busy, setBusy] = useState(false);
  const [bank, setBank] = useState<PaySettings | null | undefined>(undefined);
  const [guests, setGuests] = useState<Guest[]>([newGuest(s.guest_name)]);
  const [consent, setConsent] = useState(false);
  const [payMode, setPayMode] = useState<PayMode>(s.pay_mode === "nen_tang" ? "nen_tang" : "tai_quay");
  const [amt, setAmt] = useState(""); const [why, setWhy] = useState("");
  const [linked, setLinked] = useState<GuestRow[]>([]);
  const [cancelWhy, setCancelWhy] = useState<string | null>(null);
  useEffect(() => { void buildingBank(s.building_id).then(setBank); }, [s.building_id]);
  useEffect(() => {
    supabase.rpc("stay_guest_list", { p_stay: s.id }).then(({ data }) => {
      const rows = (data as GuestRow[] | null) ?? [];
      setLinked(rows);
      if (rows.length) setGuests(rows.map((r) => ({ key: ++gseq, name: r.full_name, idType: r.id_type, idNo: "", nationality: r.nationality ?? "", photos: {}, tid: r.tenant_id, tail: r.id_tail, hasPhotos: r.has_photos })));
    });
  }, [s.id, s.status, s.updated_at]);
  const roomCode = rooms.find((r) => r.id === s.room_id)?.code;
  const roomOpts = rooms.map((r) => [r.id, `Phòng ${r.code}${r.room_type ? ` · ${r.room_type}` : ""}`] as [string, string]);
  const needPay = s.paid_status !== "da_thu" && s.pay_mode !== "nen_tang" && s.status !== "huy";
  const pending = checkinPending(s);
  const guestsOk = linked.length > 0 && linked.every((g) => g.has_photos);
  const moneyOk = s.pay_mode === "nen_tang" || s.paid_status === "da_thu";
  const early = s.checkin > todayVN();
  // đang chờ khách chuyển khoản lúc nhận phòng: hỏi lại máy chủ mỗi 8 giây để thấy tiền về (SePay)
  useEffect(() => {
    if (!pending || moneyOk) return;
    const t = window.setInterval(() => void onChanged(), 8000);
    return () => window.clearInterval(t);
  }, [pending, moneyOk, onChanged]);

  async function run<T>(fn: () => PromiseLike<{ data: T; error: unknown }>, ok: string, after?: (d: T) => void) {
    setBusy(true);
    const { data, error } = await fn();
    setBusy(false);
    if (error) { toast(friendlyError(error)); return false; }
    after?.(data); toast(ok); await onChanged(); return true;
  }
  const setG = (k: number, p: Partial<Guest>) => setGuests((g) => g.map((x) => (x.key === k ? { ...x, ...p } : x)));

  async function checkin() {
    for (const [i, g] of guests.entries()) {
      const who = `Khách ${i + 1}${g.name.trim() ? ` (${g.name.trim()})` : ""}`;
      if (g.tid) {
        const miss = g.hasPhotos ? [] : ID_PHOTOS[g.idType].filter((p) => p.required && !g.photos[p.label]);
        if (miss.length) return toast(`${who}: cần ảnh ${ID_NAME[g.idType]} ${miss.map((p) => p.text.toLowerCase()).join(", ")}.`);
        continue;
      }
      if (g.name.trim().length < 2) return toast(`${who}: nhập họ tên.`);
      const id = normId(g.idType, g.idNo); const bad = idError(g.idType, id);
      if (bad) return toast(`${who}: ${bad}.`);
      if (g.idType === "passport" && !g.nationality.trim()) return toast(`${who}: nhập quốc tịch.`);
      const miss = ID_PHOTOS[g.idType].filter((p) => p.required && !g.photos[p.label]);
      if (miss.length) return toast(`${who}: cần ảnh ${ID_NAME[g.idType]} ${miss.map((p) => p.text.toLowerCase()).join(", ")}.`);
    }
    if (!consent) return toast("Cần tích xác nhận khách đồng ý cho lưu giấy tờ.");
    setBusy(true);
    const ids: string[] = [];
    for (const g of guests) {
      if (g.tid) {
        for (const ph of ID_PHOTOS[g.idType]) {
          const f = g.photos[ph.label]; if (!f) continue;
          try { await uploadFile({ kind: "cccd", buildingId: s.building_id, tenantId: g.tid }, f, { label: ph.label }); }
          catch (e) { setBusy(false); return toast(`Chưa tải được ảnh giấy tờ của ${g.name.trim()}: ${friendlyError(e)}`); }
        }
        ids.push(g.tid); continue;
      }
      const t = await supabase.from("tenants").insert({
        building_id: s.building_id, full_name: g.name.trim(), id_number: normId(g.idType, g.idNo), id_type: g.idType,
        nationality: g.idType === "passport" ? g.nationality.trim() : null, cccd_consent_at: new Date().toISOString(),
        cccd_consent_note: `Khách lưu trú qua ngày, đơn ${s.pay_code}`, note: `Khách lưu trú ${ddmm(s.checkin)}-${ddmm(s.checkout)}`,
      }).select("id").single();
      if (t.error) { setBusy(false); return toast(`Chưa lưu được khách ${g.name.trim()}: ${friendlyError(t.error)}`); }
      for (const ph of ID_PHOTOS[g.idType]) {
        const f = g.photos[ph.label]; if (!f) continue;
        try { await uploadFile({ kind: "cccd", buildingId: s.building_id, tenantId: t.data.id }, f, { label: ph.label }); }
        catch (e) { setBusy(false); return toast(`Chưa tải được ảnh giấy tờ của ${g.name.trim()}: ${friendlyError(e)}`); }
      }
      ids.push(t.data.id);
    }
    setBusy(false);
    await run(() => supabase.rpc("stay_checkin", { p_stay: s.id, p_tenants: ids }), "Đã lưu giấy tờ khách.");
  }

  return (
    <Sheet open onClose={onClose} title={s.guest_name} wide>
      <div className="stack">
        <div className="card stack" style={{ padding: 12, gap: 4 }}>
          <div className="row" style={{ justifyContent: "space-between" }}><b>{STATUS_LABEL[s.status]}</b><span className="muted small">{SRC_LABEL[s.source]}{s.ota_code ? ` · ${s.ota_code}` : ""}{(s.room_no ?? 1) > 1 ? ` · phòng ${s.room_no}` : ""}</span></div>
          <div>{dow(s.checkin)} {ddmmyyyy(s.checkin)} → {dow(s.checkout)} {ddmmyyyy(s.checkout)} · <b>{s.nights} đêm</b> · {s.guests} khách</div>
          <div>{roomCode ? `Phòng ${roomCode}` : "Chưa xếp phòng"}{s.ota_room_type ? ` · OTA: ${s.ota_room_type}` : ""}</div>
          <div>Tiền phòng <b>{vnd(s.amount)}</b>{s.commission ? <span className="muted"> · hoa hồng OTA {vnd(s.commission)}</span> : null}</div>
          <div className="small">{PAY_MODE_LABEL[s.pay_mode]} · {s.paid_status === "da_thu" ? <b style={{ color: "var(--s-done)" }}>Đã thu</b> : <b style={{ color: "var(--late)" }}>Chưa thu</b>}</div>
          {s.guest_phone ? <div className="small muted">SĐT: {s.guest_phone}</div> : null}
          {linked.length ? <div className="small muted">Giấy tờ: {linked.map((g) => `${g.full_name} · ${ID_NAME[g.id_type]} ···${g.id_tail}${g.has_photos ? "" : " (chưa có ảnh)"}`).join("; ")}</div> : null}
          {s.note ? <div className="small muted">{s.note}</div> : null}
        </div>

        {canOp && ["cho_xep", "da_xep", "dang_o"].includes(s.status) ? (
          <label className="field"><span>{s.room_id ? "Đổi phòng" : "Xếp phòng"}</span>
            <Combo id="st-room" value={s.room_id ?? ""} options={roomOpts} placeholder="Chọn phòng" label="Phòng" disabled={busy}
              onChange={(v) => void run(() => supabase.rpc("stay_assign_room", { p_stay: s.id, p_room: v }), "Đã xếp phòng.",
                (ov) => { if (Number(ov) > 0) toast(`Lưu ý: phòng này đã có ${ov} đơn khác trùng đêm.`); })} /></label>
        ) : null}

        {needPay ? (
          <section className="stack" style={{ gap: 8 }}>
            <b>Thu tiền chuyển khoản</b>
            {bank === undefined ? <div className="loading">Đang tải…</div> : bank === null ? <p className="small muted">{NO_BANK_MSG}</p>
              : <PayQR bank={bank} amount={s.amount} code={s.pay_code} toast={toast} note="Khách quét mã này, hoặc sale nhận tiền rồi chuyển lại cho công ty với đúng nội dung. Ngân hàng báo có thì đơn tự chuyển Đã thu." />}
            {canOp ? <button type="button" className="btn secondary" disabled={busy}
              onClick={() => window.confirm(`Xác nhận đã nhận đủ ${vnd(s.amount)} chuyển khoản cho đơn ${s.pay_code}?`) && void run(() => supabase.rpc("stay_mark_paid", { p_stay: s.id }), "Đã ghi nhận chuyển khoản.")}>
              Đã nhận chuyển khoản</button> : null}
          </section>
        ) : null}

        {isLeadUp && s.paid_status !== "da_thu" && s.status !== "huy" ? (
          <details>
            <summary className="small">Sửa giá đơn (Leader sale trở lên)</summary>
            <div className="stack" style={{ marginTop: 8 }}>
              <input className="input num" inputMode="decimal" placeholder={String(s.amount)} value={amt} onChange={(e) => setAmt(e.target.value)} aria-label="Giá mới" />
              <input className="input" placeholder="Lý do sửa giá" value={why} onChange={(e) => setWhy(e.target.value)} aria-label="Lý do" />
              <button type="button" className="btn secondary" disabled={busy || parseMoney(amt) == null}
                onClick={() => void run(() => supabase.rpc("stay_set_amount", { p_stay: s.id, p_amount: parseMoney(amt), p_reason: why.trim() }), "Đã sửa giá.", () => { setAmt(""); setWhy(""); })}>Lưu giá</button>
            </div>
          </details>
        ) : null}

        {canOp && (s.status === "cho_xep" || s.status === "da_xep") ? (
          <section className="card stack" style={{ padding: 12, gap: 8 }} aria-label="Khách nhận phòng">
            <b>Khách nhận phòng</b>
            {s.source !== "truc_tiep" ? (
              <label className="field"><span>Thanh toán</span>
                <Combo id="st-pay" value={payMode} options={OTA_PAY_OPTS} label="Cách thanh toán" disabled={busy || s.paid_status === "da_thu"} onChange={(v) => setPayMode(v)} /></label>
            ) : null}
            <button type="button" className="btn" disabled={busy || !s.room_id || early || (s.source === "truc_tiep" && s.pay_mode === "truoc" && s.paid_status !== "da_thu")}
              onClick={() => void run(() => supabase.rpc("stay_start_checkin", { p_stay: s.id, p_pay_mode: s.source === "truc_tiep" ? null : payMode }), "Khách đã nhận phòng. Chụp giấy tờ để hoàn tất.")}>
              {!s.room_id ? "Xếp phòng trước" : early ? `Nhận phòng từ ${ddmm(s.checkin)}` : s.source === "truc_tiep" && s.pay_mode === "truoc" && s.paid_status !== "da_thu" ? "Khách chuyển khoản trước" : "Lưu · khách nhận phòng"}</button>
            <span className="small muted">Phòng chuyển sang Đang cho thuê. Sau đó chụp CCCD / hộ chiếu{s.source !== "truc_tiep" ? ", thu tiền nếu khách trả lúc nhận phòng" : ""} để hoàn tất.</span>
          </section>
        ) : null}

        {pending ? (
          <section className="card stack" style={{ padding: 12, gap: 6 }} aria-label="Hoàn tất nhận phòng">
            <b style={{ color: "var(--late)" }}>Chưa hoàn tất nhận phòng</b>
            <div className="small">{guestsOk ? "✓" : "✗"} Giấy tờ khách: {guestsOk ? "đủ" : "cần số và ảnh CCCD / hộ chiếu của từng khách"}</div>
            <div className="small">{moneyOk ? "✓" : "✗"} Tiền phòng: {s.paid_status === "da_thu" ? "đã thu" : s.pay_mode === "nen_tang" ? "khách đã trả trên nền tảng" : `chờ khách chuyển khoản ${vnd(s.amount)} (mã QR bên dưới)`}</div>
            {guestsOk && moneyOk ? <span className="small muted">Đang cập nhật…</span> : null}
          </section>
        ) : s.status === "dang_o" && s.checkin_done_at ? <p className="small" style={{ margin: 0, color: "var(--s-done)" }}>✓ Đã hoàn tất nhận phòng</p> : null}

        {canOp && pending && !guestsOk ? (
          <section className="stack" aria-label="Giấy tờ khách">
            <b>Giấy tờ từng khách lưu trú</b>
            {guests.map((g, i) => (
              <fieldset key={g.key} className="occ-person stack">
                <legend className="row" style={{ justifyContent: "space-between", width: "100%", flexWrap: "nowrap" }}>
                  <b>Khách {i + 1}</b>
                  {guests.length > 1 && !g.tid ? <button type="button" className="btn ghost sm" onClick={() => setGuests(guests.filter((x) => x.key !== g.key))}>Bỏ</button> : null}
                </legend>
                {g.tid ? (
                  <div className="small">{g.name} · {ID_NAME[g.idType]} ···{g.tail}{g.idType === "passport" && g.nationality ? ` · ${g.nationality}` : ""}
                    <span className="muted">{g.hasPhotos ? " · đã có ảnh giấy tờ" : " · nhập lúc đặt phòng, cần chụp ảnh giấy tờ"}</span></div>
                ) : <>
                <label className="field"><span>Họ tên *</span><input className="input" value={g.name} onChange={(e) => setG(g.key, { name: e.target.value })} /></label>
                <label className="field"><span>Giấy tờ</span><Combo value={g.idType} options={ID_TYPES} label={`Giấy tờ khách ${i + 1}`} onChange={(k) => setG(g.key, { idType: k, idNo: "", photos: {} })} /></label>
                <div className="row" style={{ alignItems: "flex-start" }}>
                  {g.idType === "passport" ? <label className="field" style={{ flex: "1 1 150px" }}><span>Quốc tịch *</span><input className="input" value={g.nationality} onChange={(e) => setG(g.key, { nationality: e.target.value })} /></label> : null}
                  <label className="field" style={{ flex: "1 1 150px" }}><span>Số {ID_NAME[g.idType]} *</span>
                    <input className="input num" autoCapitalize="characters" inputMode={g.idType === "passport" ? "text" : "numeric"} value={g.idNo}
                      onChange={(e) => setG(g.key, { idNo: g.idType === "passport" ? e.target.value.toUpperCase() : e.target.value.replace(/[^\d\s]/g, "") })} /></label>
                </div>
                </>}
                {g.tid && g.hasPhotos ? null : <div className="row" style={{ alignItems: "flex-start" }}>
                  {ID_PHOTOS[g.idType].map((ph) => (
                    <label key={ph.label} className="field" style={{ flex: "1 1 150px" }}><span>Ảnh {ph.text.toLowerCase()}{ph.required ? " *" : " (nếu có)"}</span>
                      <input className="input" type="file" accept="image/*" capture="environment" onChange={(e) => setG(g.key, { photos: { ...g.photos, [ph.label]: e.target.files?.[0] ?? null } })} /></label>
                  ))}
                </div>}
              </fieldset>
            ))}
            <button type="button" className="btn secondary sm" onClick={() => setGuests([...guests, newGuest()])}>+ Thêm khách</button>
            <label className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} style={{ marginTop: 4 }} />
              <span className="small">Khách đồng ý để công ty lưu số và ảnh CCCD / hộ chiếu nhằm quản lý lưu trú và khai báo lưu trú.</span>
            </label>
            <button type="button" className="btn" disabled={busy} onClick={() => void checkin()}>{busy ? "Đang lưu…" : "Lưu giấy tờ"}</button>
          </section>
        ) : null}

        {canOp && (s.status === "cho_xep" || s.status === "da_xep") && s.paid_status !== "da_thu" ? (
          cancelWhy === null ? (
            <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start", color: "var(--danger)" }} disabled={busy} onClick={() => setCancelWhy("")}>Huỷ đơn</button>
          ) : (
            <section className="card stack" style={{ padding: 12, gap: 8 }} aria-label="Huỷ đơn">
              <b>Huỷ đơn lưu trú</b>
              <span className="small muted">Đơn huỷ không còn hiện trong lịch phòng và danh sách chờ.{s.source !== "truc_tiep" ? " Đặt phòng OTA gốc cũng chuyển Đã huỷ; nhớ huỷ trên ezCloud / OTA nếu cần." : ""}</span>
              <input className="input" placeholder="Lý do huỷ, vd. khách không đến, đặt nhầm" value={cancelWhy} maxLength={300} onChange={(e) => setCancelWhy(e.target.value)} aria-label="Lý do huỷ" />
              <div className="row">
                <button type="button" className="btn" style={{ background: "var(--danger)" }} disabled={busy || cancelWhy.trim().length < 5}
                  onClick={() => window.confirm(`Huỷ đơn của ${s.guest_name}?`) && void run(() => supabase.rpc("stay_cancel", { p_stay: s.id, p_reason: cancelWhy.trim() }), "Đã huỷ đơn.", () => onClose())}>Xác nhận huỷ</button>
                <button type="button" className="btn ghost" disabled={busy} onClick={() => setCancelWhy(null)}>Không huỷ</button>
              </div>
            </section>
          )
        ) : null}

        {canOp && pending && s.paid_status !== "da_thu" ? (
          <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} disabled={busy}
            onClick={() => window.confirm("Đưa đơn về Chờ nhận phòng? Phòng chuyển lại Trống.") && void run(() => supabase.rpc("stay_undo_checkin", { p_stay: s.id }), "Đã đưa về chờ nhận phòng.")}>
            Bấm nhầm, khách chưa nhận phòng</button>
        ) : null}

        {canOp && s.status === "dang_o" && !pending ? (
          <button type="button" className="btn secondary" disabled={busy}
            onClick={() => window.confirm("Khách đã trả phòng? Phòng sẽ chuyển về Trống.") && void run(() => supabase.rpc("stay_checkout", { p_stay: s.id }), "Đã trả phòng.", () => onClose())}>
            Trả phòng</button>
        ) : null}

        {s.history?.length ? (
          <details><summary className="small">Lịch sử đơn</summary>
            <ul className="small muted" style={{ paddingLeft: 18 }}>{s.history.map((h, i) => <li key={i}>{h.at} · {h.by}: {h.what}</li>)}</ul>
          </details>
        ) : null}
        <p className="small muted" style={{ margin: 0 }}>Mã đơn: {s.pay_code}</p>
      </div>
    </Sheet>
  );
}

/* ---------- Đơn khách trực tiếp ---------- */
function NewStay({ bid, rooms, types, onClose, onCreated }: { bid: string; rooms: StayRoom[]; types: StayType[]; onClose: () => void; onCreated: (id: string) => void }) {
  const { toast } = useSession();
  const today = todayVN();
  const [room, setRoom] = useState("");
  const [cin, setCin] = useState(today);
  const [cout, setCout] = useState(addDaysISO(today, 1));
  const [name, setName] = useState(""); const [phone, setPhone] = useState(""); const [n, setN] = useState("1"); const [note, setNote] = useState("");
  const [idType, setIdType] = useState<IdType>("cccd"); const [idNo, setIdNo] = useState(""); const [nat, setNat] = useState(""); const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const r = rooms.find((x) => x.id === room);
  const price = types.find((t) => t.id === r?.room_type_id)?.nightly_price ?? null;
  const nights = Math.max(0, Math.round((Date.parse(cout) - Date.parse(cin)) / 86400000));
  async function save() {
    if (!room) return toast("Chọn phòng.");
    if (nights < 1) return toast("Ngày trả phòng phải sau ngày nhận phòng.");
    if (name.trim().length < 2) return toast("Nhập tên khách.");
    const id = normId(idType, idNo), bad = idError(idType, id);
    if (bad) return toast(`Giấy tờ khách: ${bad}.`);
    if (idType === "passport" && !nat.trim()) return toast("Nhập quốc tịch của khách.");
    if (!ok) return toast("Cần tích xác nhận khách đồng ý cho lưu số giấy tờ.");
    setBusy(true);
    const { data, error } = await supabase.rpc("stay_create_direct", { p_building: bid, p_room: room, p_checkin: cin, p_checkout: cout, p_guest_name: name.trim(), p_phone: phone.trim() || null, p_guests: Number(n) || 1, p_note: note.trim() || null,
      p_id_type: idType, p_id_number: id, p_nationality: idType === "passport" ? nat.trim() : null });
    setBusy(false);
    if (error) return toast(friendlyError(error));
    const d = data as { id: string; overlaps: number };
    toast(d.overlaps ? `Đã tạo đơn. Lưu ý: phòng đã có ${d.overlaps} đơn khác trùng đêm.` : "Đã tạo đơn. Gửi mã QR cho khách chuyển khoản.");
    onCreated(d.id);
  }
  return (
    <Sheet open onClose={onClose} title="Đơn khách trực tiếp">
      <div className="stack">
        <label className="field"><span>Phòng *</span>
          <Combo id="ns-room" value={room} options={rooms.map((x) => [x.id, `Phòng ${x.code}${x.room_type ? ` · ${x.room_type}` : ""}`] as [string, string])} placeholder="Chọn phòng" label="Phòng" onChange={setRoom} /></label>
        <div className="row">
          <label className="field" style={{ flex: 1 }}><span>Nhận phòng *</span><input className="input" type="date" value={cin} min={addDaysISO(today, -1)} onChange={(e) => setCin(e.target.value)} /></label>
          <label className="field" style={{ flex: 1 }}><span>Trả phòng *</span><input className="input" type="date" value={cout} min={addDaysISO(cin, 1)} onChange={(e) => setCout(e.target.value)} /></label>
        </div>
        <label className="field"><span>Tên khách (theo giấy tờ) *</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ flex: "1 1 160px" }}><span>Giấy tờ *</span>
            <Combo id="ns-idtype" value={idType} options={ID_TYPES} label="Loại giấy tờ" onChange={(k) => { setIdType(k); setIdNo(""); }} /></label>
          <label className="field" style={{ flex: "1 1 160px" }}><span>Số {ID_NAME[idType]} *</span>
            <input className="input num" autoCapitalize="characters" inputMode={idType === "passport" ? "text" : "numeric"} value={idNo}
              onChange={(e) => setIdNo(idType === "passport" ? e.target.value.toUpperCase() : e.target.value.replace(/[^\d\s]/g, ""))} /></label>
          {idType === "passport" ? <label className="field" style={{ flex: "1 1 160px" }}><span>Quốc tịch *</span><input className="input" value={nat} maxLength={60} onChange={(e) => setNat(e.target.value)} /></label> : null}
        </div>
        <div className="row">
          <label className="field" style={{ flex: 2 }}><span>Số điện thoại (không bắt buộc)</span><input className="input" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
          <label className="field" style={{ flex: 1 }}><span>Số khách</span><input className="input num" inputMode="numeric" value={n} onChange={(e) => setN(e.target.value.replace(/\D/g, ""))} /></label>
        </div>
        <label className="field"><span>Ghi chú</span><input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="card" style={{ padding: 12 }}>
          {!room ? <span className="muted small">Chọn phòng để xem giá.</span>
            : price == null ? <span className="small" style={{ color: "var(--late)" }}>Loại phòng {r?.room_type ?? ""} chưa có giá đêm. Leader sale nhập ở mục Bảng giá đêm.</span>
            : <span>{vnd(price)} × {nights} đêm = <b>{vnd(price * nights)}</b> <span className="muted small">(giá theo bảng giá đêm, sale không sửa)</span></span>}
        </div>
        <label className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
          <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} style={{ marginTop: 4 }} />
          <span className="small">Khách đồng ý để công ty lưu số CCCD / hộ chiếu nhằm quản lý lưu trú và khai báo lưu trú.</span>
        </label>
        <p className="small muted" style={{ margin: 0 }}>Khách trực tiếp chuyển khoản đủ tiền trước khi nhận phòng. Lúc nhận phòng chụp ảnh giấy tờ của từng khách.</p>
        <button type="button" className="btn" disabled={busy || price == null} onClick={() => void save()}>{busy ? "Đang lưu…" : "Tạo đơn"}</button>
      </div>
    </Sheet>
  );
}

/* ---------- Bảng giá đêm theo loại phòng ---------- */
function Rates({ types, rooms, onSaved }: { types: StayType[]; rooms: StayRoom[]; onSaved: () => void }) {
  const { isLeadUp, toast } = useSession();
  const used = new Set(rooms.map((r) => r.room_type_id));
  const shown = types.filter((t) => used.has(t.id) || t.nightly_price != null);
  return (
    <section className="stack">
      <p className="small muted" style={{ margin: 0 }}>
        Giá 1 đêm áp cho đơn khách trực tiếp, lấy theo giá đang bán trên OTA. "Tên trên OTA" là tên loại phòng trong email ezCloud (ví dụ Deluxe Double Room), để đơn OTA tự gắn đúng loại phòng.
        {isLeadUp ? "" : " Chỉ Leader sale trở lên sửa được."}</p>
      {!shown.length ? <Empty title="Toà chưa có loại phòng cho phòng thuê đêm">Gắn loại phòng cho phòng trong trang toà.</Empty>
        : shown.map((t) => <RateRow key={t.id} t={t} edit={isLeadUp} toast={toast} onSaved={onSaved} />)}
    </section>
  );
}
function RateRow({ t, edit, toast, onSaved }: { t: StayType; edit: boolean; toast: (m: string) => void; onSaved: () => void }) {
  const [p, setP] = useState(t.nightly_price != null ? String(t.nightly_price) : "");
  const [names, setNames] = useState(t.ota_names.join("; "));
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    const { error } = await supabase.rpc("room_type_set_night", { p_type: t.id, p_price: p.trim() ? parseMoney(p) : null, p_ota_names: names.split(";").map((x) => x.trim()).filter(Boolean) });
    setBusy(false);
    if (error) return toast(friendlyError(error));
    toast(`Đã lưu giá đêm ${t.name}.`); onSaved();
  }
  return (
    <div className="card stack" style={{ padding: 12, gap: 6 }}>
      <b>{t.name}</b>
      {edit ? (
        <>
          <label className="field"><span>Giá 1 đêm (đ)</span><input className="input num" inputMode="decimal" value={p} onChange={(e) => setP(e.target.value)} /></label>
          <label className="field"><span>Tên trên OTA (nhiều tên cách nhau dấu ;)</span><input className="input" value={names} onChange={(e) => setNames(e.target.value)} placeholder="VD: Deluxe Double Room; Double Room" /></label>
          <div className="row"><button type="button" className="btn secondary sm" disabled={busy} onClick={() => void save()}>{busy ? "Đang lưu…" : "Lưu"}</button></div>
        </>
      ) : (
        <div className="small">{t.nightly_price != null ? <b>{vnd(t.nightly_price)}/đêm</b> : <span className="muted">Chưa có giá đêm</span>}{t.ota_names.length ? ` · OTA: ${t.ota_names.join(", ")}` : ""}</div>
      )}
    </div>
  );
}

/* ---------- Danh sách khai báo lưu trú ---------- */
type Reg = { room_code: string | null; full_name: string; id_type: string; id_number: string; nationality: string | null; date_of_birth: string | null; id_address: string | null; checkin: string; checkout: string; source: string; pay_code: string };
function Register({ bid, name }: { bid: string; name: string }) {
  const { toast } = useSession();
  const [day, setDay] = useState(todayVN());
  const [rows, setRows] = useState<Reg[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setRows(null); setErr(null);
    supabase.rpc("stay_guest_register", { p_building: bid, p_date: day }).then(({ data, error }) => {
      if (error) setErr(friendlyError(error)); else setRows((data as Reg[]) ?? []);
    });
  }, [bid, day]);
  async function exportXlsx() {
    if (!rows?.length) return;
    const { Workbook } = await import("exceljs");
    const wb = new Workbook(); const ws = wb.addWorksheet("Khai báo lưu trú");
    ws.addRow([`DANH SÁCH KHÁCH LƯU TRÚ ĐÊM ${ddmmyyyy(day)} · ${name}`]); ws.getRow(1).font = { bold: true, size: 13 };
    ws.addRow([]);
    const head = ws.addRow(["STT", "Phòng", "Họ tên", "Giấy tờ", "Số giấy tờ", "Quốc tịch", "Ngày sinh", "Địa chỉ trên giấy tờ", "Ngày đến", "Ngày đi", "Nguồn"]);
    head.font = { bold: true, color: { argb: "FFFFFFFF" } };
    head.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF596824" } }; });
    rows.forEach((r, i) => ws.addRow([i + 1, r.room_code ?? "", r.full_name, r.id_type === "passport" ? "Hộ chiếu" : "CCCD", r.id_number, r.nationality ?? (r.id_type === "cccd" ? "Việt Nam" : ""),
      r.date_of_birth ? ddmmyyyy(r.date_of_birth) : "", r.id_address ?? "", ddmmyyyy(r.checkin), ddmmyyyy(r.checkout), SRC_LABEL[r.source as keyof typeof SRC_LABEL] ?? r.source]));
    [6, 8, 26, 10, 16, 12, 12, 36, 12, 12, 14].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    ws.getColumn(5).numFmt = "@";
    await saveWorkbook(wb, `khai-bao-luu-tru-${name || "toa"}-${day}.xlsx`);
    toast("Đã xuất file khai báo lưu trú.");
  }
  return (
    <section className="stack">
      <div className="row">
        <label className="field" style={{ flex: "0 1 200px" }}><span>Đêm lưu trú</span><input className="input" type="date" value={day} onChange={(e) => setDay(e.target.value)} /></label>
        <button type="button" className="btn secondary" disabled={!rows?.length} onClick={() => void exportXlsx()} style={{ alignSelf: "flex-end" }}>Xuất Excel</button>
      </div>
      <p className="small muted" style={{ margin: 0 }}>Khách đã nhận phòng và ở đêm này. Dùng để báo lưu trú với công an phường (khách nước ngoài bắt buộc). File có số giấy tờ đầy đủ: không gửi ra ngoài.</p>
      {err ? <p className="small muted">{err}</p> : rows === null ? <div className="loading">Đang tải…</div> : !rows.length ? <Empty title="Không có khách lưu trú đêm này" /> : (
        <div className="dt-wrap"><table className="dt cards">
          <thead><tr><th>Phòng</th><th>Họ tên</th><th>Giấy tờ</th><th>Ngày đến – đi</th></tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={i}><td data-label="Phòng">{r.room_code}</td><td data-label="Họ tên">{r.full_name}</td>
              <td data-label="Giấy tờ">{r.id_type === "passport" ? `Hộ chiếu ${r.nationality ?? ""}` : "CCCD"} ···{r.id_number.slice(-4)}</td>
              <td data-label="Ngày đến – đi">{ddmm(r.checkin)} – {ddmm(r.checkout)}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </section>
  );
}

/* ---------- Kế toán xác nhận tiền Agoda / Trip.com về (SQL 155) ---------- */
type Payout = { id: string; source: string; received_on: string; amount: number; gross: number; commission: number; diff: number; stays_count: number; note: string | null };
function Payouts({ bid, rooms, onDone }: { bid: string; rooms: StayRoom[]; onDone: () => Promise<void> | void }) {
  const { toast } = useSession();
  const [list, setList] = useState<Stay[] | null>(null);
  const [hist, setHist] = useState<Payout[]>([]);
  const [src, setSrc] = useState<"agoda" | "trip" | "">("");
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [day, setDay] = useState(todayVN());
  const [amt, setAmt] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [a, h] = await Promise.all([
      supabase.from("stays").select("*").eq("building_id", bid).eq("pay_mode", "nen_tang").eq("paid_status", "chua_thu").neq("status", "huy").order("checkin").limit(300),
      supabase.from("stay_payouts").select("*").eq("building_id", bid).order("received_on", { ascending: false }).limit(20),
    ]);
    if (a.error) { toast(friendlyError(a.error)); setList([]); return; }
    setList((a.data as Stay[]) ?? []); setHist((h.data as Payout[]) ?? []);
  }, [bid, toast]);
  useEffect(() => { void load(); }, [load]);
  const srcs = useMemo(() => [...new Set((list ?? []).map((s) => s.source))] as ("agoda" | "trip")[], [list]);
  useEffect(() => { if (!src && srcs.length) setSrc(srcs[0]); }, [src, srcs]);
  const shown = (list ?? []).filter((s) => s.source === src);
  const sel = shown.filter((s) => pick.has(s.id));
  const gross = sel.reduce((n, s) => n + Number(s.amount), 0);
  const com = sel.reduce((n, s) => n + Number(s.commission), 0);
  const got = parseMoney(amt);
  const code = (id: string | null) => rooms.find((r) => r.id === id)?.code;
  const toggle = (id: string) => setPick((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  async function save() {
    if (!sel.length) return toast("Chọn các đơn có trong lần chuyển tiền này.");
    if (got == null || got <= 0) return toast("Nhập số tiền thực nhận.");
    if (!com && got > gross) return toast("Số tiền nhận lớn hơn tổng giá các đơn đã chọn.");
    const exp = com ? gross - com : got;
    if (!window.confirm(`Xác nhận ${sel.length} đơn ${SRC_LABEL[src as "agoda"]}: tiền về ${vnd(got)} ngày ${ddmmyyyy(day)}?` + (com && got !== exp ? `\nLệch ${vnd(got - exp)} so với số dự kiến ${vnd(exp)}.` : ""))) return;
    setBusy(true);
    const { data, error } = await supabase.rpc("stay_payout_confirm", { p_stays: sel.map((s) => s.id), p_received_on: day, p_amount: got, p_note: note.trim() || null });
    setBusy(false);
    if (error) return toast(friendlyError(error));
    const r = data as { commission: number; diff: number };
    toast(`Đã ghi doanh thu ${vnd(gross)} và chi phí hoa hồng ${vnd(r.commission)}.` + (r.diff ? ` Lệch ${vnd(r.diff)}, kiểm tra với nền tảng.` : ""));
    setPick(new Set()); setAmt(""); setNote("");
    await load(); await onDone();
  }
  if (list === null) return <div className="loading">Đang tải…</div>;
  return (
    <section className="stack">
      <p className="small muted" style={{ margin: 0 }}>
        Khách Agoda / Trip.com đã trả cho nền tảng. Khi tiền về tài khoản công ty: chọn các đơn trong lần chuyển, nhập số tiền thực nhận.
        App ghi doanh thu bằng giá khách trả theo ngày tiền về, và ghi khoản chi "Hoa hồng OTA". Email có hoa hồng thì lấy theo email; không có thì hoa hồng = tổng giá − số tiền nhận.</p>
      {!list.length ? <Empty title="Không có đơn nào chờ tiền nền tảng về" /> : (
        <>
          {srcs.length > 1 ? (
            <label className="field"><span>Nền tảng</span>
              <Combo value={src} options={srcs.map((k) => [k, SRC_LABEL[k]] as [typeof k, string])} label="Nền tảng" onChange={(v) => { setSrc(v); setPick(new Set()); }} /></label>
          ) : null}
          <div className="stack" style={{ gap: 6 }}>
            {shown.map((s) => (
              <label key={s.id} className="card row" style={{ padding: 10, flexWrap: "nowrap", alignItems: "flex-start", gap: 10 }}>
                <input type="checkbox" checked={pick.has(s.id)} onChange={() => toggle(s.id)} style={{ marginTop: 4 }} />
                <span className="stack" style={{ gap: 2, flex: 1 }}>
                  <span><b>{s.guest_name}</b> · {s.ota_code ?? s.pay_code}{(s.room_no ?? 1) > 1 ? ` · phòng ${s.room_no}` : ""}</span>
                  <span className="small">{ddmm(s.checkin)} → {ddmm(s.checkout)} · {s.nights} đêm · {code(s.room_id) ? `P.${code(s.room_id)}` : "chưa xếp phòng"} · {STATUS_LABEL[s.status]}</span>
                  <span className="small">Giá khách trả <b>{vnd(Number(s.amount))}</b>{Number(s.commission) ? ` · hoa hồng email ${vnd(Number(s.commission))}` : ""}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="card stack" style={{ padding: 12, gap: 8 }}>
            <div className="small">Đã chọn {sel.length} đơn · tổng giá <b>{vnd(gross)}</b>{com ? <> · hoa hồng email {vnd(com)} · dự kiến nhận <b>{vnd(gross - com)}</b></> : null}</div>
            <div className="row">
              <label className="field" style={{ flex: "1 1 140px" }}><span>Ngày tiền về</span><input className="input" type="date" value={day} max={todayVN()} onChange={(e) => e.target.value && setDay(e.target.value)} /></label>
              <label className="field" style={{ flex: "1 1 140px" }}><span>Số tiền thực nhận</span><input className="input num" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
            </div>
            {sel.length && got != null && got > 0 ? (
              com ? (got !== gross - com ? <div className="small" style={{ color: "var(--late)" }}>Lệch {vnd(got - (gross - com))} so với số dự kiến. Vẫn ghi được, kế toán kiểm tra lại với nền tảng.</div> : null)
                : <div className="small">Hoa hồng ghi nhận: <b>{vnd(Math.max(0, gross - got))}</b> ({gross ? Math.round(((gross - got) / gross) * 1000) / 10 : 0}%)</div>
            ) : null}
            <label className="field"><span>Ghi chú (không bắt buộc)</span><input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="VD: mã chuyển tiền của Agoda" /></label>
            <button type="button" className="btn" disabled={busy || !sel.length} onClick={() => void save()}>{busy ? "Đang lưu…" : "Xác nhận tiền về"}</button>
          </div>
        </>
      )}
      {hist.length ? (
        <details><summary className="small">Các lần tiền về gần đây</summary>
          <div className="dt-wrap"><table className="dt cards">
            <thead><tr><th>Ngày</th><th>Nền tảng</th><th>Đơn</th><th className="r">Thực nhận</th><th className="r">Hoa hồng</th><th className="r">Lệch</th></tr></thead>
            <tbody>{hist.map((h) => (
              <tr key={h.id}><td data-label="Ngày">{ddmmyyyy(h.received_on)}</td><td data-label="Nền tảng">{SRC_LABEL[h.source as "agoda"] ?? h.source}</td>
                <td data-label="Đơn">{h.stays_count}</td><td data-label="Thực nhận" className="r num">{vnd(Number(h.amount))}</td>
                <td data-label="Hoa hồng" className="r num">{vnd(Number(h.commission))}</td><td data-label="Lệch" className="r num">{Number(h.diff) ? vnd(Number(h.diff)) : ""}</td></tr>
            ))}</tbody>
          </table></div>
        </details>
      ) : null}
    </section>
  );
}
