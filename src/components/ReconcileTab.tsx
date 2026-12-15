import { useEffect, useRef, useState } from "react";
import { exportDomTable } from "../lib/xlsx";
import XlsxBtn from "./XlsxBtn";
import { supabase } from "../lib/supabase";
import { paidViaLabel, vnd } from "../lib/money";
import { Empty } from "./ui";

/* Đối soát: các khoản thu khách mà nhân viên tự bấm "Đã nhận" (không phải ngân hàng tự khớp),
   gồm phiếu thu khách và hoá đơn tháng ghi nhận tay (chuyển khoản / tiền mặt, SQL 137).
   Kế toán so với sổ quỹ / sao kê. Khoản con tách từ phiếu nhận phòng không lặp lại ở đây. */
type Row = {
  id: string; kind: string; amount: number; pay_code: string; confirmed_at: string; note: string | null; paid_via: string | null;
  buildings: { code: string } | null; rooms: { code: string } | null; confirmer: { full_name: string } | null;
};
type InvRow = {
  id: string; amount: number; pay_code: string; collected_at: string; paid_via: string | null; period: string;
  buildings: { code: string } | null; contracts: { rooms: { code: string } | null } | null; collector: { full_name: string } | null;
};
const KIND: Record<string, string> = { hoa_don: "Hoá đơn tháng", nhan_phong: "Nhận phòng", tien_coc: "Tiền cọc", tien_phong: "Tiền phòng", dien: "Điện", nuoc: "Nước", phi_dich_vu: "Dịch vụ", phieu_thu: "Phiếu thu" };
const dt = (s: string) => new Date(s).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

export default function ReconcileTab({ from, to }: { from: string; to: string }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tbl = useRef<HTMLTableElement>(null);
  useEffect(() => {
    setRows(null); setErr(null);
    Promise.all([
      supabase.from("customer_bills")
        .select("id,kind,amount,pay_code,confirmed_at,note,paid_via,buildings(code),rooms(code),confirmer:confirmed_by(full_name)")
        .eq("status", "da_thanh_toan").not("confirmed_by", "is", null).is("parent_id", null).is("txn_ref", null)
        .gte("confirmed_at", `${from}T00:00:00+07:00`).lte("confirmed_at", `${to}T23:59:59+07:00`),
      supabase.from("invoices")
        .select("id,amount,pay_code,collected_at,paid_via,period,buildings(code),contracts(rooms(code)),collector:collected_by(full_name)")
        .eq("status", "da_thu").in("paid_via", ["ck_tay", "tien_mat", "thu_cong"]).gte("collected_at", from).lte("collected_at", to),
    ]).then(([b, i]) => {
      if (b.error || i.error) { setErr((b.error ?? i.error)!.message); return; }
      const inv = ((i.data ?? []) as unknown as InvRow[]).map((x): Row => ({
        id: x.id, kind: "hoa_don", amount: x.amount, pay_code: x.pay_code, confirmed_at: `${x.collected_at}T12:00:00+07:00`, note: null, paid_via: x.paid_via,
        buildings: x.buildings, rooms: x.contracts?.rooms ?? null, confirmer: x.collector,
      }));
      setRows([...((b.data ?? []) as unknown as Row[]), ...inv].sort((p, q) => q.confirmed_at.localeCompare(p.confirmed_at)));
    });
  }, [from, to]);
  if (err) return <div className="error-box" role="alert">Không tải được danh sách đối soát. {err}</div>;
  if (!rows) return <div className="loading">Đang tải…</div>;
  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  return (
    <section className="stack">
      <p className="muted small" style={{ margin: 0 }}>Khoản thu nhân viên tự xác nhận "Đã nhận": tiền mặt đối chiếu sổ quỹ, chuyển khoản đối chiếu sao kê ngân hàng.</p>
      {rows.length ? <p className="small" style={{ margin: 0 }}>Tiền mặt: <b className="num">{vnd(rows.filter((r) => r.paid_via === "tien_mat").reduce((s, r) => s + Number(r.amount), 0))}</b> · Chuyển khoản xác nhận tay: <b className="num">{vnd(rows.filter((r) => r.paid_via === "ck_tay").reduce((s, r) => s + Number(r.amount), 0))}</b></p> : null}
      {!rows.length ? <Empty title="Không có khoản tự xác nhận trong khoảng ngày này" /> : (
        <div className="biz-scroll">
          <XlsxBtn onClick={() => tbl.current ? exportDomTable(tbl.current, `Doi-soat_${from}_${to}.xlsx`, { sheet: "Đối soát", title: "ĐỐI SOÁT KHOẢN THU TỰ XÁC NHẬN", sub: `Từ ${from.split("-").reverse().join("/")} đến ${to.split("-").reverse().join("/")}` }) : undefined} />
          <table className="biz-table" ref={tbl}>
            <thead><tr><th scope="col">Lúc xác nhận</th><th scope="col">Toà · phòng</th><th scope="col">Loại</th><th scope="col">Hình thức</th><th scope="col">Mã</th><th scope="col">Người xác nhận</th><th scope="col">Số tiền</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.kind === "hoa_don" ? dt(r.confirmed_at).slice(0, 10) : dt(r.confirmed_at)}</td>
                  <td>{r.buildings?.code ?? "–"}{r.rooms?.code ? ` · ${r.rooms.code}` : ""}</td>
                  <td>{KIND[r.kind] ?? r.kind}</td>
                  <td>{r.paid_via ? paidViaLabel(r.paid_via) : "Không rõ"}</td>
                  <td className="mono">{r.pay_code}</td>
                  <td>{r.confirmer?.full_name ?? "–"}</td>
                  <td className="num">{vnd(Number(r.amount))}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><th scope="row" colSpan={6}>Cộng {rows.length} khoản</th><td className="num">{vnd(total)}</td></tr></tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
