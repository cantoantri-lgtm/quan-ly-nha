/** Tải workbook exceljs về máy (dùng chung cho các nút "Tải Excel") */
export async function saveWorkbook(wb: { xlsx: { writeBuffer: () => Promise<ArrayBuffer> } }, name: string) {
  const buf = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Một ô khi xuất báo cáo: số tiền, tỉ lệ (0–1), số đếm hoặc chữ */
export type XCell = string | number | null | { money: number } | { pct: number };
export type XRow = { cells: XCell[]; bold?: boolean; indent?: number };

/** Đọc lại chữ đang hiện trên màn hình thành số cho Excel: "1.234.567 đ" → tiền, "45.2%" → tỉ lệ, "12" → số */
export function parseShown(text: string): XCell {
  const s = text.replace(/\u2212/g, "-").replace(/[\s\u00a0]+/g, " ").trim();
  if (!s || s === "—" || s === "–") return null;
  let m = s.match(/^(-?[\d.]+) ?đ$/);
  if (m) return { money: Number(m[1].replace(/\./g, "")) };
  m = s.match(/^(-?\d+(?:[.,]\d+)?) ?%$/);
  if (m) return { pct: Number(m[1].replace(",", ".")) / 100 };
  if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ""));
  if (/^-?\d+$/.test(s) && s.length < 12) return Number(s);
  return s;
}

/** Xuất một bảng báo cáo ra file Excel (một sheet): dòng tiêu đề, dòng kỳ, tiêu đề cột, các dòng số liệu */
export async function exportReport(file: string, opts: { sheet: string; title: string; sub?: string; head: string[]; rows: XRow[]; total?: XRow; firstWidth?: number }) {
  const { Workbook } = await import("exceljs");
  const wb = new Workbook();
  const ws = wb.addWorksheet(opts.sheet.slice(0, 31));
  ws.addRow([opts.title]).font = { bold: true, size: 14 };
  if (opts.sub) ws.addRow([opts.sub]).font = { italic: true };
  ws.addRow([]);
  const h = ws.addRow(opts.head);
  h.font = { bold: true };
  h.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EDD8" } }; c.alignment = { wrapText: true, vertical: "middle" }; });
  const headRow = h.number;
  const put = (r: XRow) => {
    const row = ws.addRow(r.cells.map((c) => (c && typeof c === "object" ? ("money" in c ? c.money : c.pct) : c)));
    r.cells.forEach((c, i) => {
      const cell = row.getCell(i + 1);
      if (c && typeof c === "object") cell.numFmt = "money" in c ? "#,##0" : "0.0%";
      else if (typeof c === "number") cell.numFmt = "#,##0";
    });
    if (r.indent) row.getCell(1).alignment = { indent: r.indent };
    if (r.bold) row.font = { bold: true };
    return row;
  };
  opts.rows.forEach(put);
  if (opts.total) { const t = put({ ...opts.total, bold: true }); t.eachCell((c) => { c.border = { top: { style: "thin" } }; }); }
  ws.getColumn(1).width = opts.firstWidth ?? 40;
  for (let i = 2; i <= opts.head.length; i++) ws.getColumn(i).width = 16;
  ws.views = [{ state: "frozen", ySplit: headRow, xSplit: 1 }];
  await saveWorkbook(wb, file);
}

/** Xuất một <table> đang hiện trên trang (bảng không mở xuống) */
export async function exportDomTable(table: HTMLTableElement, file: string, opts: { sheet: string; title: string; sub?: string }) {
  const text = (el: Element) => (el as HTMLElement).innerText ?? el.textContent ?? "";
  const row = (tr: HTMLTableRowElement): XCell[] => {
    const out: XCell[] = [];
    Array.from(tr.cells).forEach((c, i) => { out.push(i === 0 ? text(c).trim() : parseShown(text(c))); for (let k = 1; k < c.colSpan; k++) out.push(null); });
    return out;
  };
  const head = Array.from(table.tHead?.rows[0]?.cells ?? []).map((c) => text(c).trim());
  const rows = Array.from(table.tBodies).flatMap((b) => Array.from(b.rows)).map((tr) => ({ cells: row(tr) }));
  const foot = table.tFoot?.rows[0];
  await exportReport(file, { ...opts, head, rows, total: foot ? { cells: row(foot) } : undefined, firstWidth: 24 });
}
