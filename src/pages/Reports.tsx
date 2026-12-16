import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { todayVN } from "../lib/dates";
import { parseMoney, vnd } from "../lib/money";
import { Combo, Empty, Sheet, TopBar } from "../components/ui";
import { EXPENSE_CATS, expenseOptions, SETTLE_LABEL, type SettleStatus } from "../lib/expense";
import LedgerTab from "../components/LedgerTab";
import MonthCloseTab from "../components/MonthCloseTab";
import ReconcileTab from "../components/ReconcileTab";
import "../biz.css";
import Pivot, { withSales, type Dim, type SaleMap, type WithSale } from "../components/Pivot";
import "../reports.css";
import { exportDomTable, exportReport, type XRow } from "../lib/xlsx";
import XlsxBtn from "../components/XlsxBtn";
import { docLink } from "../lib/ledgerDocs";

type Tab = "chot_thang" | "thu_chi" | "lap_day" | "luu_tru" | "phan_anh" | "loi_nhuan" | "so_thu_chi" | "chi_phi" | "doi_soat";
type Group = "toa" | "nhan_vien" | "lead" | "sale" | "lead_sale" | "quan_ly" | "kenh";
type G = { k: Group; t: string };
// Quy tắc mở xuống (anh Trí chốt 10/12/2026): Quản lý › Leader sale › Sale › Toà nhà › Phòng trọ. Chọn cấp nào thì bắt đầu từ cấp đó.
// Quản lý = Trưởng phòng Kinh doanh (Sơ đồ công ty); Sale = nhân viên KD phụ trách toà; Leader sale = trưởng nhóm của sale đó.
const CASH_GROUPS: G[] = [{ k: "quan_ly", t: "Quản lý" }, { k: "lead_sale", t: "Leader sale" }, { k: "sale", t: "Sale" }, { k: "toa", t: "Toà nhà" }, { k: "nhan_vien", t: "Người thu tiền" }];
const OCC_GROUPS: G[] = [{ k: "quan_ly", t: "Quản lý" }, { k: "lead_sale", t: "Leader sale" }, { k: "sale", t: "Sale" }, { k: "toa", t: "Toà nhà" }];
const STAY_GROUPS: G[] = [...OCC_GROUPS, { k: "kenh", t: "Kênh bán" }];
const FB_GROUPS: G[] = [{ k: "toa", t: "Toà nhà" }, { k: "nhan_vien", t: "Nhân viên" }, { k: "lead", t: "Lead Sale" }];
const SALE_NOTE = " Quản lý = Trưởng phòng Kinh doanh trong Sơ đồ công ty. Sale = nhân viên phòng Kinh doanh được gán phụ trách toà (Quản trị → Nhân sự); Leader sale = Trưởng nhóm của sale đó trong Sơ đồ công ty. Mỗi toà chỉ tính cho một sale: toà chưa có sale phụ trách thì Leader sale tạm phụ trách (ghi “tạm phụ trách”).";
const overlaps = (k: Group) => k === "sale" || k === "lead_sale" || k === "quan_ly";   // nhóm theo người: cần bảng toà → sale (mỗi toà một sale, SQL 175)
const n0 = (x: number | string | null | undefined) => Number(x ?? 0);
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
const dmy = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const monthStart = (iso: string) => iso.slice(0, 7) + "-01";
const kyLabel = (from: string, to: string) => `Từ ${dmy(from)} đến ${dmy(to)}`;
const ALL_GROUPS: G[] = [...CASH_GROUPS, ...STAY_GROUPS, ...FB_GROUPS];
const theo = (g: Group) => `theo ${(ALL_GROUPS.find((x) => x.k === g)?.t ?? "").toLowerCase()}`;
/** Thông tin xuất Excel cho bảng mở xuống */
const xl = (name: string, title: string, from: string, to: string, g?: Group) =>
  ({ file: `${name}${g ? "_" + g : ""}_${from}_${to}.xlsx`, sheet: title, title: `${title.toUpperCase()}${g ? " " + theo(g) : ""}`, sub: kyLabel(from, to) });

type FB = { grp_key: string; grp_name: string; total: number; cho_cong_ty: number; cho_khach: number; da_dong: number; chua_tra_loi: number; avg_reply_hours: number | null };

export default function Reports() {
  const { isManager, isAccountant, can } = useSession();
  const isLeadUp = can("bao_cao");   // tab Phản ánh: cùng quyền Báo cáo (report_feedback)
  const fin = isManager || isAccountant;   // Quản lý, Kế toán: chi phí, lợi nhuận, mọi toà
  const [qs] = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => { const t = qs.get("tab"); return t === "so_thu_chi" || t === "chot_thang" || t === "doi_soat" || t === "chi_phi" || t === "loi_nhuan" ? t : "thu_chi"; });
  const [from, setFrom] = useState(() => monthStart(todayVN()));
  const [to, setTo] = useState(() => todayVN());
  const [groups, setGroups] = useState<Partial<Record<Tab, Group>>>({});
  const list = tab === "thu_chi" ? CASH_GROUPS : tab === "lap_day" ? OCC_GROUPS : tab === "luu_tru" ? STAY_GROUPS : tab === "phan_anh" ? FB_GROUPS : [];
  const group: Group = groups[tab] ?? (tab === "thu_chi" || tab === "lap_day" || tab === "luu_tru" ? "quan_ly" : "toa");
  const setGroup = (g: Group) => setGroups((cur) => ({ ...cur, [tab]: g }));
  const tabs: { k: Tab; t: string }[] = [
    { k: "thu_chi", t: "Thu chi" }, { k: "chot_thang", t: "Chốt tháng" }, { k: "lap_day", t: "Lấp đầy" }, { k: "luu_tru", t: "Lưu trú qua ngày" }, ...(isLeadUp ? [{ k: "phan_anh" as Tab, t: "Phản ánh" }] : []),
    ...(fin || isLeadUp ? [{ k: "loi_nhuan" as Tab, t: "Lợi nhuận" }] : []),
    ...(fin ? [{ k: "so_thu_chi" as Tab, t: "Sổ thu chi toà" }, { k: "chi_phi" as Tab, t: "Chi phí & thuê nhà" }, { k: "doi_soat" as Tab, t: "Đối soát" }] : []),
  ];
  const range = tab !== "chi_phi" && tab !== "chot_thang";
  return (
    <>
      <TopBar title="Báo cáo" />
      <main className="main stack">
        <div className="chips wrap" role="tablist" aria-label="Loại báo cáo">
          {tabs.map((x) => <button key={x.k} role="tab" className="chip" aria-pressed={tab === x.k} aria-selected={tab === x.k} onClick={() => setTab(x.k)}>{x.t}</button>)}
        </div>
        {range ? (
          <div className="row" style={{ flexWrap: "nowrap", gap: 8 }}>
            <label className="field" style={{ flex: 1 }}><span>Từ ngày</span><input className="input" type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="field" style={{ flex: 1 }}><span>Đến ngày</span><input className="input" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
          </div>
        ) : null}
        {list.length ? (
          <div className="chips wrap" role="group" aria-label="Nhóm theo">
            {list.map((g) => <button key={g.k} className="chip" aria-pressed={group === g.k} onClick={() => setGroup(g.k)}>Theo {g.k === "toa" || g.k === "nhan_vien" || g.k === "quan_ly" || g.k === "kenh" ? g.t.toLowerCase() : g.t}</button>)}
          </div>
        ) : null}
        {tab === "thu_chi" ? <CashTab from={from} to={to} group={group} /> : null}
        {tab === "chot_thang" ? <MonthCloseTab /> : null}
        {tab === "lap_day" ? <OccTab from={from} to={to} group={group} /> : null}
        {tab === "luu_tru" ? <StayTab from={from} to={to} group={group} /> : null}
        {tab === "phan_anh" && isLeadUp ? <FbTab from={from} to={to} group={group} /> : null}
        {tab === "loi_nhuan" && (fin || isLeadUp) ? <ProfitTab from={from} to={to} fin={fin} /> : null}
        {tab === "so_thu_chi" && fin ? <LedgerTab from={from} to={to} /> : null}
        {tab === "chi_phi" && fin ? <CostTab /> : null}
        {tab === "doi_soat" && fin ? <ReconcileTab from={from} to={to} /> : null}
      </main>
    </>
  );
}

