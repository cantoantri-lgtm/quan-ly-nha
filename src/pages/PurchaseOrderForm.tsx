import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { todayVN, ddmmyyyy } from "../lib/dates";
import { vnd } from "../lib/money";
import { ROLE_LABEL } from "../lib/labels";
import { Combo, TopBar } from "../components/ui";
import { XlsGrid, type Col } from "../components/TripGrids";
import {
  PO_VAT_OPTS, emptyPoLine, loadVendors, pAmount, pFilled, pQty, pTotal, poLineDiff, poLineFromSrc, poTotal, savePo,
  type PLine, type PoCandidate, type PoLineDraft, type Vendor,
} from "../lib/purchase";
import type { Req } from "../lib/office";
import "../office.css";

const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(n);
const COLS: Col<PoLineDraft>[] = [
  { k: "item_name", label: "Tên hàng, vật tư", w: 220, req: true },
  { k: "spec", label: "Quy cách", w: 170 },
  { k: "unit", label: "ĐVT", w: 70 },
  { k: "quantity", label: "Số lượng", w: 80, num: true, req: true },
  { k: "unit_price", label: "Đơn giá", w: 130, type: "money", req: true },
  { k: "note", label: "Ghi chú", w: 150 },
];
const placeKey = (c: { building_id: string | null; project_id: string | null }) => (c.project_id ? `p:${c.project_id}` : c.building_id ? `b:${c.building_id}` : "");

/**
 * Lập / sửa đơn mua hàng (SQL 183): nhân viên mua hàng gom các đề nghị mua hàng đã duyệt cùng nơi giao,
 * chọn NCC, người nhận, ngày hẹn giao; dòng hàng lấy từ đề nghị và sửa được. Gửi là vào luồng duyệt Đơn mua hàng.
 */
