import { useEffect, useMemo, useState } from "react";
import { supabase, friendlyError } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmmyyyy, todayVN } from "../lib/dates";
import { paidViaLabel, vnd } from "../lib/money";
import { saveWorkbook } from "../lib/xlsx";
import { downloadVatTemplate, VAT_GROUP_NAME } from "../lib/vatTemplate";
import { FIX_KS, FIX_TITLE, splitInvoice } from "../lib/invoiceSplit";
import { Combo, Empty, TopBar } from "../components/ui";
import { InvoiceLines, type InvLine } from "./Invoices";
import "../table.css";

type Row = {
  invoice_id: string; collected_at: string; building_id: string; building_code: string; building_address: string | null; room_code: string;
  tenant_name: string; phone: string | null; id_number: string | null; id_type: string | null; id_address: string | null;
  amount: number; content: string; paid_via: string | null; collected_by_name: string | null; contract_code: string | null;
  lines: InvLine[] | null; vat_amount: number | null; txn_ref: string | null; period: string | null;
  sale_id: string | null; sale_name: string | null;
};

const ALL = "all";
const NO_SALE = "none";

/** Danh sách khoản thu tiền thuê để xuất hoá đơn GTGT (Quản lý / Kế toán): lọc theo khoảng ngày thu, toà, sale phụ trách toà */
export default function VatDaily() {
  const { toast } = useSession();
  const [from, setFrom] = useState(todayVN());
  const [to, setTo] = useState(todayVN());
  const [bid, setBid] = useState<string>(ALL);
  const [sid, setSid] = useState<string>(ALL);
  const [all, setAll] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setAll(null); setErr(null);
    if (to < from) { setErr("Ngày kết thúc phải sau ngày bắt đầu."); return; }
    supabase.rpc("vat_invoice_report", { p_from: from, p_to: to }).then(({ data, error }) => {
      if (error) setErr(friendlyError(error)); else setAll((data as Row[]) ?? []);
    });
  }, [from, to]);

  const buildingOpts = useMemo(() => {
    const m = new Map<string, string>();
    (all ?? []).forEach((r) => m.set(r.building_id, r.building_code));
    return [[ALL, "Tất cả toà"] as const, ...[...m].sort((a, b) => a[1].localeCompare(b[1], "vi")).map(([k, v]) => [k, v] as const)];
  }, [all]);
  const saleOpts = useMemo(() => {
    const m = new Map<string, string>();
    let none = false;
    (all ?? []).forEach((r) => { if (r.sale_id) m.set(r.sale_id, r.sale_name ?? ""); else none = true; });
    return [[ALL, "Tất cả sale"] as const, ...[...m].sort((a, b) => a[1].localeCompare(b[1], "vi")).map(([k, v]) => [k, v] as const),
      ...(none ? [[NO_SALE, "Toà chưa có sale"] as const] : [])];
  }, [all]);

  const rows = useMemo(() => (all ?? []).filter((r) =>
    (bid === ALL || r.building_id === bid) && (sid === ALL || (sid === NO_SALE ? !r.sale_id : r.sale_id === sid))), [all, bid, sid]);
  const total = useMemo(() => rows.reduce((n, r) => n + Number(r.amount), 0), [rows]);
  const missing = useMemo(() => rows.filter((r) => !r.id_number || !r.id_address).length, [rows]);
  const tag = from === to ? from : `${from}_${to}`;

  /** File nhập MISA meInvoice: điền vào file mẫu, giữ nguyên đủ cột và tên cột */
  async function downloadMisa() {
    if (!rows.length) return;
    setBusy(true);
    try { await downloadVatTemplate(rows, `misa-meinvoice-${tag}.xlsx`); }
    catch { toast("Không tạo được file Excel. Thử lại sau."); }
    setBusy(false);
  }

  async function download() {
    if (!rows.length) return;
    setBusy(true);
    try {
      const { Workbook } = await import("exceljs");
      const wb = new Workbook();
      const ws = wb.addWorksheet("Hoá đơn GTGT");
      ws.columns = [
        { header: "STT", width: 6 }, { header: "Ngày thu", width: 12 }, { header: "Họ tên khách", width: 26 },
        { header: "Số CCCD / Hộ chiếu", width: 18, style: { numFmt: "@" } }, { header: "Địa chỉ trên CCCD / hộ chiếu", width: 44 },
        { header: "Số điện thoại", width: 15, style: { numFmt: "@" } }, { header: "Toà", width: 10 }, { header: "Phòng", width: 9 },
        { header: "Sale phụ trách", width: 20 },
        ...FIX_KS.map((k) => ({ header: FIX_TITLE[k], width: 15, style: { numFmt: "#,##0" } })),
        { header: VAT_GROUP_NAME.luu_tru, width: 17, style: { numFmt: "#,##0" } }, { header: "Số tiền (VNĐ)", width: 16, style: { numFmt: "#,##0" } },
        { header: "Hình thức", width: 14 }, { header: "Mã giao dịch", width: 20, style: { numFmt: "@" } }, { header: "Người ghi nhận", width: 20 },
      ];
      // Số tiền (đã gồm thuế) theo từng khoản: phòng, điện, nước, xe, dịch vụ khác, thu khác (đã trừ điều chỉnh); đơn lưu trú để cột riêng
      const sums = Object.fromEntries([...FIX_KS, "luu_tru"].map((k) => [k, 0])) as Record<string, number>;
      rows.forEach((r, i) => {
        const stay = r.lines?.some((l) => l.k === "luu_tru");
        const sp = stay ? null : splitInvoice(r.lines, Number(r.amount));
        const vals = FIX_KS.map((k) => (sp ? sp[k].a : 0));
        const lt = stay ? Number(r.amount) : 0;
        FIX_KS.forEach((k, j) => { sums[k] += vals[j]; }); sums.luu_tru += lt;
        ws.addRow([
          i + 1, ddmmyyyy(r.collected_at), r.tenant_name, r.id_number ?? "", r.id_address ?? "", r.phone ?? "", r.building_code, r.room_code,
          r.sale_name ?? "", ...vals.map((v) => v || null), lt || null, Number(r.amount),
          r.paid_via === "chuyen_khoan" ? "Chuyển khoản" : `Nhân viên ghi nhận · ${paidViaLabel(r.paid_via).toLowerCase()}`, r.txn_ref ?? "", r.collected_by_name ?? "",
        ]);
      });
      const t = ws.addRow(["", "", "TỔNG", "", "", "", "", "", "", ...FIX_KS.map((k) => sums[k]), sums.luu_tru, total]); t.font = { bold: true };
      ws.getRow(1).font = { bold: true };
      ws.views = [{ state: "frozen", ySplit: 1 }];
      await saveWorkbook(wb, `hoa-don-gtgt-${tag}.xlsx`);
    } catch { toast("Không tạo được file Excel. Thử lại sau."); }
    setBusy(false);
  }

  return (
    <>
      <TopBar title="Hoá đơn GTGT" />
      <main className="main stack">
        <div className="card" style={{ padding: 14, display: "grid", gap: 10 }}>
          <div className="row">
            <label className="field" style={{ flex: "1 1 140px" }}><span>Từ ngày thu</span>
              <input id="vat-from" className="input" type="date" value={from} max={todayVN()} onChange={(e) => e.target.value && setFrom(e.target.value)} /></label>
            <label className="field" style={{ flex: "1 1 140px" }}><span>Đến ngày</span>
              <input id="vat-to" className="input" type="date" value={to} min={from} max={todayVN()} onChange={(e) => e.target.value && setTo(e.target.value)} /></label>
          </div>
          <div className="row">
            <label className="field" style={{ flex: "1 1 140px" }}><span>Toà nhà</span>
              <Combo id="vat-toa" value={bid} options={buildingOpts} onChange={setBid} label="Toà nhà" /></label>
            <label className="field" style={{ flex: "1 1 140px" }}><span>Sale phụ trách</span>
              <Combo id="vat-sale" value={sid} options={saleOpts} onChange={setSid} label="Sale phụ trách" /></label>
          </div>
          {all ? <div><b className="num" style={{ fontSize: 22 }}>{rows.length}</b> khoản · tổng <b className="num">{vnd(total)}</b></div> : null}
          {missing ? <p className="small" style={{ margin: 0, color: "var(--today)" }}>{missing} khách thiếu số CCCD / hộ chiếu hoặc địa chỉ — bổ sung ở hồ sơ khách trước khi xuất hoá đơn.</p> : null}
          <button className="btn" disabled={!rows.length || busy} onClick={downloadMisa}>{busy ? "Đang tạo file…" : "Tải file nhập MISA meInvoice"}</button>
          <button className="btn secondary" disabled={!rows.length || busy} onClick={download}>Tải Excel đầy đủ thông tin</button>
        </div>
        {err ? <div className="error-box" role="alert">{err}</div> : null}
        {!all && !err ? <div className="loading">Đang tải…</div> : null}
        {all && !rows.length ? <Empty title={from === to ? `Chưa có khoản thu nào ngày ${ddmmyyyy(from)}` : `Chưa có khoản thu nào từ ${ddmmyyyy(from)} đến ${ddmmyyyy(to)}`}>Khoản thu hiện ra khi nhân viên bấm "Đánh dấu đã thu" ở mục Hoá đơn của toà, hoặc khi đơn khách lưu trú qua ngày đã thu tiền.</Empty> : null}
        {rows.length ? (
          <section className="card dt-wrap">
            <table className="dt">
              <thead><tr><th>Ngày thu</th><th>Khách</th><th>CCCD / HC</th><th>Địa chỉ</th><th>SĐT</th><th>Phòng</th><th className="r">Số tiền</th><th>Nội dung</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.invoice_id}>
                    <td className="num">{ddmmyyyy(r.collected_at)}</td>
                    <td><b>{r.tenant_name}</b>{r.sale_name ? <div className="t2">Sale: {r.sale_name}</div> : null}</td>
                    <td className="num">{r.id_number ?? <span className="muted">Thiếu</span>}</td>
                    <td>{r.id_address ?? <span className="muted">Thiếu</span>}</td>
                    <td className="num">{r.phone ?? ""}</td>
                    <td>{r.building_code} · {r.room_code}</td>
                    <td className="r num">{vnd(Number(r.amount))}{r.txn_ref ? <div className="t2">GD {r.txn_ref}</div> : null}</td>
                    <td>{r.lines?.length && !r.lines.some((l) => l.k === "luu_tru") ? <InvoiceLines lines={r.lines} /> : r.content}</td>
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