function useRpc<T>(fn: string, args: Record<string, unknown>) {
  const [rows, setRows] = useState<T[] | null>(null);
  const [err, setErr] = useState("");
  const key = JSON.stringify(args);
  useEffect(() => {
    let stop = false;
    setRows(null); setErr("");
    supabase.rpc(fn, args).then(({ data, error }) => {
      if (stop) return;
      if (error) { setErr(friendlyError(error)); setRows([]); } else setRows((data as T[]) ?? []);
    });
    return () => { stop = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fn, key]);
  return { rows, err };
}

function Status({ rows, err }: { rows: unknown[] | null; err: string }) {
  if (rows === null) return <div className="loading">Đang tính…</div>;
  if (err) return <div className="error-box" role="alert">{err}</div>;
  if (!rows.length) return <Empty title="Không có số liệu trong khoảng ngày này" />;
  return null;
}

function Money({ v, neg }: { v: number; neg?: boolean }) {
  return <span className={neg && v < 0 ? "neg num" : "num"}>{vnd(v)}</span>;
}

type CFD = { building_id: string | null; building_name: string; room_id: string | null; room_code: string; user_key: string; user_name: string; tien_phong: number; phieu_thu: number; doanh_thu_dem: number; tien_coc: number; chi: number; thu: number; rong: number;
  d?: string; content?: string; doc_kind?: string | null; doc_id?: string | null };
type OccR = { building_id: string; building_name: string; room_id: string; room_code: string; floor: number | null; status: string; room_days: number; occupied_days: number; list_price: number | null };
const ROOM_ST: Record<string, string> = { dang_o: "Đang ở", trong: "Trống", dang_sua: "Đang sửa", giu_cho: "Giữ chỗ" };
// Các cấp pivot dùng chung
const D_TOA: Dim<{ building_id: string | null; building_name: string }> = { id: "toa", title: "Toà", key: (f) => f.building_id ?? "khong_toa", label: (f) => f.building_name };
// Toà ở cấp con: chỉ mã toà cho gọn trên điện thoại
const D_TOA_S: Dim<{ building_id: string | null; building_name: string }> = { ...D_TOA, label: (f) => f.building_name.split(" · ")[0] };
const D_SALE: Dim<{ sale_key: string; sale_name: string }> = { id: "sale", title: "Sale", key: (f) => f.sale_key, label: (f) => f.sale_name };
const D_LEAD: Dim<{ lead_key: string; lead_name: string }> = { id: "lead", title: "Leader sale", key: (f) => f.lead_key, label: (f) => f.lead_name };
const D_MGR: Dim<{ mgr_key: string; mgr_name: string }> = { id: "mgr", title: "Quản lý", key: (f) => f.mgr_key, label: (f) => f.mgr_name };
// Phòng trong báo cáo thu chi: khoản không gắn phòng (thu khác, chi) gom vào "Không gắn phòng", xếp cuối
const D_ROOM_C: Dim<CFD> = { id: "phong", title: "Phòng", key: (f) => f.room_id ?? "none", label: (f) => (f.room_id ? `P.${f.room_code}` : "Không gắn phòng") };
const D_DOC_C: Dim<CFD> = { id: "chung_tu", title: "Chứng từ",
  key: (f) => `${f.doc_kind}:${f.doc_id}`,
  label: (f) => `${f.d ? `${f.d.slice(8, 10)}/${f.d.slice(5, 7)}` : ""} · ${f.chi ? "Chi" : f.tien_coc ? "Cọc" : "Thu"} · ${f.content ?? ""}`,
  rank: (f) => -Number((f.d ?? "").replace(/-/g, "")),
  link: (f) => (f.building_id ? docLink(f.doc_kind, f.doc_id, f.building_id) : null) };
const D_USER: Dim<CFD> = { id: "nguoi_thu", title: "Người thu", key: (f) => f.user_key, label: (f) => f.user_name };
// Nhóm phòng cùng giá niêm yết (SQL 152): đếm số phòng, đang ở, trống theo từng mức giá
const D_PRICE: Dim<OccR> = { id: "gia", title: "Giá thuê", key: (f) => (f.list_price == null ? "none" : String(Number(f.list_price)).padStart(12, "0")), label: (f) => (f.list_price == null ? "Chưa nhập giá" : vnd(Number(f.list_price))) };
const D_ROOM: Dim<OccR> = { id: "phong", title: "Phòng", key: (f) => f.room_id, label: (f) => `P.${f.room_code} ${ROOM_ST[f.status] ?? f.status}` };
const ABOVE_TOA = new Set(["mgr", "lead", "sale"]);

function useSaleMap(on: boolean) {
  const [map, setMap] = useState<SaleMap[] | null>(null);
  useEffect(() => { if (on && map === null) supabase.rpc("report_building_sales").then(({ data }) => setMap((data as SaleMap[]) ?? [])); }, [on, map]);
  return map;
}

type CA = { tp: number; pt: number; dem: number; coc: number; chi: number; thu: number; rong: number };
const caZero = (): CA => ({ tp: 0, pt: 0, dem: 0, coc: 0, chi: 0, thu: 0, rong: 0 });
const caAdd = (a: CA, f: CFD) => { a.tp += n0(f.tien_phong); a.pt += n0(f.phieu_thu); a.dem += n0(f.doanh_thu_dem); a.coc += n0(f.tien_coc); a.chi += n0(f.chi); a.thu += n0(f.thu); a.rong += n0(f.rong); };
const caOrder = (a: CA) => a.thu;

function CashTab({ from, to, group }: { from: string; to: string; group: Group }) {
  // Từng chứng từ (SQL 178); Quản lý, Kế toán thấy mọi toà, sale thấy toà mình phụ trách — gồm cả khoản chi
  const { rows, err } = useRpc<CFD>("report_cashflow_docs", { p_from: from, p_to: to });
  const isManager = true;
  const map = useSaleMap(overlaps(group));
  const sum = useMemo(() => { const s = caZero(); (rows ?? []).forEach((r) => caAdd(s, r)); return s; }, [rows]);
  // Cấp mở xuống theo nhóm đang chọn
  const dims = useMemo(() => (
    group === "quan_ly" ? [D_MGR, D_LEAD, D_SALE, D_TOA_S, D_ROOM_C, D_DOC_C] : group === "lead_sale" ? [D_LEAD, D_SALE, D_TOA_S, D_ROOM_C, D_DOC_C]
      : group === "sale" ? [D_SALE, D_TOA_S, D_ROOM_C, D_DOC_C] : group === "nhan_vien" ? [D_USER, D_TOA_S, D_ROOM_C, D_DOC_C] : [D_TOA, D_ROOM_C, D_DOC_C]
  ) as unknown as Dim<WithSale<CFD>>[], [group]);
  const facts = useMemo(() => (overlaps(group) ? (map ? withSales(rows ?? [], map) : []) : (rows ?? []) as WithSale<CFD>[]), [rows, map, group]);
  const waiting = overlaps(group) && rows !== null && map === null;
  return (
    <>
      <div className="rpt-kpis">
        <div className="rpt-kpi"><b>{vnd(sum.thu)}</b><span>Tổng thu (không gồm cọc)</span></div>
        <div className="rpt-kpi"><b>{vnd(sum.chi)}</b><span>Tổng chi · cọc đã thu {vnd(sum.coc)}</span></div>
      </div>
      <Status rows={waiting ? null : rows} err={err} />
      {rows && rows.length && !waiting ? (
        <Pivot facts={facts} dims={dims} zero={caZero} add={caAdd} order={caOrder} total={sum} exportAs={xl("Bao-cao-thu-chi", "Báo cáo thu chi", from, to, group)}
          totalLabel="Cộng"
          head={<><th>Tiền phòng</th><th>Phiếu thu</th><th>Thuê đêm</th><th>Thu</th>{isManager ? <><th>Chi</th><th>Thu - chi</th></> : null}<th>Cọc (riêng)</th></>}
          cells={(a) => <><td><Money v={a.tp} /></td><td><Money v={a.pt} /></td><td><Money v={a.dem} /></td><td><b><Money v={a.thu} /></b></td>
            {isManager ? <><td><Money v={a.chi} /></td><td><Money v={a.rong} neg /></td></> : null}<td><Money v={a.coc} /></td></>} />
      ) : null}
      <p className="muted small" style={{ margin: 0 }}>
        Bấm vào dòng có dấu ▸ để mở xuống cấp chi tiết. Tính theo ngày thu: hoá đơn tiền phòng (ngày đánh dấu đã thu), phiếu thu khách (ngày xác nhận), doanh thu thuê đêm. Tiền cọc hiện riêng, không cộng vào Thu.
        {" "}Người thu là người bấm xác nhận; tiền về tự động qua SePay xếp vào “chưa rõ người”.
        {overlaps(group) ? SALE_NOTE : ""}
        {" "}Chi gồm khoản chi nhập tay đã trả và đề nghị thanh toán, tạm ứng đã duyệt của toà; với nhóm theo người, chi tính cho người nhập khoản chi. Bấm dòng chứng từ (↗) để mở phiếu gốc.
      </p>
    </>
  );
}

type OA = { b: Set<string>; rooms: number; o: number; tr: number; sua: number; giu: number; rd: number; od: number };
const oaZero = (): OA => ({ b: new Set(), rooms: 0, o: 0, tr: 0, sua: 0, giu: 0, rd: 0, od: 0 });
const oaAdd = (a: OA, f: OccR) => {
  a.b.add(f.building_id); a.rooms += 1; a.rd += f.room_days; a.od += f.occupied_days;
  if (f.status === "dang_o") a.o += 1; else if (f.status === "trong") a.tr += 1; else if (f.status === "dang_sua") a.sua += 1; else if (f.status === "giu_cho") a.giu += 1;
};

function OccTab({ from, to, group }: { from: string; to: string; group: Group }) {
  const { rows, err } = useRpc<OccR>("report_occupancy_rooms", { p_from: from, p_to: to });
  const map = useSaleMap(overlaps(group));
  const t = useMemo(() => { const s = oaZero(); (rows ?? []).forEach((r) => oaAdd(s, r)); return s; }, [rows]);
  const dims = useMemo(() => (
    group === "quan_ly" ? [D_MGR, D_LEAD, D_SALE, D_TOA_S, D_PRICE, D_ROOM] : group === "lead_sale" ? [D_LEAD, D_SALE, D_TOA_S, D_PRICE, D_ROOM]
      : group === "sale" ? [D_SALE, D_TOA_S, D_PRICE, D_ROOM] : [D_TOA, D_PRICE, D_ROOM]
  ) as unknown as Dim<WithSale<OccR>>[], [group]);
  const facts = useMemo(() => (overlaps(group) ? (map ? withSales(rows ?? [], map) : []) : (rows ?? []) as WithSale<OccR>[]), [rows, map, group]);
  const waiting = overlaps(group) && rows !== null && map === null;
  const many = group !== "toa";
  return (
    <>
      <div className="rpt-kpis">
        <div className="rpt-kpi"><b>{pct(t.o, t.rooms)}%</b><span>Lấp đầy hôm nay ({t.o}/{t.rooms} phòng)</span></div>
        <div className="rpt-kpi"><b>{pct(t.od, t.rd)}%</b><span>Lấp đầy trong kỳ ({dmy(from)} - {dmy(to)})</span></div>
      </div>
      <Status rows={waiting ? null : rows} err={err} />
      {rows && rows.length && !waiting ? (
        <Pivot facts={facts} dims={dims} zero={oaZero} add={oaAdd} total={t} exportAs={xl("Bao-cao-lap-day", "Báo cáo lấp đầy", from, to, group)}
          totalLabel="Cộng"
          head={<>{many ? <th>Số toà</th> : null}<th>Phòng</th><th>Đang ở</th><th>Trống</th><th>Sửa / giữ</th><th>Hôm nay</th><th>Trong kỳ</th></>}
          cells={(a, d) => {
            const per = pct(a.od, a.rd);
            return <>{many ? <td className="num">{ABOVE_TOA.has(d.id) ? a.b.size : ""}</td> : null}<td className="num">{a.rooms}</td><td className="num">{a.o}</td><td className="num">{a.tr}</td><td className="num">{a.sua} / {a.giu}</td>
              <td><b className="num">{pct(a.o, a.rooms)}%</b></td>
              <td><span className="rpt-pc"><span className="rpt-bar" aria-hidden="true"><i style={{ width: `${Math.min(100, per)}%` }} /></span><b className="num">{per}%</b></span></td></>;
          }} />
      ) : null}
      <p className="muted small" style={{ margin: 0 }}>Bấm vào dòng có dấu ▸ để mở xuống toà, rồi nhóm giá thuê (phòng cùng giá niêm yết), rồi từng phòng. Chỉ tính phòng thuê theo tháng. “Hôm nay” theo trạng thái phòng (Đang ở). “Trong kỳ” = số ngày phòng có hợp đồng chia tổng số ngày phòng, tính theo ngày bắt đầu và kết thúc hợp đồng; phòng “Đang ở” mà chưa nhập hợp đồng thì Trong kỳ = 0%.{many ? SALE_NOTE : ""}</p>
    </>
  );
}

/* ---------- Lưu trú qua ngày (SQL 155): công suất, ADR, RevPAR, doanh thu theo kênh ---------- */
type SK = { building_id: string; building_name: string; room_id: string | null; room_code: string; source: string | null; avail_nights: number; sold_nights: number; revenue: number; commission: number };
const SRC_NAME: Record<string, string> = { truc_tiep: "Khách trực tiếp", booking: "Booking.com", agoda: "Agoda", trip: "Trip.com", khac: "Khác" };
const D_SRC: Dim<SK> = { id: "kenh", title: "Kênh", key: (f) => f.source ?? "none", label: (f) => SRC_NAME[f.source ?? ""] ?? "Khác" };
const D_ROOM_S: Dim<SK> = { id: "phong", title: "Phòng", key: (f) => f.room_id ?? "none", label: (f) => (f.room_id ? `P.${f.room_code}` : "Chưa xếp phòng") };
type SA = { b: Set<string>; av: number; sold: number; rev: number; com: number };
const saZero = (): SA => ({ b: new Set(), av: 0, sold: 0, rev: 0, com: 0 });
const saAdd = (a: SA, f: SK) => { a.b.add(f.building_id); a.av += n0(f.avail_nights); a.sold += n0(f.sold_nights); a.rev += n0(f.revenue); a.com += n0(f.commission); };
const div0 = (a: number, b: number) => (b > 0 ? Math.round(a / b) : 0);

function StayTab({ from, to, group }: { from: string; to: string; group: Group }) {
  const { rows, err } = useRpc<SK>("report_stay_kpi", { p_from: from, p_to: to });
  const byCh = group === "kenh";
  const map = useSaleMap(overlaps(group));
  const base = useMemo(() => (byCh ? (rows ?? []).filter((r) => r.source) : rows ?? []), [rows, byCh]);
  const t = useMemo(() => { const s = saZero(); (rows ?? []).forEach((r) => saAdd(s, r)); return s; }, [rows]);
  const dims = useMemo(() => (
    group === "quan_ly" ? [D_MGR, D_LEAD, D_SALE, D_TOA_S, D_ROOM_S] : group === "lead_sale" ? [D_LEAD, D_SALE, D_TOA_S, D_ROOM_S]
      : group === "sale" ? [D_SALE, D_TOA_S, D_ROOM_S] : byCh ? [D_SRC, D_TOA_S, D_ROOM_S] : [D_TOA, D_ROOM_S]
  ) as unknown as Dim<WithSale<SK>>[], [group, byCh]);
  const facts = useMemo(() => (overlaps(group) ? (map ? withSales(base, map) : []) : base as WithSale<SK>[]), [base, map, group]);
  const waiting = overlaps(group) && rows !== null && map === null;
  const many = overlaps(group);
  return (
    <>
      <div className="rpt-kpis">
        <div className="rpt-kpi"><b>{pct(t.sold, t.av)}%</b><span>Công suất phòng ({t.sold}/{t.av} đêm)</span></div>
        <div className="rpt-kpi"><b>{vnd(div0(t.rev, t.sold))}</b><span>Giá bình quân 1 đêm (ADR)</span></div>
        <div className="rpt-kpi"><b>{vnd(div0(t.rev, t.av))}</b><span>Doanh thu / đêm phòng (RevPAR)</span></div>
        <div className="rpt-kpi"><b>{vnd(t.rev)}</b><span>Doanh thu phòng (hoa hồng {vnd(t.com)})</span></div>
      </div>
      <Status rows={waiting ? null : base} err={err} />
      {base.length && !waiting ? (
        <Pivot facts={facts} dims={dims} zero={saZero} add={saAdd} order={(a) => a.rev} total={t} exportAs={xl("Bao-cao-luu-tru", "Báo cáo lưu trú qua ngày", from, to, group)}
          totalLabel="Cộng"
          head={<>{!byCh ? <th>Công suất</th> : null}<th>Đêm có khách</th><th>Doanh thu</th><th>ADR</th>{!byCh ? <th>RevPAR</th> : null}<th>Hoa hồng</th><th>Còn lại</th></>}
          cells={(a) => <>
            {!byCh ? <td><span className="rpt-pc"><span className="rpt-bar" aria-hidden="true"><i style={{ width: `${Math.min(100, pct(a.sold, a.av))}%` }} /></span><b className="num">{a.av ? `${pct(a.sold, a.av)}%` : ""}</b></span></td> : null}
            <td className="num">{a.sold}{!byCh && a.av ? <span className="muted">/{a.av}</span> : null}</td>
            <td><b><Money v={a.rev} /></b></td><td><Money v={div0(a.rev, a.sold)} /></td>
            {!byCh ? <td>{a.av ? <Money v={div0(a.rev, a.av)} /> : ""}</td> : null}
            <td><Money v={a.com} /></td><td><Money v={a.rev - a.com} /></td></>} />
      ) : null}
      <p className="muted small" style={{ margin: 0 }}>
        Chỉ tính phòng thuê theo đêm. Đêm phòng = số phòng thuê đêm × số đêm trong kỳ. Đêm có khách và doanh thu tính theo đơn chưa huỷ, chia đều theo đêm ở (không theo ngày thu tiền).
        {" "}Doanh thu là giá khách trả (đã gồm hoa hồng OTA). ADR = doanh thu / đêm có khách. RevPAR = doanh thu / đêm phòng. Đơn chưa xếp phòng nằm ở dòng “Chưa xếp phòng”.
        {many ? SALE_NOTE : ""}</p>
    </>
  );
}

function FbTab({ from, to, group }: { from: string; to: string; group: Group }) {
  const { rows, err } = useRpc<FB>("report_feedback", { p_from: from, p_to: to, p_group: group });
  const tbl = useRef<HTMLTableElement>(null);
  const t = useMemo(() => {
    const s = { total: 0, open: 0, wait: 0, closed: 0, none: 0 };
    (rows ?? []).forEach((r) => { s.total += r.total; s.open += r.cho_cong_ty; s.wait += r.cho_khach; s.closed += r.da_dong; s.none += r.chua_tra_loi; });
    return s;
  }, [rows]);
  return (
    <>
      <div className="rpt-kpis">
        <div className="rpt-kpi"><b>{t.total}</b><span>Phản ánh trong kỳ</span></div>
        <div className="rpt-kpi"><b className={t.none ? "neg" : ""}>{t.none}</b><span>Chưa ai trả lời</span></div>
      </div>
      <Status rows={rows} err={err} />
      {rows && rows.length ? <XlsxBtn onClick={() => tbl.current ? exportDomTable(tbl.current, `Bao-cao-phan-anh_${group}_${from}_${to}.xlsx`, { sheet: "Phản ánh", title: `BÁO CÁO PHẢN ÁNH ${theo(group).toUpperCase()}`, sub: kyLabel(from, to) }) : undefined} /> : null}
      {rows && rows.length ? (
        <div className="rpt-wrap"><table className="rpt" ref={tbl}>
          <thead><tr><th>{group === "toa" ? "Toà nhà" : group === "lead" ? "Lead Sale (người trả lời đầu)" : "Nhân viên (trả lời đầu)"}</th><th>Tổng</th><th>Chờ công ty</th><th>Chờ khách</th><th>Đã đóng</th><th>Chưa trả lời</th><th>Trả lời TB (giờ)</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.grp_key}><td>{r.grp_name}</td><td><b className="num">{r.total}</b></td><td className="num">{r.cho_cong_ty}</td><td className="num">{r.cho_khach}</td><td className="num">{r.da_dong}</td>
              <td className={r.chua_tra_loi ? "neg num" : "num"}>{r.chua_tra_loi}</td><td className="num">{r.avg_reply_hours ?? "—"}</td></tr>
          ))}</tbody>
          <tfoot><tr><td>Cộng</td><td className="num">{t.total}</td><td className="num">{t.open}</td><td className="num">{t.wait}</td><td className="num">{t.closed}</td><td className="num">{t.none}</td><td /></tr></tfoot>
        </table></div>
      ) : null}
      <p className="muted small" style={{ margin: 0 }}>Tính phản ánh tạo trong kỳ. Theo nhân viên / lead là người trả lời đầu tiên của phản ánh đó. Phản ánh của Cộng tác viên không gắn toà.</p>
    </>
  );
}

