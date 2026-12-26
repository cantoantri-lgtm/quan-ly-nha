import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { RelatedPanel } from "../components/RelatedPanel";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { useCanEditBuilding } from "../lib/useCanEdit";
import LeasePanel from "../components/LeasePanel";
import { KIND_LABEL, type Building } from "../lib/labels";
import { naturalCompare, parseMoney, vnd, vndShort } from "../lib/money";
import { Empty, Sheet, TopBar, Combo } from "../components/ui";
import { googleDirections } from "../lib/geo";
import { BuildingSheet, BuildingStatusTag } from "./Buildings";
import FileGallery from "../components/FileGallery";
import RoomTypeCard from "../components/RoomTypeCard";
import { PolicyPanel } from "../components/PolicyView";
import RoomTypesSheet from "../components/RoomTypesSheet";
import { groupColorKey, type RoomType } from "../lib/roomTypes";
import "../rooms.css";
import RoomUtilities from "./RoomUtilities";
import RoomElec from "../components/RoomElec";
import { ddmmyy, ddmmyyyy, leaseLeft, leaseMonths } from "../lib/dates";
import LeaseWizard from "../components/LeaseWizard";
import CheckoutWizard from "../components/CheckoutWizard";
import RoomLease from "../components/RoomLease";

export type RoomStatus = "trong" | "dang_o" | "dang_sua" | "giu_cho";
export type Room = {
  id: string; building_id: string; code: string; floor: number | null; room_type: string | null;
  rent_mode: "thang" | "dem"; list_price: number | null; max_occupants: number | null; status: RoomStatus; note: string | null;
  room_type_id: string | null; furniture?: string | null;
};
const ROOM_STATUS: Record<RoomStatus, string> = { trong: "Trống", dang_o: "Đang cho thuê", dang_sua: "Đang sửa", giu_cho: "Giữ chỗ" };
const MODE: Record<string, string> = { thang: "Theo tháng", dem: "Theo đêm" };
const RENT_MODE: Record<"thang" | "dem", string> = { thang: "Theo tháng (hợp đồng)", dem: "Theo đêm (lưu trú qua ngày, OTA)" };

/** Đoán tầng từ mã phòng: 305 → 3, 1204 → 12, A305 → 3 */
function guessFloor(code: string): number | null {
  const d = code.replace(/\D/g, "");
  if (d.length >= 3) return parseInt(d.slice(0, d.length - 2), 10);
  return null;
}