export default function PurchaseOrderForm() {
  const { id } = useParams();
  const [qs] = useSearchParams();
  const nav = useNavigate();
  const { profile, allPeople, toast } = useSession();
  const [cands, setCands] = useState<PoCandidate[] | null>(null);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [srcLines, setSrcLines] = useState<Record<string, PLine[]>>({});   // dòng gốc theo đề nghị
  const [lines, setLines] = useState<PoLineDraft[]>([]);
  const [vendor, setVendor] = useState("");
  const [receiver, setReceiver] = useState("");
  const [deliverOn, setDeliverOn] = useState("");
  const [address, setAddress] = useState("");
  const [terms, setTerms] = useState("");
  const [vat, setVat] = useState<string>("incl");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(!id);

  // Danh sách đề nghị chờ đặt hàng, NCC; sửa thì tải đơn cũ
  useEffect(() => {
    (async () => {
      const [c, v] = await Promise.all([supabase.rpc("po_candidates", { p_order: id ?? null }), loadVendors()]);
      const list = (c.data ?? []) as PoCandidate[];
      setCands(list);
      setVendors(v.filter((x) => x.is_active));
      if (id) {
        const { data } = await supabase.from("requests").select("*").eq("id", id).maybeSingle();
        const r = data as Req | null;
        if (!r || r.kind !== "don_mua_hang") { nav("/van-phong/ds/don_mua_hang", { replace: true }); return; }
        if (!["tra_lai", "tu_choi", "da_huy"].includes(r.status)) { toast("Đơn đang chờ duyệt hoặc đã duyệt nên chưa sửa được."); nav(`/van-phong/${r.id}`, { replace: true }); return; }
        const [lk, ln] = await Promise.all([
          supabase.from("purchase_order_requests").select("request_id").eq("order_id", r.id),
          supabase.from("purchase_lines").select("*").eq("request_id", r.id).order("line_no"),
        ]);
        const reqIds = ((lk.data ?? []) as { request_id: string }[]).map((x) => x.request_id);
        await loadSrc(reqIds);
        setPicked(reqIds);
        setLines(((ln.data ?? []) as PLine[]).map((l) => ({ ...poLineFromSrc(l), src_line_id: l.src_line_id ?? "", src_req: "" })));
        setVendor(r.buy_vendor_id ?? ""); setReceiver(r.po_receiver_id ?? ""); setDeliverOn(r.po_deliver_on ?? "");
        setAddress(r.po_address ?? ""); setTerms(r.po_terms ?? ""); setVat(r.po_vat_rate == null ? "incl" : String(r.po_vat_rate)); setReason(r.reason ?? "");
        setLoaded(true);
      } else {
        const pre = qs.get("mh");
        if (pre && list.some((x) => x.id === pre)) await toggle(pre, true, list);
      }
    })();
  }, [id]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function loadSrc(ids: string[]) {
    const need = ids.filter((x) => !srcLines[x]);
    if (!need.length) return srcLines;
    const { data } = await supabase.from("purchase_lines").select("*").in("request_id", need).order("line_no");
    const m = { ...srcLines };
    need.forEach((rid) => { m[rid] = ((data ?? []) as PLine[]).filter((l) => l.request_id === rid); });
    setSrcLines(m);
    return m;
  }

  async function toggle(rid: string, on: boolean, list = cands ?? []) {
    if (on) {
      const m = await loadSrc([rid]);
      setPicked((p) => (p.includes(rid) ? p : [...p, rid]));
      setLines((ls) => [...ls.filter(pFilled), ...(m[rid] ?? []).map(poLineFromSrc)]);
      const c = list.find((x) => x.id === rid);
      if (c && !reason) setReason(`Đặt hàng cho ${c.place}`);
    } else {
      setPicked((p) => p.filter((x) => x !== rid));
      const ids = new Set((srcLines[rid] ?? []).map((l) => l.id));
      setLines((ls) => ls.filter((l) => !(l.src_req === rid || ids.has(l.src_line_id))));
    }
  }

  const first = (cands ?? []).find((c) => c.id === picked[0]);
  const key = first ? placeKey(first) : "";
  const srcById = useMemo(() => {
    const m: Record<string, PLine> = {};
    Object.values(srcLines).flat().forEach((l) => { m[l.id] = l; });
    return m;
  }, [srcLines]);
  const estimate = (cands ?? []).filter((c) => picked.includes(c.id)).reduce((s, c) => s + Number(c.amount ?? 0), 0);
  const vatNum = vat === "incl" ? null : Number(vat);
  const total = poTotal(lines, vatNum);
  const diffs = lines.filter(pFilled).map((l, i) => ({ i, d: poLineDiff({ src_line_id: l.src_line_id || null, item_name: l.item_name, spec: l.spec, quantity: pQty(l.quantity) }, srcById[l.src_line_id]) }))
    .filter((x) => x.d);
  const receivers = allPeople.filter((p) => p.is_active && p.id !== profile?.id && p.role !== "khach_hang" && p.role !== "cong_tac_vien")
    .map((p) => [p.id, p.role === "nha_thau" ? `${p.full_name} · ${ROLE_LABEL.nha_thau}` : p.full_name] as const);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!picked.length) { setErr("Chọn ít nhất một đề nghị mua hàng đã duyệt."); return; }
    if (!vendor) { setErr("Chọn nhà cung cấp."); return; }
    if (!receiver) { setErr("Chọn người nhận hàng ở công trường."); return; }
    if (!lines.some(pFilled)) { setErr("Nhập ít nhất một mặt hàng."); return; }
    if (!first) { setErr("Không xác định được nơi giao."); return; }
    setBusy(true);
    try {
      const nid = await savePo({
        id: id ?? null, vendor, requests: picked, building: first.project_id ? null : first.building_id, project: first.project_id,
        item: first.project_item_id, receiver, deliverOn: deliverOn || null, address, terms, vat: vatNum, reason, lines,
      });
      toast(id ? "Đã sửa và gửi lại đơn mua hàng." : "Đã gửi đơn mua hàng chờ duyệt.");
      nav(`/van-phong/${nid}`, { replace: true });
    } catch (ex) { setErr((ex as Error).message); }
    setBusy(false);
  }

  return (
    <>
      <TopBar title={id ? "Sửa đơn mua hàng" : "Lập đơn mua hàng"} back="/van-phong/ds/don_mua_hang" />
      <main className="main main-form">
        <form className="stack dn-form" onSubmit={submit}>
          <section className="card dn-sec">
            <h2 className="dn-h">1. Đề nghị mua hàng đã duyệt</h2>
            <p className="muted small" style={{ margin: 0 }}>Gom các đề nghị cùng toà hoặc cùng dự án. Mỗi đơn chỉ giao về một nơi.</p>
            {cands === null || !loaded ? <p className="muted">Đang tải…</p> : !cands.length ? (
              <div className="ok-box">Chưa có đề nghị mua hàng nào đã duyệt chờ đặt hàng. <Link to="/van-phong/ds/mua_hang">Xem đề nghị mua hàng</Link></div>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {cands.map((c) => {
                  const on = picked.includes(c.id);
                  const other = !!key && !on && placeKey(c) !== key;
                  return (
                    <label key={c.id} className={`card po-cand${on ? " on" : ""}`} style={{ display: "flex", gap: 10, padding: 10, alignItems: "flex-start", opacity: other ? 0.55 : 1 }}>
                      <input type="checkbox" checked={on} disabled={other || busy} onChange={(e) => void toggle(c.id, e.target.checked)} aria-label={`Chọn đề nghị ${c.doc_no ?? ""}`} />
                      <span className="grow">
                        <b>{c.doc_no ?? "MH"}</b> · {c.place}<br />
                        <span className="small">{c.reason}</span><br />
                        <span className="muted small">{c.requester_name ?? "?"} · {c.doc_date ? ddmmyyyy(c.doc_date) : ""} · dự kiến {vnd(Number(c.amount ?? 0))}{other ? " · khác nơi giao" : ""}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </section>

          <section className="card dn-sec">
            <h2 className="dn-h">2. Nhà cung cấp và giao hàng</h2>
            <div className="dn-fields">
              <label className="field dn-span2"><span>Nhà cung cấp <span className="req">*</span></span>
                <Combo id="po-vendor" value={vendor} options={vendors.map((v) => [v.id, v.name] as const)} onChange={setVendor} label="Nhà cung cấp" placeholder="— Chọn nhà cung cấp —" />
                <small className="muted">Chưa có trong danh bạ? <Link to="/van-phong/nha-cung-cap">Thêm nhà cung cấp</Link></small></label>
              <label className="field"><span>Nơi giao</span><input className="input" value={first?.place ?? "Theo đề nghị đã chọn"} disabled /></label>
              <label className="field"><span>Người nhận hàng <span className="req">*</span></span>
                <Combo id="po-receiver" value={receiver} options={receivers} onChange={setReceiver} label="Người nhận hàng" placeholder="— Người ở công trường —" />
                <small className="muted">Kỹ sư hoặc nhà thầu phụ. Người lập đơn không tự nhận hàng.</small></label>
              <label className="field"><span>Ngày hẹn giao</span>
                <input id="po-date" type="date" className="input" value={deliverOn} min={todayVN()} onChange={(e) => setDeliverOn(e.target.value)} /></label>
              <label className="field dn-span2"><span>Địa chỉ nhận cụ thể</span>
                <input id="po-addr" className="input" maxLength={300} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="VD: Kho tầng trệt, gọi anh Nam trước khi tới" /></label>
              <label className="field"><span>Thuế VAT</span>
                <Combo id="po-vat" value={vat} options={PO_VAT_OPTS} onChange={setVat} label="Thuế VAT" /></label>
              <label className="field dn-span2"><span>Điều khoản thanh toán</span>
                <input id="po-terms" className="input" maxLength={300} value={terms} onChange={(e) => setTerms(e.target.value)} placeholder="VD: Cọc 30% khi đặt, còn lại sau nghiệm thu" /></label>
              <label className="field dn-full"><span>Nội dung đơn</span>
                <input id="po-reason" className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="VD: Đặt vật tư điện sửa tầng 3" /></label>
            </div>
          </section>

          <section className="card dn-sec">
            <XlsGrid title="Hàng đặt" rows={lines.length ? lines : [emptyPoLine()]} setRows={setLines} cols={COLS} blank={emptyPoLine} extraAfter="unit_price"
              extra={{ label: "Thành tiền", w: 120, render: (r) => fmt(pAmount(r)) }}
              caption="Hàng đặt nhà cung cấp. Lấy từ đề nghị, sửa được số lượng, quy cách, đơn giá thật."
              foot={<tr><td colSpan={7} className="r">Cộng tiền hàng</td><td className="r num"><b>{fmt(pTotal(lines))}</b></td><td /></tr>} />
            {diffs.length ? (
              <div className="ok-box small" style={{ margin: 0 }}>
                <b>Khác đề nghị (người duyệt sẽ thấy):</b>
                <ul className="plain-list" style={{ margin: "4px 0 0" }}>{diffs.map((x) => <li key={x.i}>Dòng {x.i + 1}: {x.d}</li>)}</ul>
              </div>
            ) : null}
            <p className="num" style={{ margin: 0 }}>
              Tổng đơn <b>{vnd(total)}</b>{vatNum ? ` (gồm VAT ${vatNum}%)` : " (giá đã gồm VAT)"} · dự kiến theo đề nghị {vnd(estimate)}
              {estimate > 0 && total > estimate ? <b className="err-text"> · vượt {vnd(total - estimate)}</b> : null}
            </p>
          </section>

          {err ? <div className="error-box">{err}</div> : null}
          <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
            <Link className="btn ghost" to="/van-phong/ds/don_mua_hang">Huỷ</Link>
            <button className="btn" disabled={busy || !cands?.length}>{busy ? "Đang gửi…" : id ? "Lưu và gửi lại" : "Gửi duyệt"}</button>
          </div>
          <p className="muted small" style={{ margin: 0 }}>Gửi là vào luồng duyệt Đơn mua hàng (mặc định Trưởng phòng). Duyệt xong app báo người nhận, có trang in để gửi nhà cung cấp.</p>
        </form>
      </main>
    </>
  );
}