type LG = { d: string; side: "thu" | "chi"; category: string; content: string; amount: number; source: string; ref: string | null;
  building_id: string; building_code: string; room_code: string | null; doc_kind: string | null; doc_id: string | null };
type PL = { building_id: string; building_name: string; nhom: "thu" | "chi" | "thue_nha" | "coc"; category: string; amount: number; so_dong: number;
  d?: string; content?: string; room?: string | null; doc_kind?: string | null; doc_id?: string | null };
type PA = { thu: number; chi: number; thue: number; coc: number };
const paZero = (): PA => ({ thu: 0, chi: 0, thue: 0, coc: 0 });
const paAdd = (a: PA, f: PL) => { const v = n0(f.amount); if (f.nhom === "thu") a.thu += v; else if (f.nhom === "chi") a.chi += v; else if (f.nhom === "thue_nha") a.thue += v; else a.coc += v; };
const paLn = (a: PA) => a.thu - a.chi - a.thue;
// Danh mục: thu và chi cùng tên nằm chung một dòng; tiền thuê nhà là chi của dòng Tiền phòng
const CAT_ORDER = ["Tiền phòng", "Thuê đêm", "Điện", "Nước", "Dịch vụ", "Xe", "Wifi", "Rác", "Giảm trừ"];
const pCat = (f: PL) => (f.nhom === "thue_nha" ? "Tiền phòng" : f.nhom === "coc" ? "Tiền cọc (ngoài lợi nhuận)" : f.category);
const pRank = (f: PL) => { const c = pCat(f), i = CAT_ORDER.indexOf(c); return f.nhom === "coc" ? 1e9 : c === "Khác" ? 1e8 : i >= 0 ? i : 100; };
const D_P_TOA: Dim<PL> = { id: "toa", title: "Toà", key: (f) => f.building_id, label: (f) => f.building_name };
const D_P_CAT: Dim<PL> = { id: "danh_muc", title: "Danh mục", key: pCat, label: pCat, rank: pRank };
const D_P_DOC: Dim<PL> = { id: "chung_tu", title: "Chứng từ",
  key: (f) => (f.doc_id ? `${f.doc_kind}:${f.doc_id}` : `${f.doc_kind ?? ""}:${f.d ?? ""}:${f.content ?? ""}`),
  label: (f) => `${f.d ? `${f.d.slice(8, 10)}/${f.d.slice(5, 7)}` : ""}${f.room ? ` · P.${f.room}` : ""} · ${f.content ?? f.category}${f.nhom === "thue_nha" || f.nhom === "coc" ? ` (${f.category})` : ""}`,
  rank: (f) => -Number((f.d ?? "").replace(/-/g, "")),
  link: (f) => docLink(f.doc_kind, f.doc_id, f.building_id) };
