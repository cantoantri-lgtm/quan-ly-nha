import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmmyyyy } from "../lib/dates";
import { vnd, vndWords } from "../lib/money";
import { DUTY_LABEL, type Req, type ReqStep } from "../lib/office";
import { loadPLines, type PLine, type Vendor } from "../lib/purchase";
import { Empty, TopBar } from "../components/ui";
import "../office.css";
import "../print.css";

const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(n);

/** Bản in đơn đặt hàng gửi nhà cung cấp (SQL 183): logo Neo Nestly, NCC, nơi giao, người nhận, bảng hàng, chữ ký duyệt */
export default function PurchaseOrderPrint() {
  const { id } = useParams();
  const { allPeople } = useSession();
  const [r, setR] = useState<Req | null>(null);
  const [lines, setLines] = useState<PLine[]>([]);
  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [steps, setSteps] = useState<ReqStep[]>([]);
  const [place, setPlace] = useState("");
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    (async () => {
      const { data } = await supabase.from("requests").select("*").eq("id", id!).maybeSingle();
      const q = data as Req | null;
      if (!q || q.kind !== "don_mua_hang") { setMissing(true); return; }
      setR(q);
      const [ln, st, pl, v] = await Promise.all([
        loadPLines(q.id),
        supabase.from("request_steps").select("*").eq("request_id", q.id).order("step_no"),
        supabase.rpc("po_place", { p_order: q.id }),
        q.buy_vendor_id ? supabase.from("purchase_vendors").select("*").eq("id", q.buy_vendor_id).maybeSingle() : Promise.resolve({ data: null }),
      ]);
      setLines(ln); setSteps((st.data ?? []) as ReqStep[]); setPlace((pl.data as string) ?? ""); setVendor((v.data as Vendor | null) ?? null);
    })();
  }, [id]);

  if (missing) return <><TopBar title="Bản in" back /><main className="main"><Empty title="Không mở được đơn mua hàng" /></main></>;
  if (!r) return <><TopBar title="Bản in" back /><div className="loading">Đang tải…</div></>;
  const person = (uid: string | null | undefined) => allPeople.find((p) => p.id === uid);
  const sub = lines.reduce((s, l) => s + Number(l.amount ?? 0), 0);
  const vatAmt = r.po_vat_rate != null ? Number(r.amount) - sub : 0;
  const approvedBy = steps.filter((s) => s.status === "da_duyet");
  const receiver = person(r.po_receiver_id);

  return (
    <>
      <TopBar title="In đơn đặt hàng" back action={<button className="tb-action" onClick={() => window.print()}>In / lưu PDF</button>} />
      <main className="main main-wide">
        <article className="print-doc">
          <header className="pd-head">
            <img className="pd-logo" src="/logo-neo-nestly-ngang.png" alt="Neo Nestly" style={{ height: 44, width: "auto" }} />
            <div className="pd-title">
              <div className="pd-brand">NEO NESTLY · Serviced Apartment & Residence</div>
              <h1>ĐƠN ĐẶT HÀNG</h1>
              <div className="pd-no">Số: <b>{r.doc_no}</b>{r.doc_date ? ` · ngày ${ddmmyyyy(r.doc_date)}` : ""}</div>
              {r.status !== "da_duyet" && r.status !== "hoan_tat" ? <div className="pd-status">Chưa duyệt, không gửi nhà cung cấp</div> : null}
            </div>
          </header>

          <table className="pd-kv"><tbody>
            <tr><th>Kính gửi</th><td><b>{vendor?.name ?? r.payee}</b>{vendor?.tax_code ? ` · MST ${vendor.tax_code}` : ""}</td></tr>
            {vendor?.address ? <tr><th>Địa chỉ NCC</th><td>{vendor.address}</td></tr> : null}
            {vendor?.contact_name || vendor?.phone ? <tr><th>Người liên hệ</th><td>{[vendor?.contact_name, vendor?.phone].filter(Boolean).join(" · ")}</td></tr> : null}
            <tr><th>Nội dung</th><td>{r.reason}</td></tr>
            <tr><th>Nơi giao hàng</th><td>{place}{r.po_address ? ` · ${r.po_address}` : ""}</td></tr>
            <tr><th>Người nhận hàng</th><td>{receiver?.full_name ?? "—"}{receiver?.phone ? ` · ${receiver.phone}` : ""}</td></tr>
            <tr><th>Ngày giao hàng</th><td>{r.po_deliver_on ? ddmmyyyy(r.po_deliver_on) : "Theo thoả thuận"}</td></tr>
            {r.po_terms ? <tr><th>Điều khoản thanh toán</th><td>{r.po_terms}</td></tr> : null}
            {r.bank_info ? <tr><th>Tài khoản nhận tiền</th><td>{r.bank_info}</td></tr> : null}
          </tbody></table>

          <div className="pd-scroll"><table className="pd-grid">
            <thead><tr><th>Stt</th><th>Tên hàng, vật tư</th><th>Quy cách</th><th>ĐVT</th><th>SL</th><th>Đơn giá</th><th>Thành tiền</th><th>Ghi chú</th></tr></thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.line_no}</td><td>{l.item_name}</td><td>{l.spec}</td><td>{l.unit}</td><td className="r">{String(l.quantity).replace(".", ",")}</td>
                  <td className="r">{fmt(Number(l.unit_price))}</td><td className="r">{fmt(Number(l.amount))}</td><td>{l.note}</td>
                </tr>
              ))}
              <tr className="pd-sum"><td colSpan={6}>CỘNG TIỀN HÀNG</td><td className="r">{fmt(sub)}</td><td /></tr>
              {r.po_vat_rate != null ? <tr className="pd-sum"><td colSpan={6}>THUẾ GTGT {r.po_vat_rate}%</td><td className="r">{fmt(vatAmt)}</td><td /></tr> : null}
              <tr className="pd-sum"><td colSpan={6}>TỔNG CỘNG{r.po_vat_rate == null ? " (đã gồm VAT)" : ""}</td><td className="r">{fmt(Number(r.amount))}</td><td /></tr>
            </tbody>
          </table></div>
          <p className="pd-words">Tổng tiền: <b>{vnd(r.amount)}</b> — bằng chữ: <i>{vndWords(r.amount)}</i></p>
          <p className="small" style={{ margin: "6px 0" }}>Nhà cung cấp vui lòng giao đúng quy cách, số lượng; người nhận hàng ký xác nhận khi bàn giao. Hàng sai quy cách sẽ không được nghiệm thu.</p>

          <div className="pd-sign">
            <div><b>Người lập đơn</b><small>(ký và ghi rõ họ tên)</small><span className="who">{person(r.requester_id)?.full_name ?? ""}</span></div>
            {approvedBy.map((s) => (
              <div key={s.id}><b>{DUTY_LABEL[s.duty] ?? "Người duyệt"}</b><small>(ký và ghi rõ họ tên)</small><span className="who">{person(s.decided_by)?.full_name ?? ""}</span><span className="pd-ok">Đã phê duyệt</span></div>
            ))}
            <div><b>Nhà cung cấp xác nhận</b><small>(ký, đóng dấu)</small><span className="who" /></div>
          </div>
        </article>
      </main>
    </>
  );
}
