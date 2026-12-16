import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { vnd } from "../lib/money";
import { daysBetween, ddmmyyyy, todayVN } from "../lib/dates";
import { ID_NAME, type IdType } from "../lib/idDoc";
import FileGallery from "./FileGallery";
import { pricesSummary } from "./UnitPrices";
import VehiclesPanel from "./VehiclesPanel";
import { CONTRACT_SELECT, EditContract, OccupantsPanel, type Contract as FullContract } from "../pages/Contracts";

/* Trong bảng phòng: hợp đồng đang hiệu lực (thời hạn, tiền, file đính kèm) và khách thuê (số người, CCCD, xe).
   Quyền xem theo RLS của hợp đồng, khách thuê, file. Số giấy tờ che giữa, xem đủ ở trang khách thuê. */
type Contract = {
  id: string; code: string | null; tenant_id: string; start_date: string; end_date: string | null; rent_amount: number;
  deposit_amount: number | null; deposit_status: string | null; sign_method: string | null; prepaid_to: string | null;
  handover_note: string | null;
  elec_price: number | null; water_price: number | null; vehicle_fee: number | null; service_fee: number | null;
};
type Occ = { tenant_id: string; move_in: string | null; tenants: { id: string; full_name: string; phone: string | null; id_type: IdType | null; nationality: string | null } | null };
type Tail = { id: string; id_tail: string | null; has_doc: boolean };

const DEP: Record<string, string> = { chua_thu: "chưa thu", da_thu: "đã thu", da_hoan: "đã hoàn" };
const SIGN: Record<string, string> = { giay: "Ký giấy", dien_tu: "Ký điện tử" };