const P_DIMS_SALE = [D_P_TOA, D_P_CAT, { ...D_P_DOC, link: (f: PL) => (f.doc_kind === "thue_toa" ? null : docLink(f.doc_kind, f.doc_id, f.building_id)) }];
const P_DIMS = [D_P_TOA, D_P_CAT, D_P_DOC];

function ProfitTab({ from, to, fin }: { from: string; to: string; fin: boolean }) {
  const { rows: lg, err } = useRpc<LG>("building_ledger", { p_building: null, p_from: from, p_to: to });
  // Dòng sổ thu chi → dòng báo cáo: cọc thu / hoàn cọc ngoài lợi nhuận, tiền thuê nhà là chi của dòng Tiền phòng (giống report_profit_lines)
  const rows = useMemo(() => lg ? lg.map((l): PL => {
    const coc = (l.side === "thu" && l.category === "Tiền cọc") || (l.side === "chi" && l.category === "Hoàn cọc");
    const nhom: PL["nhom"] = coc ? "coc" : l.side === "chi" && l.category === "Tiền thuê nhà" ? "thue_nha" : l.side;
    return { building_id: l.building_id, building_name: l.building_code, nhom, category: l.category,
      amount: (l.side === "chi" && l.category === "Hoàn cọc" ? -1 : 1) * n0(l.amount), so_dong: 1,
      d: l.d, content: l.content, room: l.room_code, doc_kind: l.doc_kind, doc_id: l.doc_id };
  }) : null, [lg]);
  const { buildings } = useSession();
  // Toà chưa có số liệu vẫn hiện một dòng 0 đ
  const facts = useMemo(() => {
    if (!rows) return [];
    const have = new Set(rows.map((r) => r.building_id));
    const empty = buildings.filter((b: { id: string }) => fin && !have.has(b.id))
      .map((b: { id: string; code: string; name: string }) => ({ building_id: b.id, building_name: `${b.code} · ${b.name}`, nhom: "thu" as const, category: "Chưa có số liệu", amount: 0, so_dong: 0 }));
    const nm = new Map(buildings.map((b: { id: string; code: string; name: string }) => [b.id, `${b.code} · ${b.name}`]));
    return [...rows.map((r) => ({ ...r, building_name: nm.get(r.building_id) ?? r.building_name })), ...empty];
  }, [rows, buildings]);
  const t = useMemo(() => { const s = paZero(); facts.forEach((f) => paAdd(s, f)); return s; }, [facts]);
  return (
    <>
      <div className="rpt-kpis">
        <div className="rpt-kpi"><b className={paLn(t) < 0 ? "neg" : ""}>{vnd(paLn(t))}</b><span>Lợi nhuận (đã trừ chi và tiền thuê nhà)</span></div>
        <div className="rpt-kpi"><b>{vnd(t.thu)}</b><span>Tổng thu (không gồm tiền cọc)</span></div>
        <div className="rpt-kpi"><b>{vnd(t.chi + t.thue)}</b><span>Tổng chi (gồm {vnd(t.thue)} tiền thuê nhà)</span></div>
        <div className="rpt-kpi"><b>{vnd(t.coc)}</b><span>Tiền cọc thu − hoàn (không tính lợi nhuận)</span></div>
      </div>
      <Status rows={rows} err={err} />
      {rows && facts.length ? (
        <Pivot facts={facts} dims={fin ? P_DIMS : P_DIMS_SALE} zero={paZero} add={paAdd} order={paLn} total={t} exportAs={xl("Bao-cao-loi-nhuan", "Báo cáo lợi nhuận", from, to)}
          head={<><th>Thu</th><th>Chi</th><th>Lợi nhuận</th><th>Cọc (riêng)</th></>}
          cells={(a, d) => {
            const top = d.id === "toa", onlyCoc = !a.thu && !a.chi && !a.thue && a.coc;
            return <>
              {top || a.thu ? <td><Money v={a.thu} /></td> : <td />}
              {top || a.chi + a.thue ? <td><Money v={a.chi + a.thue} /></td> : <td />}
              {onlyCoc ? <td /> : <td>{top ? <b><Money v={paLn(a)} neg /></b> : <Money v={paLn(a)} neg />}</td>}
              {top || a.coc ? <td><Money v={a.coc} /></td> : <td />}
            </>;
          }} />
      ) : null}
      <p className="muted small" style={{ margin: 0 }}>
        Bấm vào toà có dấu ▸ để xem từng danh mục, bấm tiếp danh mục để xem từng chứng từ; bấm chứng từ (↗) để mở phiếu thu, hoá đơn, khoản chi hoặc đề nghị gốc. Số liệu lấy từ sổ thu chi toà.
        {" "}Tiền thuê nhà là khoản chi của dòng Tiền phòng. Lợi nhuận = Thu − Chi. Thu không gồm tiền cọc; tiền cọc thu vào và hoàn cọc hiện riêng ở cột Cọc.
        {" "}Chi phí gồm cả khoản “Chưa chi tiền, tạm ghi nhận chi phí” và đề nghị thanh toán, tạm ứng đã duyệt.
        {" "}Tiền thuê nhà theo hợp đồng tính đủ cả tháng (xem 01–16/12 vẫn tính đủ tháng 12); tháng nào đã nhập tay khoản chi “Tiền thuê nhà” thì lấy số nhập tay, không cộng thêm. Toà chưa nhập tiền thuê được tính 0, hãy nhập ở mục “Chi phí &amp; thuê nhà”.</p>
    </>
  );
}

