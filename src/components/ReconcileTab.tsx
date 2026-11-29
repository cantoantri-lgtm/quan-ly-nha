import { useEffect, useState } from "react";
import { supabase } from "../lib/supabase";
import { vnd } from "../lib/money";
import { Empty } from "./ui";

/* Đối soát: các khoản thu khách mà nhân viên tự bấm "Đã nhận" (không phải ngân hàng tự khớp).
   Kế toán so với sổ quỹ / sao kê. Khoản con tách từ phiếu nhận phòng không lặp lại ở đây. */
type Row = {
  id: string; kind: string; amount: number; pay_code: string; confirmed_at: string; note: string | null;
  buildings: { code: string } | null; rooms: { code: string } | null; confirmer: { full_name: string } | null;
};
const KIND: Record<string, string> = { nhan_phong: "Nhận phòng", tien_coc: "Tiền cọc", tien_phong: "Tiền phòng", dien: "Điện", nuoc: "Nước", phi_dich_vu: "Dịch vụ", phieu_thu: "Phiếu thu" };
const dt = (s: string) => new Date(s).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

export default function ReconcileTab({ from, to }: { from: string; to: string }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setRows(null); setErr(null);
    supabase.from("customer_bills")
      .select("id,kind,amount,pay_code,confirmed_at,note,buildings(code),rooms(code),confirmer:confirmed_by(full_name)")
      .eq("status", "da_thanh_toan").not("confirmed_by", "is", null).is("parent_id", null)
      .gte("confirmed_at", `${from}T00:00:00+07:00`).lte("confirmed_at", `${to}T23:59:59+07:00`)
      .order("confirmed_at", { ascending: false })
      .then(({ data, error }) => { if (error) setErr(error.message); else setRows((data ?? []) as unknown as Row[]); });
  }, [from, to]);
  if (err) return <div className="error-box" role="alert">Không tải được danh sách đối soát. {err}</div>;
  if (!rows) return <div className="loading">Đang tải…</div>;
  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  return (
    <section className="stack">
      <p className="muted small" style={{ margin: 0 }}>Khoản thu nhân viên tự xác nhận "Đã nhận" (tiền mặt hoặc khách chuyển sai nội dung). Đối chiếu với sổ quỹ, sao kê ngân hàng.</p>
      {!rows.length ? <Empty title="Không có khoản tự xác nhận trong khoảng ngày này" /> : (
        <div className="biz-scroll">
          <table className="biz-table">
            <thead><tr><th scope="col">Lúc xác nhận</th><th scope="col">Toà · phòng</th><th scope="col">Loại</th><th scope="col">Mã</th><th scope="col">Người xác nhận</th><th scope="col">Số tiền</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{dt(r.confirmed_at)}</td>
                  <td>{r.buildings?.code ?? "–"}{r.rooms?.code ? ` · ${r.rooms.code}` : ""}</td>
                  <td>{KIND[r.kind] ?? r.kind}</td>
                  <td className="mono">{r.pay_code}</td>
                  <td>{r.confirmer?.full_name ?? "–"}</td>
                  <td className="num">{vnd(Number(r.amount))}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><th scope="row" colSpan={5}>Cộng {rows.length} khoản</th><td className="num">{vnd(total)}</td></tr></tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
