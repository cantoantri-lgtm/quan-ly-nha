import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmmyyyy, todayVN } from "../lib/dates";
import { vnd } from "../lib/money";
import { ROLE_LABEL } from "../lib/labels";
import { PO_STATE_LABEL, statusLabel, type PoState, type Req, type ReqStatus } from "../lib/office";
import { loadPLines, poLineDiff, type PLine, type PoLink, type Receipt, type RecvLine, type Vendor } from "../lib/purchase";
import { Combo, Sheet } from "./ui";
import FileGallery from "./FileGallery";

const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(n);
const num = (n: number) => String(Number(n)).replace(".", ",");
type Pay = { id: string; doc_no: string | null; amount: number; status: string; requester_name: string | null; can_open: boolean };

/** Chi tiết đơn mua hàng (SQL 183): NCC, nơi giao, người nhận, dòng hàng (đánh dấu khác đề nghị), nhận hàng, thanh toán */
export function PurchaseOrderPanel({ r, onChanged }: { r: Req; onChanged: () => void }) {
  const { profile, isManager, allPeople, toast } = useSession();
  const [lines, setLines] = useState<PLine[]>([]);
  const [src, setSrc] = useState<Record<string, PLine>>({});
  const [links, setLinks] = useState<PoLink[]>([]);
  const [recv, setRecv] = useState<RecvLine[]>([]);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [pays, setPays] = useState<Pay[]>([]);
  const [received, setReceived] = useState(0);
  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [place, setPlace] = useState("");
  const [sheet, setSheet] = useState<"nguoi_nhan" | "dong" | null>(null);
  const [who, setWho] = useState("");
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [ln, lk, rl, rc, pp, pl, val] = await Promise.all([
      loadPLines(r.id),
      supabase.rpc("po_links", { p_id: r.id }),
      supabase.rpc("po_receive_lines", { p_order: r.id }),
      supabase.rpc("po_receipts", { p_order: r.id }),
      supabase.rpc("purchase_linked", { p_pr: r.id }),
      supabase.rpc("po_place", { p_order: r.id }),
      supabase.rpc("po_received_value", { p_order: r.id }),
    ]);
    setLines(ln);
    const ls = (lk.data ?? []) as PoLink[];
    setLinks(ls);
    setRecv((rl.data ?? []) as RecvLine[]);
    setReceipts((rc.data ?? []) as Receipt[]);
    setPays((pp.data ?? []) as Pay[]);
    setPlace((pl.data as string) ?? "");
    setReceived(Number(val.data ?? 0));
    const srcIds = ln.map((l) => l.src_line_id).filter(Boolean) as string[];
    if (srcIds.length) {
      const { data } = await supabase.from("purchase_lines").select("*").in("id", srcIds);
      setSrc(Object.fromEntries(((data ?? []) as PLine[]).map((x) => [x.id, x])));
    } else setSrc({});
    if (r.buy_vendor_id) {
      const { data } = await supabase.from("purchase_vendors").select("*").eq("id", r.buy_vendor_id).maybeSingle();
      setVendor((data as Vendor | null) ?? null);
    }
  }, [r.id, r.buy_vendor_id]);
  useEffect(() => { load(); }, [load, r.updated_at]);

  const mine = r.requester_id === profile?.id;
  const approved = r.status === "da_duyet" || r.status === "hoan_tat";
  const open = approved && (r.po_state === "cho_giao" || r.po_state === "dang_giao");
  const isReceiver = r.po_receiver_id === profile?.id;
  const late = open && !!r.po_deliver_on && r.po_deliver_on < todayVN();
  const recvById = useMemo(() => Object.fromEntries(recv.map((x) => [x.line_id, x])), [recv]);
  const sub = lines.reduce((s, l) => s + Number(l.amount ?? 0), 0);
  const paid = pays.filter((x) => x.status === "da_duyet" || x.status === "hoan_tat").reduce((a, x) => a + Number(x.amount), 0);
  const pending = pays.filter((x) => x.status === "cho_duyet").reduce((a, x) => a + Number(x.amount), 0);
  const receiverName = allPeople.find((p) => p.id === r.po_receiver_id);
  const receivers = allPeople.filter((p) => p.is_active && p.id !== r.requester_id && p.role !== "khach_hang" && p.role !== "cong_tac_vien")
    .map((p) => [p.id, p.role === "nha_thau" ? `${p.full_name} · ${ROLE_LABEL.nha_thau}` : p.full_name] as const);

  async function act(fn: "po_set_receiver" | "po_close") {
    setBusy(true);
    const { error } = fn === "po_set_receiver"
      ? await supabase.rpc("po_set_receiver", { p_order: r.id, p_receiver: who })
      : await supabase.rpc("po_close", { p_order: r.id, p_note: why });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast(fn === "po_close" ? "Đã đóng đơn." : "Đã đổi người nhận.");
    setSheet(null); onChanged();
  }

  return (
    <>
      <dl className="card kv">
        <dt>Nhà cung cấp</dt><dd>{vendor?.name ?? r.payee ?? "—"}{vendor?.tax_code ? ` · MST ${vendor.tax_code}` : ""}{vendor?.phone ? ` · ${vendor.phone}` : ""}</dd>
        {r.bank_info ? (<><dt>Tài khoản NCC</dt><dd>{r.bank_info}</dd></>) : null}
        <dt>Nơi giao</dt><dd>{place}{r.po_address ? ` · ${r.po_address}` : ""}</dd>
        <dt>Người nhận</dt><dd>{receiverName?.full_name ?? "—"}{receiverName?.role === "nha_thau" ? ` (${ROLE_LABEL.nha_thau})` : ""}</dd>
        <dt>Hẹn giao</dt><dd className="num">{r.po_deliver_on ? ddmmyyyy(r.po_deliver_on) : "Chưa hẹn"}{late ? <b className="err-text"> · quá hạn</b> : null}{r.po_received_on ? ` · nhận đủ ${ddmmyyyy(r.po_received_on)}` : ""}</dd>
        {r.po_terms ? (<><dt>Thanh toán</dt><dd>{r.po_terms}</dd></>) : null}
        <dt>Tiền hàng</dt><dd className="num">{vnd(sub)}{r.po_vat_rate != null ? ` + VAT ${r.po_vat_rate}% = ${vnd(r.amount)}` : " (giá đã gồm VAT)"}</dd>
        {approved && r.po_state ? (<><dt>Giao hàng</dt><dd><b>{PO_STATE_LABEL[r.po_state as PoState]}</b>{r.po_close_note ? ` · ${r.po_close_note}` : ""}</dd></>) : null}
      </dl>

      <div className="section-title">Đề nghị mua hàng trong đơn</div>
      <div className="card">
        {links.length ? links.map((x) => (
          <div key={x.id} className="list-row">
            <div className="grow">
              <div className="name">{x.can_open ? <Link to={`/van-phong/${x.id}`}>{x.doc_no ?? "MH"}</Link> : x.doc_no ?? "MH"} · {x.reason ?? ""}</div>
              <div className="sub">{x.requester_name ?? "?"}{x.amount != null ? ` · dự kiến ${vnd(x.amount)}` : ""}</div>
            </div>
          </div>
        )) : <p className="muted" style={{ margin: 12 }}>Không có đề nghị nào.</p>}
      </div>

      <div className="section-title">Hàng đặt</div>
      <div className="dt-wrap">
        <table className="dt">
          <thead><tr><th>#</th><th>Tên hàng</th><th>Quy cách</th><th>ĐVT</th><th className="r">SL</th><th className="r">Đơn giá</th><th className="r">Thành tiền</th>{approved ? <th className="r">Đã nhận đạt</th> : null}<th>Khác đề nghị</th></tr></thead>
          <tbody>
            {lines.map((l) => {
              const d = poLineDiff({ src_line_id: l.src_line_id ?? null, item_name: l.item_name, spec: l.spec, quantity: Number(l.quantity) }, l.src_line_id ? src[l.src_line_id] : undefined);
              const rv = recvById[l.id];
              return (
                <tr key={l.id}>
                  <td className="num">{l.line_no}</td><td>{l.item_name}</td><td>{l.spec}</td><td>{l.unit}</td>
                  <td className="r num">{num(l.quantity)}</td><td className="r num">{fmt(Number(l.unit_price))}</td><td className="r num">{fmt(Number(l.amount))}</td>
                  {approved ? <td className="r num">{rv ? num(rv.received) : "0"}{rv && Number(rv.bad) ? <b className="err-text"> ({num(rv.bad)} lỗi)</b> : null}</td> : null}
                  <td>{d ? <span className="tag st-late">{d}</span> : null}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <FileGallery owner={{ kind: "dinh_kem_de_nghi", requestId: r.id }} title="Tệp đính kèm (báo giá, hoá đơn, ảnh nhận hàng)"
        hint="Ảnh hoặc PDF, tối đa 10 MB mỗi tệp." canUpload={mine || isManager} canDelete={mine || isManager} />

      {receipts.length ? (
        <>
          <div className="section-title">Các lần nhận hàng</div>
          <div className="card stack" style={{ padding: 12, gap: 8 }}>
            {receipts.map((x) => (
              <div key={x.id} className="small">
                <b>{ddmmyyyy(x.received_on)}</b> · {x.by_name ?? "?"}{x.note ? ` · ${x.note}` : ""}
                <ul className="plain-list" style={{ margin: "2px 0 0" }}>
                  {x.lines.map((y) => <li key={y.line_id}>{y.item_name}: {num(y.qty)} {y.unit ?? ""}{y.bad_note ? <b className="err-text"> · không đạt: {y.bad_note}</b> : null}</li>)}
                </ul>
              </div>
            ))}
          </div>
        </>
      ) : null}

      {approved ? (
        <>
          <div className="section-title">Thanh toán theo đơn này</div>
          <div className="card stack" style={{ gap: 8 }}>
            <p className="num" style={{ margin: 0 }}>Giá trị đơn <b>{vnd(r.amount)}</b> · đã nhận đạt <b>{vnd(received)}</b> · đã duyệt chi <b>{vnd(paid)}</b>{pending ? <> · chờ duyệt <b>{vnd(pending)}</b></> : null} · còn phải trả <b className={Number(r.amount) - paid - pending < 0 ? "err-text" : ""}>{vnd(Number(r.amount) - paid - pending)}</b></p>
            {pays.length ? (
              <ul className="plain-list">
                {pays.map((x) => (
                  <li key={x.id}>
                    {x.can_open ? <Link to={`/van-phong/${x.id}`}>Thanh toán {x.doc_no ?? ""}</Link> : <span>Thanh toán {x.doc_no ?? ""}</span>}
                    <span className="muted"> · {x.requester_name ?? "?"} · </span><b className="num">{vnd(x.amount)}</b>
                    <span className="muted"> · {statusLabel({ kind: "thanh_toan", status: x.status as ReqStatus })}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="muted" style={{ margin: 0 }}>Chưa có đề nghị thanh toán nào theo đơn này.</p>}
            <Link className="btn secondary sm" style={{ justifySelf: "start" }} to={`/van-phong/moi/thanh_toan?mh=${r.id}`}>Lập đề nghị thanh toán theo đơn này</Link>
          </div>
        </>
      ) : null}

      {approved ? (
        <div className="row" style={{ gap: 8 }}>
          <Link className="btn secondary" to={`/van-phong/${r.id}/in-don`}>In đơn gửi NCC</Link>
          {open && (isReceiver || isManager) ? <Link className="btn" to={`/nhan-hang/${r.id}`}>Nhận hàng</Link> : null}
          {open && (mine || isManager) ? <button type="button" className="btn ghost" onClick={() => { setWho(r.po_receiver_id ?? ""); setSheet("nguoi_nhan"); }}>Đổi người nhận</button> : null}
          {open && (mine || isManager) ? <button type="button" className="btn ghost" style={{ color: "var(--danger)" }} onClick={() => { setWhy(""); setSheet("dong"); }}>Đóng đơn</button> : null}
        </div>
      ) : null}

      <Sheet open={sheet === "nguoi_nhan"} onClose={() => setSheet(null)} title="Đổi người nhận hàng">
        <div className="stack">
          <label className="field"><span>Người nhận</span>
            <Combo id="po-who" value={who} options={receivers} onChange={setWho} label="Người nhận" /></label>
          <button className="btn block" disabled={busy || !who || who === r.po_receiver_id} onClick={() => void act("po_set_receiver")}>Lưu</button>
        </div>
      </Sheet>
      <Sheet open={sheet === "dong"} onClose={() => setSheet(null)} title="Đóng đơn mua hàng">
        <div className="stack">
          <p className="muted small" style={{ margin: 0 }}>Dùng khi nhà cung cấp không giao tiếp. Phần chưa giao không còn tính là phải trả. Đề nghị trong đơn có thể gom vào đơn mới.</p>
          <label className="field"><span>Lý do đóng đơn</span>
            <input className="input" maxLength={500} value={why} onChange={(e) => setWhy(e.target.value)} placeholder="VD: NCC hết hàng, đã mua chỗ khác" /></label>
          <button className="btn block" style={{ background: "var(--danger)" }} disabled={busy || why.trim().length < 5} onClick={() => void act("po_close")}>Đóng đơn</button>
        </div>
      </Sheet>
    </>
  );
}

/** Trên đề nghị mua hàng đã duyệt: đơn mua hàng chứa đề nghị này, nút lập đơn cho người mua hàng */
export function BuyOrders({ r }: { r: Req }) {
  const { myStaff, isManager } = useSession();
  const [orders, setOrders] = useState<PoLink[] | null>(null);
  const [canCreate, setCanCreate] = useState(false);
  useEffect(() => {
    Promise.all([supabase.rpc("po_links", { p_id: r.id }), supabase.rpc("po_can_create")]).then(([lk, cc]) => {
      setOrders((lk.data ?? []) as PoLink[]); setCanCreate(cc.data === true);
    });
  }, [r.id, r.updated_at]);
  const approved = r.status === "da_duyet" || r.status === "hoan_tat";
  if (!approved || orders === null) return null;
  const active = orders.filter((o) => !["tu_choi", "da_huy"].includes(o.status) && o.po_state !== "da_dong");
  const buyer = isManager || myStaff?.duty === "mua_hang" || canCreate;
  return (
    <>
      <div className="section-title">Đơn mua hàng</div>
      <div className="card stack" style={{ gap: 8 }}>
        {orders.length ? (
          <ul className="plain-list">
            {orders.map((o) => (
              <li key={o.id}>
                {o.can_open ? <Link to={`/van-phong/${o.id}`}>{o.doc_no ?? "Đơn mua hàng"}</Link> : <span>{o.doc_no ?? "Đơn mua hàng"}</span>}
                <span className="muted"> · {o.requester_name ?? "?"} · {statusLabel({ kind: "don_mua_hang", status: o.status as ReqStatus, po_state: o.po_state as PoState | null })}</span>
                {o.amount != null ? <b className="num"> · {vnd(o.amount)}</b> : null}
              </li>
            ))}
          </ul>
        ) : <p className="muted" style={{ margin: 0 }}>Chưa đặt hàng. Nhân viên mua hàng sẽ lập đơn mua hàng từ đề nghị này.</p>}
        {!active.length && buyer && canCreate ? (
          <Link className="btn sm" style={{ justifySelf: "start" }} to={`/van-phong/don-mua-hang/moi?mh=${r.id}`}>Lập đơn mua hàng</Link>
        ) : null}
      </div>
    </>
  );
}