type Exp = { id: string; building_id: string; spent_on: string; category: string; amount: number; note: string | null; settle_status?: SettleStatus; pay_source?: string };
type Rent = { id: string; building_id: string; effective_from: string; monthly_rent: number; note: string | null };

function CostTab() {
  const { buildings, toast, isManager } = useSession();
  const canRent = isManager;   // tiền thuê toà: Quản lý, Lead Sale sửa (Lead Sale sửa ở trang toà → Hồ sơ thuê toà); Kế toán chỉ xem
  const [exps, setExps] = useState<Exp[]>([]);
  const [rents, setRents] = useState<Rent[]>([]);
  const [month, setMonth] = useState(() => monthStart(todayVN()));
  const [sheet, setSheet] = useState<"exp" | "rent" | null>(null);
  const [editE, setEditE] = useState<Exp | null>(null);
  const [editR, setEditR] = useState<Rent | null>(null);
  const bname = (id: string) => buildings.find((b) => b.id === id)?.code ?? "?";

  const load = useCallback(async () => {
    const next = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1);
    const end = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-01`;
    const [e, r] = await Promise.all([
      supabase.from("building_expenses").select("id,building_id,spent_on,category,amount,note,settle_status,pay_source").gte("spent_on", month).lt("spent_on", end).order("spent_on", { ascending: false }),
      supabase.from("building_rents").select("id,building_id,effective_from,monthly_rent,note").order("effective_from", { ascending: false }),
    ]);
    setExps((e.data as Exp[]) ?? []); setRents((r.data as Rent[]) ?? []);
  }, [month]);
  useEffect(() => { load(); }, [load]);

  const shift = (n: number) => { const d = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1); setMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`); };
  const curRent = (bid: string) => rents.find((r) => r.building_id === bid && r.effective_from <= todayVN());
  async function delExp(x: Exp) {
    if (!window.confirm(`Xoá khoản chi ${vnd(x.amount)} của toà ${bname(x.building_id)}?`)) return;
    const { error } = await supabase.rpc("expense_delete", { p_id: x.id });
    if (error) toast(friendlyError(error)); else { toast("Đã xoá."); load(); }
  }
  async function delRent(x: Rent) {
    if (!window.confirm(`Xoá mức thuê ${vnd(x.monthly_rent)} từ ${x.effective_from.slice(5, 7)}/${x.effective_from.slice(0, 4)}?`)) return;
    const { error } = await supabase.rpc("rent_delete", { p_id: x.id });
    if (error) toast(friendlyError(error)); else { toast("Đã xoá."); load(); }
  }
  const total = exps.reduce((s, x) => s + n0(x.amount), 0);
  const srcLabel = (x: Exp) => (x.pay_source === "cong_ty" ? "Công ty trả" : x.pay_source === "chua_chi" ? "Chưa chi tiền" : x.settle_status ? SETTLE_LABEL[x.settle_status] : "");
  async function exportCost() {
    const mm = `${month.slice(5, 7)}/${month.slice(0, 4)}`;
    const rows: XRow[] = [{ cells: ["TIỀN THUÊ NHÀ MỖI THÁNG"], bold: true }];
    buildings.forEach((b) => rents.filter((r) => r.building_id === b.id).forEach((r) =>
      rows.push({ cells: [b.code, `Từ ${r.effective_from.slice(5, 7)}/${r.effective_from.slice(0, 4)}`, "Tiền thuê nhà", r.note ?? "", "", { money: n0(r.monthly_rent) }] })));
    rows.push({ cells: [] }, { cells: [`CHI PHÍ THÁNG ${mm}`], bold: true });
    [...exps].sort((a, b) => bname(a.building_id).localeCompare(bname(b.building_id)) || a.spent_on.localeCompare(b.spent_on)).forEach((x) =>
      rows.push({ cells: [bname(x.building_id), dmy(x.spent_on), x.category, x.note ?? "", srcLabel(x), { money: n0(x.amount) }] }));
    await exportReport(`Chi-phi-thue-nha_${month.slice(0, 7)}.xlsx`, { sheet: "Chi phí & thuê nhà", title: "CHI PHÍ & TIỀN THUÊ NHÀ", sub: `Tháng ${mm}`,
      head: ["Toà", "Ngày / áp dụng", "Khoản", "Nội dung", "Hình thức", "Số tiền"], rows, total: { cells: ["Cộng chi phí tháng", "", "", "", "", { money: total }] }, firstWidth: 14 });
  }

  return (
    <>
      <XlsxBtn onClick={exportCost} />
      <section className="card stack" style={{ padding: 14 }}>
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
          <b>Tiền thuê nhà mỗi tháng</b>
          {canRent ? <button className="btn sm" onClick={() => { setEditR(null); setSheet("rent"); }}>+ Nhập tiền thuê</button> : null}
        </div>
        <p className="muted small" style={{ margin: 0 }}>Số tiền công ty trả chủ nhà mỗi tháng cho từng toà, áp dụng từ tháng được chọn đến khi nhập mức mới.{canRent ? "" : " Chỉ Quản lý và Lead Sale cập nhật (ở trang toà → Hồ sơ thuê toà nhà)."}</p>
        {buildings.map((b) => {
          const list = rents.filter((r) => r.building_id === b.id);
          const c = curRent(b.id);
          return (
            <div key={b.id} style={{ borderTop: "1px solid var(--line)", paddingTop: 8 }}>
              <div className="row small" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                <b>{b.code}</b>{c ? <span>Hiện tại <b className="num">{vnd(c.monthly_rent)}</b>/tháng</span> : <span className="neg" style={{ color: "var(--danger)" }}>Chưa nhập</span>}
              </div>
              {list.map((r) => (
                <div key={r.id} className="row small muted" style={{ justifyContent: "space-between", flexWrap: "nowrap", marginTop: 4 }}>
                  <span>Từ {r.effective_from.slice(5, 7)}/{r.effective_from.slice(0, 4)}: <span className="num">{vnd(r.monthly_rent)}</span>{r.note ? ` · ${r.note}` : ""}</span>
                  {canRent ? <span className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                    <button className="btn ghost sm" onClick={() => { setEditR(r); setSheet("rent"); }}>Sửa</button>
                    <button className="btn ghost sm" onClick={() => delRent(r)}>Xoá</button>
                  </span> : null}
                </div>
              ))}
            </div>
          );
        })}
      </section>

      <section className="card stack" style={{ padding: 14 }}>
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
          <b>Chi phí theo toà</b>
          <button className="btn sm" onClick={() => { setEditE(null); setSheet("exp"); }}>+ Nhập khoản chi</button>
        </div>
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
          <button className="btn ghost sm" onClick={() => shift(-1)} aria-label="Tháng trước">‹ Trước</button>
          <b>Tháng {Number(month.slice(5, 7))}/{month.slice(0, 4)} · <span className="num">{vnd(total)}</span></b>
          <button className="btn ghost sm" onClick={() => shift(1)} aria-label="Tháng sau">Sau ›</button>
        </div>
        {!exps.length ? <p className="muted small" style={{ margin: 0 }}>Tháng này chưa có khoản chi.</p> : null}
        {exps.map((x) => (
          <div key={x.id} className="row small" style={{ justifyContent: "space-between", flexWrap: "nowrap", gap: 8, borderTop: "1px solid var(--line)", paddingTop: 8 }}>
            <span style={{ minWidth: 0 }}><b>{bname(x.building_id)}</b> · {x.category} · {dmy(x.spent_on).slice(0, 5)}{x.note ? <span className="muted"> · {x.note}</span> : null}{x.settle_status ? <span className="muted"> · {x.pay_source === "cong_ty" ? "công ty trả" : x.pay_source === "chua_chi" ? "chưa chi tiền" : SETTLE_LABEL[x.settle_status].toLowerCase()}</span> : null}</span>
            <span className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
              <b className="num">{vnd(x.amount)}</b>
              <button className="btn ghost sm" onClick={() => { setEditE(x); setSheet("exp"); }}>Sửa</button>
              <button className="btn ghost sm" onClick={() => delExp(x)}>Xoá</button>
            </span>
          </div>
        ))}
      </section>
      <ExpSheet open={sheet === "exp"} item={editE} onClose={() => setSheet(null)} onDone={() => { setSheet(null); load(); }} />
      <RentSheet open={sheet === "rent"} item={editR} onClose={() => setSheet(null)} onDone={() => { setSheet(null); load(); }} />
    </>
  );
}

