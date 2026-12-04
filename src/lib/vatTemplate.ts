/**
 * Điền file mẫu "danh sách hóa đơn để nhập vào phần mềm" (public/mau-hoa-don-gtgt.xlsx).
 * Giữ nguyên 11 dòng đầu của file mẫu (hướng dẫn + tiêu đề cột), dữ liệu bắt đầu từ dòng 12.
 * Mỗi khoản thu = 1 hoá đơn, các dòng hàng cùng "Số thứ tự hóa đơn".
 * Điện, nước, dịch vụ (cùng 8%) gom thành 1 dòng "Phí điện, nước, dịch vụ Tháng MM/YYYY" theo kỳ thu tiền.
 * Đủ 38 cột A..AL, tên cột giữ nguyên file mẫu.
 * Thông tin người mua chỉ ghi ở dòng đầu của hoá đơn (như dòng ví dụ của file mẫu).
 */
import { saveWorkbook } from "./xlsx";
import { paidViaShort } from "./money";

export const TEMPLATE_URL = "/mau-hoa-don-gtgt.xlsx";
export const FIRST_DATA_ROW = 12;
const LAST_COL = 38; // A..AL

export type VatLine = { k: string; label: string; amount: number; rate: number; pre: number };
export type VatRow = {
  collected_at: string; period: string | null; room_code: string; building_address: string | null;
  tenant_name: string; phone: string | null; id_number: string | null; id_type: string | null; id_address: string | null;
  amount: number; content: string; lines: VatLine[] | null; paid_via: string | null;
};

/** Vị trí cột trong file mẫu (1 = A) */
const COL = { stt: 1, ngay: 2, diaChi: 5, nguoiMua: 7, sdt: 10, cccd: 11, hoChieu: 12, httt: 15, thueSuat: 20, tenHang: 22, dvt: 24, soLuong: 25, donGia: 26, thanhTien: 29, loai: 30 };
const ROOM_RATE = 10;
/** Các khoản gom chung một dòng trên hoá đơn (cùng thuế suất 8%) */
const GOM: Record<string, string> = { dien: "điện", nuoc: "nước", dich_vu: "dịch vụ" };
const GOM_ORDER = ["dien", "nuoc", "dich_vu"];
const GOM_RATE = 8;

function ddmmyyyy(iso: string) { const [y, m, d] = iso.slice(0, 10).split("-"); return `${d}/${m}/${y}`; }
function mmyyyy(iso: string | null) { if (!iso) return ""; const [y, m] = iso.slice(0, 10).split("-"); return `${m}/${y}`; }

/** "Dịch vụ cho thuê phòng 201 tại địa chỉ: 165/73 Nguyễn Thái Bình, Phường Bến Thành Tháng 11/2026" */
export function roomLineName(r: Pick<VatRow, "room_code" | "building_address" | "period">) {
  const addr = r.building_address?.trim();
  return `Dịch vụ cho thuê phòng ${r.room_code}${addr ? ` tại địa chỉ: ${addr}` : ""} Tháng ${mmyyyy(r.period)}`.trim();
}

type Item = { name: string; rate: number; pre: number; loai?: number };

/** Các dòng hàng của một hoá đơn (giá chưa thuế, thuế suất %) */
/** Điều chỉnh về điện, phí bổ sung (hoặc tăng không rõ lý do) tính vào dòng điện, nước, dịch vụ; còn lại tính vào tiền phòng */
const ADJ_TO_FEES = new Set(["so_dien", "bo_sung_phi"]);
const toFees = (cat: string | undefined, amount: number) => (cat ? ADJ_TO_FEES.has(cat) || (amount > 0 && (cat === "khac" || cat === "tien_du")) : amount > 0);
const preOf = (gross: number, rate: number) => Math.round(gross / (1 + rate / 100));

/**
 * Các dòng hàng của một hoá đơn (đơn giá = giá chưa thuế).
 * - Tiền phòng (10%) một dòng; điện, nước, dịch vụ (8%) gộp một dòng; khoản khác (gửi xe...) giữ dòng riêng.
 * - Điều chỉnh của sale cộng/trừ thẳng vào số tiền (đã gồm thuế) của dòng phòng hoặc dòng gộp, để tổng hoá đơn bằng số khách trả.
 * - Hoá đơn cũ không có dòng chi tiết: coi là tiền phòng 10%, số tiền đã gồm thuế.
 */