export default function RoomLease({ buildingId, roomId, maxPeople, canEdit }: { buildingId: string; roomId: string; maxPeople: number | null; canEdit: boolean }) {
  const [c, setC] = useState<Contract | null | undefined>(undefined);
  const [occ, setOcc] = useState<Occ[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [tails, setTails] = useState<Record<string, Tail>>({});
  const [err, setErr] = useState<string | null>(null);
  // Điều chỉnh hợp đồng ngay trong bảng phòng: sửa điều khoản, đổi người ở / người đứng tên
  const [full, setFull] = useState<FullContract | null>(null);
  const [editing, setEditing] = useState(false);
  const [adjusting, setAdjusting] = useState(false);

  const load = useCallback(async () => {
    const { data } = await supabase.from("contracts")
      .select("id,code,tenant_id,start_date,end_date,rent_amount,deposit_amount,deposit_status,sign_method,prepaid_to,handover_note,elec_price,water_price,vehicle_fee,service_fee")
      .eq("room_id", roomId).eq("status", "hieu_luc").order("start_date", { ascending: false }).limit(1).maybeSingle();
    const k = (data as Contract | null) ?? null;
    setC(k);
    if (!k) { setOcc([]); return; }
    // Số giấy tờ bị khoá đọc trực tiếp: chỉ lấy 4 số cuối qua tenant_id_tail (SQL 127)
    const o = await supabase.from("contract_occupants").select("tenant_id,move_in,tenants(id,full_name,phone,id_type,nationality)")
      .eq("contract_id", k.id).is("move_out", null).order("move_in");
    if (o.error) { setErr(o.error.message); return; }
    setErr(null);
    const ids = ((o.data ?? []) as unknown as Occ[]).map((x) => x.tenant_id);
    if (ids.length) {
      const tl = await supabase.rpc("tenant_id_tail", { p_ids: ids });
      setTails(Object.fromEntries(((tl.data ?? []) as Tail[]).map((x) => [x.id, x])));
    }
    const list = ((o.data ?? []) as unknown as Occ[]).sort((a, b) => (a.tenant_id === k.tenant_id ? -1 : b.tenant_id === k.tenant_id ? 1 : 0));
    setOcc(list);
    const f = await supabase.from("contracts").select(CONTRACT_SELECT).eq("id", k.id).maybeSingle();
    setFull((f.data as FullContract | null) ?? null);
  }, [roomId]);
  useEffect(() => { void load(); }, [load]);

  if (c === undefined) return <div className="loading">Đang tải hợp đồng…</div>;
  if (!c) return null;
  const left = c.end_date ? daysBetween(todayVN(), c.end_date) : null;

  return (
    <>
      <section className="card stack room-sec" aria-label="Hợp đồng">
        <div className="row room-sec-h">
          <h3>Hợp đồng{c.code ? ` ${c.code}` : ""}</h3>
          <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
            {canEdit && full ? <button type="button" className="btn secondary sm" onClick={() => setEditing(true)}>Sửa hợp đồng</button> : null}
            <Link className="btn ghost sm" to={`/toa/${buildingId}/hop-dong?mo=${c.id}`}>Mở hợp đồng</Link>
          </span>
        </div>
        <dl className="room-dl">
          <dt>Thời hạn</dt>
          <dd>{ddmmyyyy(c.start_date)} – {c.end_date ? ddmmyyyy(c.end_date) : "không thời hạn"}
            {left != null ? <small className={left < 0 ? "bad" : left <= 30 ? "warn" : "muted"}>{left < 0 ? ` · quá hạn ${-left} ngày` : ` · còn ${left} ngày`}</small> : null}</dd>
          <dt>Giá thuê</dt><dd className="num">{vnd(Number(c.rent_amount))}/tháng</dd>
          <dt>Tiền cọc</dt><dd className="num">{c.deposit_amount ? `${vnd(Number(c.deposit_amount))} · ${DEP[c.deposit_status ?? ""] ?? "–"}` : "Không cọc"}</dd>
          {c.prepaid_to ? <><dt>Đã thu trước</dt><dd>đến hết tháng {c.prepaid_to.slice(5, 7)}/{c.prepaid_to.slice(0, 4)}</dd></> : null}
          <dt>Đơn giá</dt><dd>{pricesSummary(c)}</dd>
          <dt>Ký</dt><dd>{c.sign_method ? SIGN[c.sign_method] ?? c.sign_method : "Chưa ghi nhận"}</dd>
        </dl>
        <FileGallery owner={{ kind: "hop_dong", buildingId, contractId: c.id }} title="Ảnh, file hợp đồng" canUpload={canEdit} canDelete={canEdit} />
        <div className="stack" style={{ gap: 6 }}>
          <b className="small">Hiện trạng lúc nhận phòng</b>
          {c.handover_note ? <p className="small" style={{ margin: 0, whiteSpace: "pre-line" }}>{c.handover_note}</p> : <p className="muted small" style={{ margin: 0 }}>Chưa ghi hiện trạng.</p>}
          <FileGallery owner={{ kind: "hien_trang", buildingId, contractId: c.id }} title="Ảnh hiện trạng (tự xoá khi tất toán cọc)" canUpload={canEdit} canDelete={canEdit} pdf={false} />
        </div>
      </section>

      <section className="card stack room-sec" aria-label="Khách thuê">
        <div className="row room-sec-h">
          <h3>Khách thuê · {occ.length}{maxPeople ? `/${maxPeople}` : ""} người</h3>
          <Link className="btn ghost sm" to={`/toa/${buildingId}/khach-o`}>Danh sách khách ở</Link>
        </div>
        {occ.map((o, i) => {
          const t = o.tenants;
          if (!t) return null;
          const doc = ID_NAME[t.id_type ?? "cccd"];
          return (
            <div key={o.tenant_id} className="room-person">
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                <div>
                  <b>{t.full_name}</b>{i === 0 ? <span className="room-tag">Đại diện</span> : null}
                  <div className="small muted">
                    {t.phone ? <a href={`tel:${t.phone.replace(/\s/g, "")}`}>{t.phone}</a> : "Chưa có SĐT"}
                    {o.move_in ? ` · vào ${ddmmyyyy(o.move_in)}` : ""}
                  </div>
                  <div className="small">{doc}: {tails[t.id]?.id_tail ? <span className="mono">•••• {tails[t.id].id_tail}</span> : "chưa có số"}
                    {tails[t.id] ? (tails[t.id].has_doc ? <span className="room-ok"> · đủ ảnh</span> : <span className="room-miss"> · thiếu ảnh</span>) : null}
                    {t.nationality ? ` · ${t.nationality}` : ""}</div>
                </div>
                <Link className="btn ghost sm" to={`/khach/${t.id}`}>Hồ sơ</Link>
              </div>
              <button type="button" className="btn ghost sm" aria-expanded={openId === t.id} onClick={() => setOpenId(openId === t.id ? null : t.id)}>
                {openId === t.id ? `Ẩn ảnh ${doc}` : `Xem ảnh ${doc}`}
              </button>
              {openId === t.id ? (
                <FileGallery owner={{ kind: "cccd", buildingId, tenantId: t.id }} title={`Ảnh ${doc}`} canUpload={false} canDelete={false} pdf={false} />
              ) : null}
            </div>
          );
        })}
        {err ? <div className="error-box small">Không tải được danh sách khách: {err}</div> : !occ.length ? <p className="muted small">Hợp đồng chưa ghi người ở.</p> : null}
        {canEdit && full ? (
          adjusting ? (
            <div className="card stack" style={{ padding: 10 }}>
              <OccupantsPanel c={full} canEdit onChanged={() => void load()} />
              <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => { setAdjusting(false); void load(); }}>Xong</button>
            </div>
          ) : <button type="button" className="btn secondary sm" style={{ alignSelf: "flex-start" }} onClick={() => setAdjusting(true)}>Thêm / đổi người ở, đổi người đứng tên</button>
        ) : null}
        <VehiclesPanel contractId={c.id} active canEdit={canEdit} onChanged={() => undefined} />
      </section>
      {editing && full ? <EditContract c={full} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); void load(); }} /> : null}
    </>
  );
}