function ExpSheet({ open, item, onClose, onDone }: { open: boolean; item: Exp | null; onClose: () => void; onDone: () => void }) {
  const { buildings, toast } = useSession();
  const [f, setF] = useState({ b: "", d: todayVN(), c: "Điện", amt: "", note: "" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setF(item ? { b: item.building_id, d: item.spent_on, c: item.category, amt: String(item.amount), note: item.note ?? "" } : { b: buildings[0]?.id ?? "", d: todayVN(), c: "Điện", amt: "", note: "" });
  }, [open, item, buildings]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const a = parseMoney(f.amt);
    if (!f.b) { toast("Chọn toà nhà."); return; }
    if (!a || a <= 0) { toast("Nhập số tiền chi."); return; }
    setBusy(true);
    // Kế toán / Quản lý nhập ở đây là khoản công ty trả trực tiếp (đã quyết toán). Nhân viên tự ứng thì ghi ở trang toà → Chi phí toà.
    const { error } = await supabase.rpc("expense_save", { p_id: item?.id ?? null, p_building: f.b, p_date: f.d, p_category: f.c, p_amount: a, p_note: f.note, p_source: "cong_ty" });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã lưu khoản chi."); onDone();
  }
  return (
    <Sheet open={open} onClose={onClose} title={item ? "Sửa khoản chi" : "Nhập khoản chi"}>
      <form className="stack" onSubmit={submit}>
        <label className="field"><span>Toà nhà *</span>
          <select className="input" value={f.b} onChange={(e) => setF({ ...f, b: e.target.value })}>{buildings.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select></label>
        <div className="row" style={{ flexWrap: "nowrap", gap: 8 }}>
          <label className="field" style={{ flex: 1 }}><span>Ngày chi</span><input className="input" type="date" value={f.d} onChange={(e) => setF({ ...f, d: e.target.value })} /></label>
          <label className="field" style={{ flex: 1 }}><span>Khoản chi</span>
            <Combo id="exp-cat" value={f.c} options={(EXPENSE_CATS as readonly string[]).includes(f.c) ? expenseOptions : [...expenseOptions, [f.c, f.c] as const]} onChange={(c) => setF({ ...f, c })} label="Khoản chi" /></label>
        </div>
        <label className="field"><span>Số tiền (đ) *</span><input className="input" inputMode="decimal" value={f.amt} onChange={(e) => setF({ ...f, amt: e.target.value })} required /></label>
        <label className="field"><span>Ghi chú</span><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} /></label>
        <button className="btn block" disabled={busy}>{busy ? "Đang lưu…" : "Lưu"}</button>
      </form>
    </Sheet>
  );
}