export function invoiceItems(r: VatRow): Item[] {
  if (!r.lines?.length) return [{ name: roomLineName(r), rate: ROOM_RATE, pre: preOf(Number(r.amount), ROOM_RATE) }];
  let room = 0, fees = 0;
  let roomRate = ROOM_RATE;
  const kinds = new Set<string>();
  const others: Item[] = [];
  const adj: { cat?: string; amount: number }[] = [];
  for (const l of r.lines as (VatLine & { cat?: string })[]) {
    const amount = Number(l.amount);
    if (l.k === "phong") { room += amount; roomRate = Number(l.rate); }
    else if (GOM[l.k] && Number(l.rate) === GOM_RATE) { fees += amount; kinds.add(l.k); }
    else if (l.k === "dieu_chinh") { if (amount) adj.push({ cat: l.cat, amount }); }
    else others.push({ name: l.label.replace(/ tháng (\d{2}\/\d{4})/, " Tháng $1"), rate: Number(l.rate), pre: preOf(amount, Number(l.rate)) });
  }
  for (const a of adj) {
    const useFees = kinds.size > 0 && toFees(a.cat, a.amount);
    if (useFees) fees += a.amount; else room += a.amount;
    // Trừ quá số tiền của dòng thì phần thiếu chuyển sang dòng kia
    if (fees < 0) { room += fees; fees = 0; }
    if (room < 0 && kinds.size) { fees += room; room = 0; }
  }
  const out: Item[] = [];
  if (room > 0) out.push({ name: roomLineName(r), rate: roomRate, pre: preOf(room, roomRate) });
  if (fees > 0) {
    const names = GOM_ORDER.filter((k) => kinds.has(k)).map((k) => GOM[k]);
    out.push({ name: `Phí ${names.join(", ")} Tháng ${mmyyyy(r.period)}`, rate: GOM_RATE, pre: preOf(fees, GOM_RATE) });
  }
  return [...out, ...others];
}

/** Hộ chiếu ghi cột "Số hộ chiếu", còn lại ghi cột "CCCD" */
function isPassport(r: VatRow) {
  if (r.id_type) return r.id_type === "passport";
  return !!r.id_number && !/^\d{12}$/.test(r.id_number.trim());
}

export function templateRows(rows: VatRow[]): (string | number | null)[][] {
  const out: (string | number | null)[][] = [];
  rows.forEach((r, i) => {
    invoiceItems(r).forEach((it, j) => {
      const v: (string | number | null)[] = Array(LAST_COL).fill(null);
      const set = (c: number, x: string | number | null) => { v[c - 1] = x; };
      set(COL.stt, String(i + 1));
      if (j === 0) {
        set(COL.ngay, ddmmyyyy(r.collected_at));
        set(COL.diaChi, r.id_address ?? null);
        set(COL.nguoiMua, r.tenant_name);
        set(COL.sdt, r.phone ?? null);
        if (r.id_number) set(isPassport(r) ? COL.hoChieu : COL.cccd, r.id_number.trim());
        set(COL.httt, paidViaShort(r.paid_via));
      }
      set(COL.thueSuat, it.rate);
      set(COL.tenHang, it.name);
      set(COL.dvt, "Tháng");
      set(COL.soLuong, 1);
      set(COL.donGia, it.pre);
      set(COL.thanhTien, it.pre);
      if (it.loai) set(COL.loai, it.loai);
      out.push(v);
    });
  });
  return out;
}

/** Tải file mẫu, xoá dòng ví dụ, điền dữ liệu, lưu về máy */
export async function downloadVatTemplate(rows: VatRow[], fileName: string) {
  const res = await fetch(TEMPLATE_URL);
  if (!res.ok) throw new Error("Không tải được file mẫu");
  const { Workbook } = await import("exceljs");
  const wb = new Workbook();
  await wb.xlsx.load(await res.arrayBuffer());
  const ws = wb.worksheets[0];
  const last = Math.max(ws.rowCount, FIRST_DATA_ROW);
  for (let r = FIRST_DATA_ROW; r <= last; r++) for (let c = 1; c <= LAST_COL; c++) ws.getCell(r, c).value = null;
  templateRows(rows).forEach((v, k) => {
    v.forEach((x, c) => { if (x !== null) ws.getCell(FIRST_DATA_ROW + k, c + 1).value = x; });
  });
  await saveWorkbook(wb, fileName);
}