export default function BuildingDetail() {
  const { id } = useParams();
  const { buildings, isManager, isSupervisor, myBuildingIds, reloadBase, toast } = useSession();
  const building = buildings.find((b) => b.id === id);
  const canManage = isManager || (isSupervisor && !!id && myBuildingIds.includes(id));      // xoá phòng, khách thuê, hợp đồng
  // Sale (phòng Kinh doanh) phụ trách toà: sửa toà, phòng, chính sách, khách thuê, hợp đồng
  const canEdit = useCanEditBuilding(id);
  const [rooms, setRooms] = useState<Room[]>([]);
  const [types, setTypes] = useState<RoomType[]>([]);
  const [typesOpen, setTypesOpen] = useState(false);
  const [polOpen, setPolOpen] = useState(false);
  const [meterOpen, setMeterOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"" | RoomStatus>("");
  const [groupFilter, setGroupFilter] = useState<string>("");   // mã nhóm phòng đang lọc ("" = tất cả)
  const [editing, setEditing] = useState<Partial<Room> | null>(null);
  const [leasing, setLeasing] = useState<{ room: Room; contractId: string | null } | null>(null);
  const [checkingOut, setCheckingOut] = useState<Room | null>(null);
  const [bulk, setBulk] = useState(false);
  const [paste, setPaste] = useState(false);
  const [editBuilding, setEditBuilding] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirmDel, setConfirmDel] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const nav = useNavigate();

  const togglePick = (ids: string[], on?: boolean) => setPicked((prev) => {
    const next = new Set(prev);
    const turnOn = on ?? !ids.every((i) => next.has(i));
    ids.forEach((i) => (turnOn ? next.add(i) : next.delete(i)));
    return next;
  });
  const stopSelecting = () => { setSelecting(false); setPicked(new Set()); setConfirmDel(false); };

  async function deletePicked() {
    setDeleting(true);
    const { data, error } = await supabase.rpc("delete_rooms", { p_ids: [...picked] });
    setDeleting(false);
    if (error) { toast(friendlyError(error)); return; }
    const r = (Array.isArray(data) ? data[0] : data) as { deleted: number; skipped: number };
    toast(`Đã xoá ${r.deleted} phòng.${r.skipped ? ` Giữ lại ${r.skipped} phòng vì đã có hợp đồng hoặc doanh thu.` : ""}`);
    stopSelecting();
    load();
  }

  // Hợp đồng hiệu lực theo phòng: hiện thời gian thuê và hạn hết hợp đồng trên thẻ phòng
  const [leases, setLeases] = useState<Record<string, { start_date: string; end_date: string }>>({});
  const load = useCallback(async () => {
    const [r, t, c] = await Promise.all([
      supabase.from("rooms").select("*").eq("building_id", id!),
      supabase.from("room_types").select("*").eq("building_id", id!).order("sort").order("name"),
      supabase.from("contracts").select("room_id,start_date,end_date").eq("building_id", id!).eq("status", "hieu_luc"),
    ]);
    const lm: Record<string, { start_date: string; end_date: string }> = {};
    ((c.data as { room_id: string; start_date: string; end_date: string | null }[]) ?? [])
      .forEach((x) => { if (x.end_date) lm[x.room_id] = { start_date: x.start_date, end_date: x.end_date }; });
    setLeases(lm);
    setRooms(((r.data as Room[]) ?? []).sort((a, b) => (a.floor ?? 0) - (b.floor ?? 0) || naturalCompare(a.code, b.code)));
    setTypes((t.data as RoomType[]) ?? []);
    setLoading(false);
  }, [id]);
  const roomCounts = useMemo(() => {
    const m: Record<string, number> = {};
    rooms.forEach((r) => { if (r.room_type_id) m[r.room_type_id] = (m[r.room_type_id] ?? 0) + 1; });
    return m;
  }, [rooms]);
  useEffect(() => { load(); }, [load]);
  // Mở thẳng một phòng khi đi từ liên kết (?phong=<id>)
  const [params, setParams] = useSearchParams();
  // Mở từ thẻ Chốt tháng (?ghi-dien=1): mở sẵn phần ghi số điện
  useEffect(() => { if (params.has("ghi-dien")) setMeterOpen(true); }, [params]);
  const openRoom = params.get("phong");
  useEffect(() => {
    if (!openRoom || !rooms.length) return;
    const r = rooms.find((x) => x.id === openRoom);
    if (r) setEditing(r);
    setParams((p) => { p.delete("phong"); return p; }, { replace: true });
  }, [openRoom, rooms, setParams]);

  const stats = useMemo(() => {
    const c = { trong: 0, dang_o: 0, dang_sua: 0, giu_cho: 0 } as Record<RoomStatus, number>;
    let monthTotal = 0, monthCount = 0, nightCount = 0;
    rooms.forEach((r) => {
      c[r.status]++;
      if (r.rent_mode === "thang") { monthCount++; monthTotal += r.list_price ?? 0; } else nightCount++;
    });
    return { c, monthTotal, monthCount, nightCount };
  }, [rooms]);

  const floors = useMemo(() => {
    const shown = rooms.filter((r) => (!filter || r.status === filter) && (!groupFilter || r.room_type_id === groupFilter));
    const m = new Map<string, Room[]>();
    shown.forEach((r) => {
      const k = r.floor == null ? "Khác" : r.floor === 0 ? "Trệt" : `Tầng ${r.floor}`;
      m.set(k, [...(m.get(k) ?? []), r]);
    });
    return [...m.entries()];
  }, [rooms, filter, groupFilter]);
  // Màu nhóm phòng: theo khoá lưu ở loại phòng; loại chưa chọn màu thì không tô
  const colorOf = useMemo(() => {
    const m: Record<string, string | null> = {};
    types.forEach((t) => { m[t.id] = groupColorKey(t); });
    return m;
  }, [types]);

  if (!building) return (<><TopBar title="Toà nhà" back /><main className="main"><Empty title="Không tìm thấy toà này">Có thể bạn chưa được gán vào toà này.</Empty></main></>);

  return (
    <>
      <TopBar title={building.code} back
        action={canEdit ? <button className="tb-action" onClick={() => setEditing({ rent_mode: "thang", status: "trong" })}>+ Phòng</button> : null} />
      <main className="main stack">
        <section className="card building-head">
          <div>
            <h2>{building.name} <BuildingStatusTag b={building} full /></h2>
            {building.status && building.status !== "hoat_dong" ? (
              <p className="small" style={{ margin: "4px 0", color: "var(--muted)" }}>
                {building.status_note ? `${building.status_note}. ` : ""}Phòng trống của toà đang ẩn khỏi danh sách Phòng trống, bản đồ và website.
              </p>
            ) : null}
            <p className="muted small">{KIND_LABEL[building.kind]}{building.address ? ` · ${building.address}` : ""}{building.total_floors ? ` · ${building.total_floors} tầng` : ""}</p>
            {building.lat != null && building.lng != null ? (
              <p className="small" style={{ marginTop: 6 }}>
                <Link to={`/ban-do?toa=${building.id}`}>Xem trên bản đồ</Link>
                {" · "}<a href={googleDirections({ lat: building.lat, lng: building.lng })} target="_blank" rel="noopener">Chỉ đường</a>
              </p>
            ) : isManager ? (
              <p className="small" style={{ marginTop: 6 }}><Link to={`/ban-do?toa=${building.id}`}>Đặt vị trí trên bản đồ</Link></p>
            ) : canEdit ? (
              <p className="small" style={{ marginTop: 6 }}><button type="button" className="btn ghost sm" onClick={() => setEditBuilding(true)}>Nhập vị trí toà</button></p>
            ) : null}
          </div>
          {canEdit ? <button className="btn ghost sm" onClick={() => setEditBuilding(true)}>Sửa toà</button> : null}
        </section>

        <LeasePanel buildingId={building.id} />

        <FileGallery owner={{ kind: "anh_toa", buildingId: building.id }} title="Ảnh toà nhà" pdf={false} cover
          hint={'Ảnh có nhãn "Đại diện" hiện trên bản đồ và website phòng trống.'} canUpload={canEdit} canDelete={canEdit} />

        <section className="room-stats">
          <div className="stat"><b className="num">{rooms.length}</b><span>phòng</span></div>
          <div className="stat st-dang_o"><b className="num">{stats.c.dang_o}</b><span>cho thuê</span></div>
          <div className="stat st-trong"><b className="num">{stats.c.trong}</b><span>trống</span></div>
          <div className="stat st-dang_sua"><b className="num">{stats.c.dang_sua + stats.c.giu_cho}</b><span>đang sửa, giữ</span></div>
        </section>
        {stats.monthCount ? (
          <p className="muted small" style={{ margin: 0 }}>
            {stats.monthCount} phòng thuê tháng, tổng giá niêm yết <b className="num" style={{ color: "var(--ink)" }}>{vnd(stats.monthTotal)}</b>/tháng nếu kín phòng
            {stats.nightCount ? ` · ${stats.nightCount} phòng thuê theo đêm` : ""}.
          </p>
        ) : null}

        <div className="row">
          <button type="button" className={`btn sm${meterOpen ? " secondary" : ""}`} aria-expanded={meterOpen} onClick={() => setMeterOpen(!meterOpen)}>{meterOpen ? "Đóng ghi số điện" : "Ghi số điện phòng"}</button>
          {stats.nightCount ? <Link className="btn sm" to={`/luu-tru/${building.id}`}>Khách lưu trú qua ngày ({stats.nightCount} phòng)</Link> : null}
          <Link className="btn secondary sm" to={`/toa/${building.id}/khach`}>Khách thuê</Link>
          <Link className="btn secondary sm" to={`/toa/${building.id}/khach-o`}>Khách ở & xe</Link>
          <Link className="btn secondary sm" to={`/toa/${building.id}/hop-dong`}>Hợp đồng</Link>
          <Link className="btn secondary sm" to={`/toa/${building.id}/hoa-don`}>Thu tiền phòng</Link>
          <Link className="btn secondary sm" to={`/toa/${building.id}/thu-khac`}>Thu khác</Link>
          <Link className="btn secondary sm" to={`/toa/${building.id}/chi-phi`}>Chi phí toà</Link>
          <Link className="btn secondary sm" to={`/toa/${building.id}/dien-nuoc`}>Điện nước toà</Link>
          <button type="button" className="btn secondary sm" aria-expanded={polOpen} onClick={() => setPolOpen(!polOpen)}>{polOpen ? "Ẩn dịch vụ & chính sách" : "Dịch vụ & chính sách"}</button>
        </div>
        {meterOpen ? (
          <section className="card stack" style={{ padding: 14 }} aria-label="Ghi số điện phòng">
            <h3 style={{ margin: 0 }}>Ghi số điện phòng</h3>
            <RoomUtilities key={`dien-${building.id}`} buildingId={building.id} embedded />
          </section>
        ) : null}
        {polOpen ? (
          <section className="card stack">
            <PolicyPanel buildingId={building.id} canEdit={canEdit} />
          </section>
        ) : null}

        {canEdit ? (
          <div className="row">
            <button className="btn secondary sm" onClick={() => setTypesOpen(true)}>Loại phòng{types.length ? ` (${types.length})` : ""}</button>
            <button className="btn secondary sm" onClick={() => setBulk(true)}>Tạo nhanh nhiều phòng</button>
            <button className="btn secondary sm" onClick={() => setPaste(true)}>Dán danh sách từ Excel</button>
            {canManage && rooms.length && !selecting ? <button className="btn ghost sm" style={{ color: "var(--danger)" }} onClick={() => setSelecting(true)}>Chọn phòng để xoá</button> : null}
          </div>
        ) : null}

        {rooms.length ? (
          <div className="chips" role="group" aria-label="Lọc phòng">
            {([["", "Tất cả", rooms.length], ["trong", "Trống", stats.c.trong], ["dang_o", "Đang cho thuê", stats.c.dang_o], ["dang_sua", "Đang sửa", stats.c.dang_sua], ["giu_cho", "Giữ chỗ", stats.c.giu_cho]] as ["" | RoomStatus, string, number][])
              .map(([k, l, n]) => <button key={k} className="chip" aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}<span className="n">{n}</span></button>)}
          </div>
        ) : null}

        {loading ? <div className="loading">Đang tải…</div> : rooms.length === 0 ? (
          <Empty title="Toà này chưa có phòng">{canEdit ? "Bấm \"Tạo nhanh nhiều phòng\" để tạo cả toà trong một lần, hoặc \"+ Phòng\" để thêm từng phòng." : "Sale phụ trách toà, Giám sát hoặc Quản lý sẽ thêm phòng cho toà."}</Empty>
        ) : floors.map(([label, list]) => (
          <section key={label} className="floor">
            <div className="floor-label"><span>{label}</span>
              {selecting ? (
                <button className="btn ghost sm" onClick={() => togglePick(list.map((r) => r.id))}>
                  {list.every((r) => picked.has(r.id)) ? "Bỏ chọn tầng" : "Chọn cả tầng"}
                </button>
              ) : <span className="muted small num">{list.length} phòng</span>}
            </div>
            <div className="room-grid">
              {list.map((r) => { const ls = r.status === "dang_o" ? leases[r.id] : undefined; const left = ls ? leaseLeft(ls.end_date) : null; return (
                <button key={r.id} title={ls ? `Hợp đồng ${ddmmyyyy(ls.start_date)} – ${ddmmyyyy(ls.end_date)} (${leaseMonths(ls.start_date, ls.end_date)} tháng)` : undefined} className={`room st-${r.status}${r.room_type_id && colorOf[r.room_type_id] ? ` gc-${colorOf[r.room_type_id]}` : ""}${picked.has(r.id) ? " picked" : ""}`} aria-pressed={selecting ? picked.has(r.id) : undefined}
                  onClick={() => (selecting ? togglePick([r.id]) : setEditing(r))} aria-label={`Phòng ${r.code}, ${ROOM_STATUS[r.status]}${ls && left ? `, hợp đồng ${ddmmyyyy(ls.start_date)} đến ${ddmmyyyy(ls.end_date)}, ${left.text.toLowerCase()}` : ""}`}>
                  <span className="rc">{r.code}</span>
                  <span className="rp num">{vndShort(r.list_price)}{r.rent_mode === "dem" ? "/đêm" : ""}</span>
                  <span className="rs">{r.room_type || "Chưa phân loại"}</span>
                  {ls ? <span className="rd num"><span>{ddmmyy(ls.start_date)} –</span> <span>{ddmmyy(ls.end_date)}</span></span> : null}
                  <span className={`rst${left?.tone ? ` ${left.tone}` : ""}`}>{left ? left.text : r.status === "dang_o" ? "Đang thuê" : r.status === "trong" && canEdit && !selecting && !/^home\b/i.test(r.note ?? "") ? `Trống · ${r.rent_mode === "dem" ? "nhận khách" : "cho thuê"} ›` : ROOM_STATUS[r.status]}</span>
                </button>
              ); })}
            </div>
          </section>
        ))}
        {types.length ? (
          <div className="group-legend" role="group" aria-label="Lọc theo nhóm phòng">
            <span className="small muted">Nhóm phòng (màu nền)</span>
            {types.map((t) => (
              <button key={t.id} type="button" className={`chip gl${colorOf[t.id] ? ` gc-${colorOf[t.id]}` : ""}`} aria-pressed={groupFilter === t.id}
                onClick={() => setGroupFilter(groupFilter === t.id ? "" : t.id)}>
                <i className="gsw" />{t.name}<span className="n">{roomCounts[t.id] ?? 0}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="legend small">
          <span className="muted">Tình trạng (viền trái):</span>
          {(Object.keys(ROOM_STATUS) as RoomStatus[]).map((s) => <span key={s}><i className={`dot st-${s}`} />{ROOM_STATUS[s]}</span>)}
        </div>
        {selecting ? <div style={{ height: 76 }} aria-hidden="true" /> : null}
      </main>

      {selecting ? (
        <div className="savebar">
          <div className="in">
            {confirmDel ? (
              <>
                <span className="small"><b>Xoá hẳn {picked.size} phòng?</b> Không khôi phục được.</span>
                <div className="row" style={{ flexWrap: "nowrap" }}>
                  <button className="btn secondary sm" onClick={() => setConfirmDel(false)}>Giữ lại</button>
                  <button className="btn danger sm" disabled={deleting} onClick={deletePicked}>{deleting ? "Đang xoá…" : "Xoá"}</button>
                </div>
              </>
            ) : (
              <>
                <span className="small">{picked.size ? `Đã chọn ${picked.size} phòng` : "Bấm vào phòng để chọn"}</span>
                <div className="row" style={{ flexWrap: "nowrap" }}>
                  <button className="btn ghost sm" onClick={stopSelecting}>Huỷ</button>
                  <button className="btn danger sm" disabled={!picked.size} onClick={() => setConfirmDel(true)}>Xoá {picked.size || ""} phòng</button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}

      {editing ? (
        <RoomSheet room={editing} building={building} canManage={canManage} canEdit={canEdit} types={types}
          onClose={() => setEditing(null)} onSaved={(msg) => { setEditing(null); load(); toast(msg); }}
          onLease={(cid) => { const r = editing; setEditing(null); if (r.id) setLeasing({ room: r as Room, contractId: cid }); }}
          onCheckout={() => { const r = editing; setEditing(null); if (r.id) setCheckingOut(r as Room); }} />
      ) : null}
      {leasing ? (
        <LeaseWizard building={building} room={{ id: leasing.room.id, code: leasing.room.code, list_price: leasing.room.list_price, max_occupants: leasing.room.max_occupants, rent_mode: leasing.room.rent_mode ?? "thang" }}
          contractId={leasing.contractId} onClose={() => { setLeasing(null); load(); }} onDone={(msg) => { setLeasing(null); load(); toast(msg); }} />
      ) : null}
      {checkingOut ? (
        <CheckoutWizard buildingId={building.id} roomId={checkingOut.id} roomCode={checkingOut.code}
          onClose={() => { setCheckingOut(null); load(); }} onDone={(msg) => { setCheckingOut(null); load(); toast(msg); }} />
      ) : null}
      <RoomTypesSheet open={typesOpen} building={building} types={types} roomCounts={roomCounts} canDelete={canManage}
        onClose={() => setTypesOpen(false)} onChanged={(msg) => { load(); if (msg) toast(msg); }} />
      <BulkSheet open={bulk} building={building} existing={rooms} types={types} onClose={() => setBulk(false)}
        onSaved={(msg) => { setBulk(false); load(); toast(msg); }} />
      <PasteSheet open={paste} building={building} types={types} onClose={() => setPaste(false)}
        onSaved={(msg) => { setPaste(false); load(); toast(msg); }} />
      {editBuilding ? (
        <BuildingSheet value={building} roomCount={rooms.length} onClose={() => setEditBuilding(false)} limited={!isManager}
          onSaved={async (msg) => { setEditBuilding(false); await reloadBase(); toast(msg); }}
          onDeleted={!isManager ? undefined : async (msg) => { setEditBuilding(false); await reloadBase(); toast(msg); nav("/toa-nha", { replace: true }); }} />
      ) : null}
    </>
  );
}

function MoneyInput({ id, value, onChange, placeholder }: { id: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const n = parseMoney(value);
  return (
    <>
      <input id={id} className="input num" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder ?? "VD: 4.500.000 hoặc 4,5tr"} />
      {value && n != null ? <small className="muted">{vnd(n)}</small> : value ? <small style={{ color: "var(--danger)" }}>Chưa đọc được số tiền</small> : null}
    </>
  );
}


function RoomSheet({ room, building, canManage, canEdit, types, onClose, onSaved, onLease, onCheckout }: {
  room: Partial<Room>; building: Building; canManage: boolean; canEdit: boolean; types: RoomType[]; onClose: () => void; onSaved: (msg: string) => void;
  onLease: (contractId: string | null) => void; onCheckout: () => void;
}) {
  const isNew = !room.id;
  const [code, setCode] = useState(room.code ?? "");
  const [floor, setFloor] = useState(room.floor?.toString() ?? "");
  const [typeId, setTypeId] = useState(room.room_type_id ?? "");
  const curType = types.find((t) => t.id === typeId) ?? null;
  const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(n);
  // Chọn loại → lấy giá, hình thức thuê, số người từ loại (phòng nào khác thì sửa riêng ngay bên dưới)
  function pickType(id: string) {
    setTypeId(id);
    const t = types.find((x) => x.id === id);
    if (!t) return;
    if (isNew) setMode(t.rent_mode);   // phòng đã có: đổi loại không đổi hình thức cho thuê
    if (t.list_price != null) setPrice(fmt(t.list_price));
    if (t.max_occupants != null) setMaxOcc(String(t.max_occupants));
  }
  const [mode, setMode] = useState(room.rent_mode ?? "thang");
  const [price, setPrice] = useState(room.list_price != null ? new Intl.NumberFormat("vi-VN").format(room.list_price) : "");
  const [maxOcc, setMaxOcc] = useState(room.max_occupants?.toString() ?? "");
  const [status, setStatus] = useState<RoomStatus>(room.status ?? "trong");
  const [note, setNote] = useState(room.note ?? "");
  const [furn, setFurn] = useState(room.furniture ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);

  // Phòng đã có hợp đồng hiệu lực chưa? (null = đang kiểm tra)
  const [hasContract, setHasContract] = useState<boolean | null>(isNew ? false : null);
  const [term, setTerm] = useState<{ start_date: string; end_date: string | null } | null>(null);
  useEffect(() => {
    if (isNew) return;
    supabase.from("contracts").select("id,start_date,end_date").eq("room_id", room.id!).eq("status", "hieu_luc").limit(1)
      .then(({ data }) => { setHasContract(!!data?.length); setTerm((data?.[0] as { start_date: string; end_date: string | null }) ?? null); });
  }, [isNew, room.id]);

  // Phòng thuê tháng chưa có hợp đồng mà chọn "Đang cho thuê" → mở bảng "Cho thuê phòng" (phòng chuyển khi đã thu đủ tiền)
  // Phòng công ty cho nhân viên ở: ghi chú bắt đầu bằng HOME thì không cần khách và hợp đồng
  const isHome = /^home\b/i.test(note.trim());
  const leaseNeeded = (s: RoomStatus) => s === "dang_o" && mode === "thang" && hasContract === false && canEdit && !isNew && !isHome && room.status !== "dang_o";
  // Hồ sơ cho thuê đang chờ khách trả tiền
  const [pending, setPending] = useState<{ id: string; start_date: string; rent_amount: number; tenants: { full_name: string } | null; profiles: { full_name: string } | null }[]>([]);
  useEffect(() => {
    if (isNew || !room.id) return;
    supabase.from("contracts").select("id,start_date,rent_amount,tenants(full_name),profiles:created_by(full_name)").eq("room_id", room.id).eq("status", "cho_thanh_toan").order("created_at", { ascending: false })
      .then(({ data }) => setPending((data ?? []) as unknown as typeof pending));
  }, [isNew, room.id]);
  // Phòng đang cho thuê có hợp đồng hiệu lực mà đổi sang trạng thái khác → mở bảng "Trả phòng" (SQL 135)
  const checkoutNeeded = (s: RoomStatus) => !isNew && room.status === "dang_o" && s !== "dang_o" && hasContract === true;
  function pickStatus(s: RoomStatus) {
    if (leaseNeeded(s)) { onLease(null); return; }
    if (checkoutNeeded(s) && canEdit) { onCheckout(); return; }
    setStatus(s);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    const p = price.trim() ? parseMoney(price) : null;
    if (price.trim() && p == null) { setErr("Giá chưa đúng. Nhập dạng 4500000, 4.500.000 hoặc 4,5tr."); return; }
    if (canEdit && mode === "dem" && room.rent_mode !== "dem" && hasContract) { setErr("Phòng đang có hợp đồng tháng: làm thủ tục trả phòng trước khi chuyển sang Theo đêm."); return; }
    if (leaseNeeded(status)) { onLease(null); return; }
    if (checkoutNeeded(status)) { if (canEdit) onCheckout(); else setErr("Phòng đang có hợp đồng: sale phụ trách toà, Giám sát hoặc Quản lý làm thủ tục trả phòng."); return; }
    setBusy(true);
    const row0 = canEdit
      ? { building_id: building.id, code: code.trim().toUpperCase(), floor: floor ? Number(floor) : guessFloor(code),
          room_type_id: typeId || null, room_type: curType?.name ?? (room.room_type_id ? null : room.room_type ?? null),
          rent_mode: mode, list_price: p, max_occupants: maxOcc ? Number(maxOcc) : null, status, note: note.trim() || null,
          furniture: furn.trim() || null }
      : { status, note: note.trim() || null };
    // Kiểu dữ liệu là hợp của 2 dạng (sửa đủ hoặc chỉ trạng thái); thư viện Supabase mới cần một kiểu bản ghi chung
    const row: Record<string, unknown> = row0;
    const { error } = isNew ? await supabase.from("rooms").insert(row) : await supabase.from("rooms").update(row).eq("id", room.id!);
    setBusy(false);
    if (error) { setErr(/duplicate/i.test(error.message) ? `Phòng ${code} đã có trong toà này.` : friendlyError(error)); return; }
    onSaved(isNew ? `Đã thêm phòng ${code.trim().toUpperCase()}.` : `Đã lưu phòng ${room.code}.`);
  }

  // Bỏ đánh dấu HOME và lưu ngay, để chọn "Đang cho thuê" mở bước cho thuê (check in)
  async function dropHome(): Promise<boolean> {
    const next = note.trim().replace(/^home\b\s*[·:\-–]?\s*/i, "");
    setBusy(true);
    const { error } = await supabase.from("rooms").update({ note: next || null }).eq("id", room.id!);
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return false; }
    setNote(next);
    setStatus((room.status ?? "trong") as RoomStatus);
    return true;
  }

  // Nút "Cho thuê": mở quy trình cho thuê (check in). Phòng HOME thì hỏi bỏ HOME trước.
  async function startLease() {
    if (isHome) {
      if (!window.confirm(`Phòng ${room.code} đang đánh dấu HOME (nhân viên công ty ở). Bỏ HOME để cho khách thuê?`)) return;
      if (!(await dropHome())) return;
    }
    onLease(null);
  }

  async function remove() {
    setBusy(true);
    const { error } = await supabase.from("rooms").delete().eq("id", room.id!);
    setBusy(false);
    if (error) { setErr(/foreign key|violates/i.test(error.message) ? "Phòng đã có hợp đồng hoặc doanh thu nên không xoá được. Đổi trạng thái thay vì xoá." : friendlyError(error)); setConfirmDel(false); return; }
    onSaved(`Đã xoá phòng ${room.code}.`);
  }

  return (
    <Sheet open onClose={onClose} title={isNew ? `Thêm phòng · ${building.code}` : `Phòng ${room.code}`}>
      <form className="stack" onSubmit={submit}>
        {/* Nút việc chính của phòng: Cho thuê (check in) / Trả phòng / Nhận khách lưu trú */}
        {canEdit && !isNew && mode === "thang" && room.status !== "dang_o" && hasContract === false && !pending.length ? (
          <button type="button" className="btn block" disabled={busy} onClick={() => void startLease()}>Cho thuê phòng {room.code} (check in)</button>
        ) : null}
        {canEdit && !isNew && room.status === "dang_o" && hasContract ? (
          <button type="button" className="btn secondary block" disabled={busy} onClick={() => onCheckout()}>Trả phòng {room.code} (check out)</button>
        ) : null}
        {!isNew && mode === "dem" && room.rent_mode === "dem" ? (
          <Link className="btn block" to={`/luu-tru/${building.id}`}>Nhận khách lưu trú qua ngày</Link>
        ) : null}
        {/* Trạng thái đặt đầu bảng để thấy ngay, không bị ảnh phòng đẩy xuống */}
        <label className="field"><span>Trạng thái</span>
          <Combo id="r-status" value={status} options={ROOM_STATUS as Record<RoomStatus, string>} onChange={pickStatus} />
          {isNew && status === "dang_o" ? <small className="muted">Lưu phòng trước, rồi mở lại phòng để nhập khách đang ở, CCCD / hộ chiếu và hợp đồng.</small> : null}
          {canEdit && !isNew && mode === "thang" && hasContract === false && !isHome && room.status !== "dang_o"
            ? <small className="muted">Chọn "Đang cho thuê" để mở bảng Cho thuê phòng. Phòng chuyển khi khách trả đủ tiền cọc và tiền phòng.</small> : null}
          {!isNew && term?.end_date ? (() => { const lf = leaseLeft(term.end_date); return (
            <small className={`lease-term${lf.tone ? ` ${lf.tone}` : ""}`}>Hợp đồng {ddmmyyyy(term.start_date)} – {ddmmyyyy(term.end_date)} ({leaseMonths(term.start_date, term.end_date)} tháng) · {lf.text.toLowerCase()}</small>
          ); })() : null}
          {!isNew && room.status === "dang_o" && hasContract
            ? <small className="muted">{canEdit ? 'Khách trả phòng: chọn "Trống" để mở bảng Trả phòng (chụp hiện trạng, số điện, biên bản, quyết toán cọc).' : "Khách trả phòng: báo sale phụ trách toà, Giám sát hoặc Quản lý làm thủ tục trả phòng."}</small> : null}
          {canEdit && !isNew && isHome && mode === "thang" && room.status !== "dang_o" && hasContract === false ? (
            <div className="row" style={{ gap: 8, alignItems: "flex-start", flexWrap: "nowrap" }}>
              <small style={{ color: "var(--late)", flex: 1 }}>Phòng đang đánh dấu HOME (nhân viên công ty ở) nên chọn "Đang cho thuê" không mở bước cho thuê, không lập hợp đồng. Cho khách thuê thì bỏ đánh dấu HOME.</small>
              <button type="button" className="btn secondary sm" onClick={() => void dropHome()}>Bỏ HOME</button>
            </div>
          ) : null}
          {!canEdit && status === "dang_o" && room.status !== "dang_o" ? <small style={{ color: "var(--danger)" }}>Chỉ sale phụ trách toà, Giám sát hoặc Quản lý lập hợp đồng để chuyển phòng sang "Đang cho thuê".</small> : null}
        </label>
        {canEdit ? (
          <label className="field"><span>Hình thức cho thuê</span>
            <Combo id="r-mode" value={mode} options={RENT_MODE} label="Hình thức cho thuê" onChange={(v) => setMode(v)} />
            <small className="muted">{mode === "dem"
              ? "Theo đêm: phòng hiện trong Khách lưu trú và danh sách xếp phòng khách OTA (Booking.com, Trip.com…)."
              : "Theo tháng: cho thuê bằng hợp đồng tháng. Muốn nhận khách OTA thì chọn Theo đêm."}</small>
            {mode === "dem" && room.rent_mode !== "dem" && hasContract ? <small style={{ color: "var(--danger)" }}>Phòng đang có hợp đồng tháng: trả phòng xong mới chuyển sang Theo đêm.</small> : null}</label>
        ) : null}
        {pending.length ? (
          <section className="lease-pending" aria-label="Hồ sơ chờ thanh toán">
            <b className="small">Hồ sơ cho thuê chờ khách trả tiền</b>
            {pending.map((c) => (
              <div key={c.id} className="row">
                <span className="small">{c.tenants?.full_name ?? "Khách"} · từ {c.start_date.split("-").reverse().join("/")} · {vnd(c.rent_amount)}{c.profiles?.full_name ? ` · ${c.profiles.full_name}` : ""}</span>
                {canEdit ? <button type="button" className="btn secondary sm" onClick={() => onLease(c.id)}>Mở tiếp</button> : null}
              </div>
            ))}
          </section>
        ) : null}
        <h3 className="room-h">Thông tin phòng</h3>
        {canEdit ? (
          <>
            <div className="row" style={{ alignItems: "flex-start" }}>
              <label className="field" style={{ flex: "1 1 110px" }}><span>Số phòng *</span>
                <input id="r-code" className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="301" required /></label>
              <label className="field" style={{ flex: "1 1 80px" }}><span>Tầng</span>
                <input id="r-floor" className="input" inputMode="numeric" value={floor} onChange={(e) => setFloor(e.target.value.replace(/\D/g, ""))} placeholder={guessFloor(code)?.toString() ?? ""} /></label>
            </div>
            <label className="field"><span>Loại phòng</span>
              <select id="r-type" className="input" value={typeId} onChange={(e) => pickType(e.target.value)}>
                <option value="">{types.length ? "Chưa phân loại" : "Toà chưa có loại — tạo ở nút Loại phòng"}</option>
                {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              {curType ? <small className="muted">Giá, số người lấy theo loại. Phòng này khác thì sửa riêng ở dưới.</small> : null}</label>
            {curType ? <RoomTypeCard type={curType} furniture={furn} /> : null}
            <div className="field room-furn">
              <span>Nội thất của phòng này</span>
              {furn.trim() ? (
                <>
                  <textarea id="r-furn" className="input" style={{ minHeight: 110 }} value={furn} onChange={(e) => setFurn(e.target.value)} aria-label="Nội thất riêng của phòng, mỗi dòng một món" />
                  <small className="muted">Mỗi dòng một món. Chỉ phòng này có danh sách riêng, các phòng khác vẫn theo nhóm.</small>
                  <button type="button" className="btn ghost sm" onClick={() => setFurn("")}>Dùng lại nội thất của nhóm</button>
                </>
              ) : (
                <>
                  <small className="muted">{curType?.furniture ? "Đang dùng nội thất của nhóm phòng (hiện ở trên)." : "Chưa có nội thất. Nhóm phòng cũng chưa ghi nội thất."}</small>
                  <button type="button" className="btn secondary sm" onClick={() => setFurn(curType?.furniture?.trim() || "Giường & nệm\nTủ quần áo")}>Nhập nội thất riêng cho phòng này</button>
                </>
              )}
            </div>
            <label className="field"><span>Giá {mode === "dem" ? "1 đêm" : "1 tháng"}</span>
              <MoneyInput id="r-price" value={price} onChange={setPrice} /></label>
            <label className="field"><span>Số người ở tối đa</span>
              <input id="r-max" className="input" inputMode="numeric" value={maxOcc} onChange={(e) => setMaxOcc(e.target.value.replace(/\D/g, ""))} /></label>
          </>
        ) : (
          <>
            {curType ? <RoomTypeCard type={curType} furniture={room.furniture} /> : null}
            <p className="muted small" style={{ margin: 0 }}>{room.room_type ? `${room.room_type} · ` : ""}{MODE[room.rent_mode ?? "thang"]} · {vnd(room.list_price)}</p>
            {room.rent_mode === "dem" ? <Link className="btn secondary sm" to={`/luu-tru/${building.id}`}>Mở lịch phòng lưu trú qua ngày</Link> : null}
          </>
        )}
        {!isNew ? (
          <FileGallery owner={{ kind: "anh_phong", buildingId: building.id, roomId: room.id! }} title="Ảnh phòng" pdf={false} cover
            hint={'Ảnh có nhãn "Đại diện" dùng làm ảnh chính của phòng.'} canUpload={canEdit} canDelete={canEdit} />
        ) : null}
        <label className="field"><span>Ghi chú</span>
          <textarea id="r-note" className="input" style={{ minHeight: 60 }} value={note} onChange={(e) => setNote(e.target.value)} />
          {canEdit ? <small className="muted">Phòng công ty cho nhân viên ở: ghi HOME ở đầu ghi chú để không phải nhập khách và hợp đồng.</small> : null}</label>
        {err ? <div className="error-box" role="alert">{err}</div> : null}
        {canEdit ? <button className="btn block" disabled={busy}>{busy ? "Đang lưu…" : isNew ? "Thêm phòng" : "Lưu"}</button>
          : <p className="muted small" style={{ margin: 0 }}>Bạn chỉ xem. Sale phòng Kinh doanh phụ trách toà, Giám sát hoặc Quản lý mới cập nhật phòng.</p>}
        {!isNew && canManage ? (
          confirmDel ? (
            <div className="row">
              <span className="small" style={{ flex: 1 }}>Xoá hẳn phòng {room.code}?</span>
              <button type="button" className="btn secondary sm" onClick={() => setConfirmDel(false)}>Giữ lại</button>
              <button type="button" className="btn danger sm" onClick={remove} disabled={busy}>Xoá</button>
            </div>
          ) : <button type="button" className="btn ghost" style={{ color: "var(--danger)" }} onClick={() => setConfirmDel(true)}>Xoá phòng</button>
        ) : null}
      </form>
      {/* Thứ tự: trạng thái → thông tin phòng → hợp đồng → khách thuê → đồng hồ điện → liên kết */}
      {!isNew && room.id && hasContract ? <RoomLease buildingId={building.id} roomId={room.id} maxPeople={room.max_occupants ?? null} canEdit={canEdit} /> : null}
      {!isNew && room.id && (room.rent_mode ?? "thang") === "thang" ? <RoomElec buildingId={building.id} roomId={room.id} roomCode={room.code ?? ""} /> : null}
      {!isNew && room.id ? <RelatedPanel type="room" id={room.id} title={`Liên kết của phòng ${room.code}`} bare /> : null}
    </Sheet>
  );
}

function BulkSheet({ open, building, existing, types, onClose, onSaved }: {
  open: boolean; building: Building; existing: Room[]; types: RoomType[]; onClose: () => void; onSaved: (msg: string) => void;
}) {
  const [from, setFrom] = useState("1");
  const [to, setTo] = useState(building.total_floors?.toString() ?? "5");
  const [per, setPer] = useState("6");
  const [start, setStart] = useState("1");
  const [prefix, setPrefix] = useState("");
  const [typeId, setTypeId] = useState("");
  const [mode, setMode] = useState<"thang" | "dem">(building.kind === "khach_san" ? "dem" : "thang");
  const [price, setPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const codes = useMemo(() => {
    const a = parseInt(from, 10), b = parseInt(to, 10), n = parseInt(per, 10), s = parseInt(start, 10);
    if (![a, b, n, s].every(Number.isFinite) || a > b || n < 1 || n > 60 || b - a > 80) return [];
    const out: { code: string; floor: number }[] = [];
    for (let f = a; f <= b; f++) for (let i = 0; i < n; i++) out.push({ code: `${prefix.trim().toUpperCase()}${f}${String(s + i).padStart(2, "0")}`, floor: f });
    return out;
  }, [from, to, per, start, prefix]);
  const have = new Set(existing.map((r) => r.code));
  const fresh = codes.filter((c) => !have.has(c.code));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    const p = price.trim() ? parseMoney(price) : null;
    if (price.trim() && p == null) { setErr("Giá chưa đúng. Nhập dạng 4500000, 4.500.000 hoặc 4,5tr."); return; }
    if (!fresh.length) { setErr("Không có phòng mới nào để tạo."); return; }
    setBusy(true);
    const { error } = await supabase.from("rooms").insert(fresh.map((c) => ({
      building_id: building.id, code: c.code, floor: c.floor, room_type_id: typeId || null, rent_mode: mode, list_price: p,
      max_occupants: types.find((t) => t.id === typeId)?.max_occupants ?? null, status: "trong",
    })));
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return; }
    onSaved(`Đã tạo ${fresh.length} phòng.`);
  }

  return (
    <Sheet open={open} onClose={onClose} title={`Tạo nhanh phòng · ${building.code}`}>
      <form className="stack" onSubmit={submit}>
        <div className="bulk-grid">
          <label className="field"><span>Từ tầng</span><input id="bk-from" className="input" inputMode="numeric" value={from} onChange={(e) => setFrom(e.target.value.replace(/\D/g, ""))} /></label>
          <label className="field"><span>Đến tầng</span><input id="bk-to" className="input" inputMode="numeric" value={to} onChange={(e) => setTo(e.target.value.replace(/\D/g, ""))} /></label>
          <label className="field"><span>Số phòng mỗi tầng</span><input id="bk-per" className="input" inputMode="numeric" value={per} onChange={(e) => setPer(e.target.value.replace(/\D/g, ""))} /></label>
          <label className="field"><span>Số đầu tiên</span><input id="bk-start" className="input" inputMode="numeric" value={start} onChange={(e) => setStart(e.target.value.replace(/\D/g, ""))} /></label>
        </div>
        <label className="field"><span>Chữ đứng trước số phòng (nếu có)</span>
          <input id="bk-prefix" className="input" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="VD: A → A101, A102…" /></label>
        <div className="preview small">
          {codes.length ? (
            <>Sẽ tạo <b>{fresh.length}</b> phòng: <span className="mono">{codes.slice(0, 4).map((c) => c.code).join(", ")}{codes.length > 5 ? " … " : codes.length === 5 ? ", " : ""}{codes.length > 4 ? codes[codes.length - 1].code : ""}</span>
              {codes.length - fresh.length ? <span className="muted"> · bỏ qua {codes.length - fresh.length} phòng đã có</span> : null}</>
          ) : <span style={{ color: "var(--danger)" }}>Kiểm tra lại số tầng và số phòng.</span>}
        </div>
        <label className="field"><span>Loại phòng (áp cho tất cả, sửa riêng sau)</span>
          <select id="bk-type" className="input" value={typeId} onChange={(e) => {
            setTypeId(e.target.value);
            const t = types.find((x) => x.id === e.target.value);
            if (t) { setMode(t.rent_mode); if (t.list_price != null) setPrice(new Intl.NumberFormat("vi-VN").format(t.list_price)); }
          }}>
            <option value="">{types.length ? "Chưa phân loại" : "Toà chưa có loại — tạo ở nút Loại phòng"}</option>
            {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select></label>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <label className="field" style={{ flex: "1 1 140px" }}><span>Cho thuê</span>
            <select id="bk-mode" className="input" value={mode} onChange={(e) => setMode(e.target.value as "thang" | "dem")}>
              <option value="thang">Theo tháng</option><option value="dem">Theo đêm</option>
            </select></label>
          <label className="field" style={{ flex: "1 1 160px" }}><span>Giá chung</span><MoneyInput id="bk-price" value={price} onChange={setPrice} /></label>
        </div>
        {err ? <div className="error-box" role="alert">{err}</div> : null}
        <button className="btn block" disabled={busy || !fresh.length}>{busy ? "Đang tạo…" : `Tạo ${fresh.length} phòng`}</button>
      </form>
    </Sheet>
  );
}

type Parsed = { code: string; floor: number | null; room_type: string | null; list_price: number | null; rent_mode: "thang" | "dem"; bad?: string };

function parseRows(text: string): Parsed[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
    const cols = line.includes("\t") ? line.split("\t") : line.split(/\s*[;|]\s*|\s{2,}/);
    const [c0, ...rest] = cols.map((c) => c.trim());
    const code = (c0 ?? "").toUpperCase();
    let floor: number | null = null, price: number | null = null, type: string | null = null, mode: "thang" | "dem" = "thang";
    for (const c of rest) {
      if (!c) continue;
      if (/đêm|dem|night/i.test(c) && c.length < 12) { mode = "dem"; continue; }
      if (/tháng|thang|month/i.test(c) && c.length < 12) { mode = "thang"; continue; }
      const m = parseMoney(c);
      if (m != null && m >= 10000) { price = m; continue; }
      if (/^\d{1,2}$/.test(c) && floor == null) { floor = parseInt(c, 10); continue; }
      if (!type) type = c;
    }
    if (floor == null) floor = guessFloor(code);
    return { code, floor, room_type: type, list_price: price, rent_mode: mode, bad: !code || /^(phòng|phong|room|số)/i.test(code) ? "skip" : undefined };
  }).filter((r) => !r.bad);
}

function PasteSheet({ open, building, types, onClose, onSaved }: { open: boolean; building: Building; types: RoomType[]; onClose: () => void; onSaved: (msg: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const rows = useMemo(() => parseRows(text), [text]);
  const typeOf = (name: string | null) => (name ? types.find((t) => t.name.trim().toLowerCase() === name.trim().toLowerCase()) ?? null : null);

  async function submit() {
    setErr(null);
    if (!rows.length) return;
    setBusy(true);
    const { error } = await supabase.from("rooms").upsert(
      rows.map((r) => {
        const t = typeOf(r.room_type);
        return { building_id: building.id, code: r.code, floor: r.floor, room_type_id: t?.id ?? null, room_type: t?.name ?? r.room_type,
          list_price: r.list_price ?? t?.list_price ?? null, rent_mode: t && r.list_price == null ? t.rent_mode : r.rent_mode };
      }),
      { onConflict: "building_id,code" });
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return; }
    onSaved(`Đã cập nhật ${rows.length} phòng.`);
  }

  return (
    <Sheet open={open} onClose={onClose} title={`Dán danh sách phòng · ${building.code}`}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          Trong Excel, chọn các cột <b>Số phòng · Tầng · Loại · Giá · Thuê theo (tháng/đêm)</b>, copy rồi dán vào đây. Chỉ cột số phòng là bắt buộc.
          Phòng đã có sẽ được cập nhật giá và loại. Tên loại trùng với loại đã tạo (có dấu ✓) sẽ lấy giá và thông tin của loại đó.
        </p>
        <textarea id="paste-rooms" className="input mono" style={{ minHeight: 160 }} value={text} onChange={(e) => setText(e.target.value)}
          placeholder={"101\t1\tStudio\t4.500.000\ttháng\n102\t1\t1PN\t5.200.000\ttháng\n201\t2\tDeluxe\t650.000\tđêm"} />
        {rows.length ? (
          <div className="paste-preview">
            <table>
              <thead><tr><th>Phòng</th><th>Tầng</th><th>Loại</th><th>Giá</th><th>Thuê</th></tr></thead>
              <tbody>
                {rows.slice(0, 50).map((r, i) => (
                  <tr key={i}><td>{r.code}</td><td className="num">{r.floor ?? ""}</td><td>{r.room_type ?? ""}{typeOf(r.room_type) ? " ✓" : ""}</td>
                    <td className="num">{r.list_price != null ? vnd(r.list_price) : <span className="muted">—</span>}</td><td>{r.rent_mode === "dem" ? "Đêm" : "Tháng"}</td></tr>
                ))}
              </tbody>
            </table>
            {rows.length > 50 ? <p className="muted small">… và {rows.length - 50} phòng nữa</p> : null}
          </div>
        ) : null}
        {err ? <div className="error-box" role="alert">{err}</div> : null}
        <button className="btn block" disabled={busy || !rows.length} onClick={submit}>{busy ? "Đang lưu…" : `Lưu ${rows.length} phòng`}</button>
      </div>
    </Sheet>
  );
}