function RentSheet({ open, item, onClose, onDone }: { open: boolean; item: Rent | null; onClose: () => void; onDone: () => void }) {
  const { buildings, toast } = useSession();
  const [f, setF] = useState({ b: "", m: todayVN().slice(0, 7), amt: "", note: "" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setF(item ? { b: item.building_id, m: item.effective_from.slice(0, 7), amt: String(item.monthly_rent), note: item.note ?? "" } : { b: buildings[0]?.id ?? "", m: todayVN().slice(0, 7), amt: "", note: "" });
  }, [open, item, buildings]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const a = parseMoney(f.amt);
    if (!f.b || a == null || a < 0) { toast("Chọn toà và nhập số tiền thuê."); return; }
    setBusy(true);
    const { error } = await supabase.rpc("rent_save", { p_building: f.b, p_from: f.m + "-01", p_amount: a, p_note: f.note });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã lưu tiền thuê nhà."); onDone();
  }
  return (
    <Sheet open={open} onClose={onClose} title={item ? "Sửa tiền thuê nhà" : "Nhập tiền thuê nhà"}>
      <form className="stack" onSubmit={submit}>
        <label className="field"><span>Toà nhà *</span>
          <select className="input" value={f.b} disabled={!!item} onChange={(e) => setF({ ...f, b: e.target.value })}>{buildings.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select></label>
        <label className="field"><span>Áp dụng từ tháng</span><input className="input" type="month" value={f.m} disabled={!!item} onChange={(e) => setF({ ...f, m: e.target.value })} /></label>
        <label className="field"><span>Tiền thuê nhà mỗi tháng (đ) *</span><input className="input" inputMode="decimal" value={f.amt} onChange={(e) => setF({ ...f, amt: e.target.value })} required /></label>
        <label className="field"><span>Ghi chú</span><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} placeholder="VD: hợp đồng với chủ nhà đến 2028" /></label>
        <button className="btn block" disabled={busy}>{busy ? "Đang lưu…" : "Lưu"}</button>
      </form>
    </Sheet>
  );
}
