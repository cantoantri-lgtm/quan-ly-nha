import { useEffect, useMemo, useState } from "react";
import { supabase, friendlyError } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmmyyyy, todayVN } from "../lib/dates";
import { paidViaLabel, paidViaShort, vnd } from "../lib/money";
import { Empty, TopBar } from "../components/ui";
import { InvoiceLines, type InvLine } from "./Invoices";
import { downloadVatTemplate } from "../lib/vatTemplate";
import "../table.css";

type Row = {
  invoice_id: string; collected_at: string; building_code: string; room_code: string; tenant_name: string; phone: string | null;
  id_number: string | null; id_address: string | null; amount: number; content: string; paid_via: string | null;
  collected_by_name: string | null; contract_code: string | null;
  lines: InvLine[] | null; vat_amount: number | null; txn_ref: string | null;
  period: string | null; building_address: string | null; id_type: string | null;
};

/** Danh sách khoản thu tiền thuê trong ngày để xuất hoá đơn GTGT (chỉ Quản lý / Kế toán) */
export default function VatDaily() {
  const { toast } = useSession();
  const [day, setDay] = useState(todayVN());
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rate, setRate] = useState("10%");
  const [inclusive, setInclusive] = useState(true);

  useEffect(() => {
    setRows(null); setErr(null);
    supabase.rpc("vat_daily_report", { p_date: day }).then(({ data, error }) => {
      if (error) setErr(friendlyError(error)); else setRows((data as Row[]) ?? []);
    });
  }, [day]);

  const total = useMemo(() => (rows ?? []).reduce((n, r) => n + Number(r.amount), 0), [rows]);
  const missing = useMemo(() => (rows ?? []).filter((r) => !r.id_number || !r.id_address).length, [rows]);

  async function save(wb: { xlsx: { writeBuffer: () => Promise<ArrayBuffer> } }, name: string) {
    const buf = await wb.xlsx.writeBuffer();
    const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  /** File nhập vào MISA meInvoice: mỗi khoản thu = một hoá đơn một dòng hàng. MISA cho ghép cột khi nhập nên tên cột không cần trùng tuyệt đối. */
  async function downloadMisa() {
    if (!rows?.length) return;
    setBusy(true);
    try {
      const { Workbook } = await import("exceljs");
      const wb = new Workbook();
      const ws = wb.addWorksheet("MISA");
      const pct = rate.endsWith("%") ? Number(rate.replace("%", "")) / 100 : 0;
      ws.columns = [
        { header: "Số thứ tự", width: 10 }, { header: "Ngày hóa đơn", width: 14, style: { numFmt: "dd/mm/yyyy" } },
        { header: "Họ tên người mua", width: 26 }, { header: "Số CCCD / Hộ chiếu / MST người mua", width: 26, style: { numFmt: "@" } },
        { header: "Địa chỉ người mua", width: 44 }, { header: "Số điện thoại", width: 15, style: { numFmt: "@" } },
        { header: "Hình thức thanh toán", width: 18 }, { header: "Tên hàng hóa, dịch vụ", width: 40 }, { header: "Đơn vị tính", width: 12 },
        { header: "Số lượng", width: 10 }, { header: "Đơn giá", width: 16, style: { numFmt: "#,##0" } },
        { header: "Thành tiền (chưa thuế)", width: 18, style: { numFmt: "#,##0" } }, { header: "Thuế suất", width: 10 },
        { header: "Tiền thuế", width: 14, style: { numFmt: "#,##0" } }, { header: "Tổng tiền thanh toán", width: 18, style: { numFmt: "#,##0" } },
      ];
      const UNIT: Record<string, string> = { phong: "Tháng", dien: "kWh", nuoc: "Người", dich_vu: "Tháng", xe: "Xe" };
      rows.forEach((r, i) => {
        const [yy, mm, dd] = r.collected_at.split("-").map(Number);
        const day0 = new Date(Date.UTC(yy, mm - 1, dd));
        const base = [i + 1, day0, r.tenant_name, r.id_number ?? "", r.id_address ?? "", r.phone ?? "", paidViaShort(r.paid_via)];
        if (r.lines?.length) {
          // Hoá đơn nhiều dòng: mỗi khoản một dòng hàng, thuế suất riêng (phòng 10%; điện, nước, dịch vụ, gửi xe 8%)
          r.lines.forEach((l) => ws.addRow([...base, l.detail ? `${l.label} (${l.detail})` : l.label, UNIT[l.k] ?? "Lần", 1,
            Number(l.pre), Number(l.pre), `${l.rate}%`, Number(l.vat), Number(l.amount)]));
          return;
        }
        const pay = Number(r.amount);
        const net = inclusive ? Math.round(pay / (1 + pct)) : pay;
        const tax = inclusive ? pay - net : Math.round(pay * pct);
        const [y, m, d] = r.collected_at.split("-").map(Number);
        ws.addRow([i + 1, new Date(Date.UTC(y, m - 1, d)), r.tenant_name, r.id_number ?? "", r.id_address ?? "", r.phone ?? "",
          paidViaShort(r.paid_via), r.content, "Tháng", 1, net, net, rate, tax, net + tax]);
      });
      ws.getRow(1).font = { bold: true };
      ws.views = [{ state: "frozen", ySplit: 1 }];
      await save(wb, `misa-meinvoice-${day}.xlsx`);
    } catch { toast("Không tạo được file Excel. Thử lại sau."); }
    setBusy(false);
  }

  /** File mẫu danh sách hoá đơn để nhập vào phần mềm (giữ nguyên tiêu đề của file mẫu) */
  async function downloadTemplate() {
    if (!rows?.length) return;
    setBusy(true);
    try { await downloadVatTemplate(rows, rate, inclusive, `danh-sach-hoa-don-${day}.xlsx`); }
    catch { toast("Không tạo được file Excel. Thử lại sau."); }
    setBusy(false);
  }

  async function download() {
    if (!rows?.length) return;
    setBusy(true);
    try {
      const { Workbook } = await import("exceljs");
      const wb = new Workbook();
      const ws = wb.addWorksheet("Hoá đơn GTGT");
      ws.columns = [
        { header: "STT", width: 6 }, { header: "Họ tên khách", width: 26 }, { header: "Số CCCD / Hộ chiếu", width: 18, style: { numFmt: "@" } },
        { header: "Địa chỉ trên CCCD / hộ chiếu", width: 44 }, { header: "Số điện thoại", width: 15, style: { numFmt: "@" } },
        { header: "Toà", width: 10 }, { header: "Phòng", width: 9 }, { header: "Nội dung", width: 40 },
        { header: "Số tiền (VNĐ)", width: 16, style: { numFmt: "#,##0" } }, { header: "Hình thức", width: 14 }, { header: "Mã giao dịch", width: 20, style: { numFmt: "@" } }, { header: "Người ghi nhận", width: 20 },
      ];
      rows.forEach((r, i) => ws.addRow([
        i + 1, r.tenant_name, r.id_number ?? "", r.id_address ?? "", r.phone ?? "", r.building_code, r.room_code, r.content,
        Number(r.amount), r.paid_via === "chuyen_khoan" ? "Chuyển khoản" : `Nhân viên ghi nhận · ${paidViaLabel(r.paid_via).toLowerCase()}`, r.txn_ref ?? "", r.collected_by_name ?? "",
      ]));
      const t = ws.addRow(["", "TỔNG", "", "", "", "", "", "", total]); t.font = { bold: true };
      ws.getRow(1).font = { bold: true };
      ws.views = [{ state: "frozen", ySplit: 1 }];
      await save(wb, `hoa-don-gtgt-${day}.xlsx`);
    } catch { toast("Không tạo được file Excel. Thử lại sau."); }
    setBusy(false);
  }

  return (
    <>
      <TopBar title="Hoá đơn GTGT trong ngày" />
      <main className="main stack">
        <div className="card" style={{ padding: 14, display: "grid", gap: 10 }}>
          <label className="field"><span>Ngày thu tiền</span>
            <input id="vat-day" className="input" type="date" value={day} max={todayVN()} onChange={(e) => e.target.value && setDay(e.target.value)} /></label>
          {rows ? <div><b className="num" style={{ fontSize: 22 }}>{rows.length}</b> khoản · tổng <b className="num">{vnd(total)}</b></div> : null}
          {missing ? <p className="small" style={{ margin: 0, color: "var(--today)" }}>{missing} khách thiếu số CCCD / hộ chiếu hoặc địa chỉ — bổ sung ở hồ sơ khách trước khi xuất hoá đơn.</p> : null}
          <div className="row" style={{ alignItems: "flex-end" }}>
            <label className="field" style={{ flex: "1 1 120px" }}><span>Thuế suất cho hoá đơn cũ chỉ có tiền phòng</span>
              <select id="vat-rate" className="input" value={rate} onChange={(e) => setRate(e.target.value)}>
                {["10%", "8%", "5%", "0%", "KCT"].map((x) => <option key={x} value={x}>{x === "KCT" ? "KCT (không chịu thuế)" : x}</option>)}
              </select></label>
            <label className="field" style={{ flex: "1 1 160px", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={inclusive} onChange={(e) => setInclusive(e.target.checked)} /><span>Số tiền thu đã gồm VAT</span></label>
          </div>
          <button className="btn" disabled={!rows?.length || busy} onClick={downloadTemplate}>{busy ? "Đang tạo file…" : "Tải file mẫu xuất hoá đơn"}</button>
          <button className="btn secondary" disabled={!rows?.length || busy} onClick={downloadMisa}>Tải file nhập MISA meInvoice</button>
          <button className="btn secondary" disabled={!rows?.length || busy} onClick={download}>Tải Excel đầy đủ thông tin</button>
        </div>
        {err ? <div className="error-box" role="alert">{err}</div> : null}
        {!rows && !err ? <div className="loading">Đang tải…</div> : null}
        {rows && !rows.length ? <Empty title={`Chưa có khoản thu nào ngày ${ddmmyyyy(day)}`}>Khoản thu hiện hiện ra khi nhân viên bấm "Đánh dấu đã thu" ở mục Hoá đơn của toà.</Empty> : null}
        {rows?.length ? (
          <section className="card dt-wrap">
            <table className="dt">
              <thead><tr><th>Khách</th><th>CCCD / HC</th><th>Địa chỉ</th><th>SĐT</th><th>Phòng</th><th className="r">Số tiền</th><th>Nội dung</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.invoice_id}>
                    <td><b>{r.tenant_name}</b></td>
                    <td className="num">{r.id_number ?? <span className="muted">Thiếu</span>}</td>
                    <td>{r.id_address ?? <span className="muted">Thiếu</span>}</td>
                    <td className="num">{r.phone ?? ""}</td>
                    <td>{r.building_code} · {r.room_code}</td>
                    <td className="r num">{vnd(Number(r.amount))}{r.txn_ref ? <div className="t2">GD {r.txn_ref}</div> : null}</td>
                    <td>{r.lines?.length ? <InvoiceLines lines={r.lines} /> : r.content}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}
      </main>
    </>
  );
}
