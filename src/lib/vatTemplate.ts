/**
 * Điền file mẫu "danh sách hóa đơn để nhập vào phần mềm" (public/mau-hoa-don-gtgt.xlsx).
 * Giữ nguyên 11 dòng đầu của file mẫu (hướng dẫn + tiêu đề cột), dữ liệu bắt đầu từ dòng 12.
 * Mỗi khoản thu = 1 hoá đơn, các dòng hàng cùng "Số thứ tự hóa đơn".
 * Điện, nước, dịch vụ (cùng 8%) gom thành 1 dòng "Phí điện, nước, dịch vụ Tháng MM/YYYY" theo kỳ thu tiền.
 * Thông tin người mua chỉ ghi ở dòng đầu của hoá đơn (như dòng ví dụ của file mẫu).
 */
import { saveWorkbook } from "./xlsx";

export const TEMPLATE_URL = "/mau-hoa-don-gtgt.xlsx";
export const FIRST_DATA_ROW = 12;
const LAST_COL = 38; // A..AL

export type VatLine = { k: string; label: string; amount: number; rate: number; pre: number };
export type VatRow = {
  collected_at: string; period: string | null; room_code: string; building_address: string | null;
  tenant_name: string; phone: string | null; id_number: string | null; id_type: string | null; id_address: string | null;
  amount: number; content: string; lines: VatLine[] | null;
};

/** Vị trí cột trong file mẫu (1 = A) */
const COL = { stt: 1, ngay: 2, diaChi: 5, nguoiMua: 7, sdt: 10, cccd: 11, hoChieu: 12, httt: 15, thueSuat: 20, tenHang: 22, dvt: 24, soLuong: 25, donGia: 26, thanhTien: 29, loai: 30 };
const CK_THUONG_MAI = 2; // cột "Loại": 1 hàng hoá dịch vụ, 2 chiết khấu thương mại, 3 ghi chú, 4 hàng hoá đặc trưng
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

type Item = { name: string; rate: number | string; pre: number; loai?: number };

/** Các dòng hàng của một hoá đơn (giá chưa thuế, thuế suất %) */
export function invoiceItems(r: VatRow, legacyRate: string, inclusive: boolean): Item[] {
  if (r.lines?.length) {
    const out: Item[] = [];
    const gom = r.lines.filter((l) => GOM[l.k] && Number(l.rate) === GOM_RATE);
    const room = r.lines.filter((l) => l.k === "phong");
    for (const l of room) out.push({ name: roomLineName(r), rate: Number(l.rate), pre: Number(l.pre) });
    if (gom.length) {
      const names = GOM_ORDER.filter((k) => gom.some((l) => l.k === k)).map((k) => GOM[k]);
      out.push({ name: `Phí ${names.join(", ")} Tháng ${mmyyyy(r.period)}`, rate: GOM_RATE, pre: gom.reduce((n, l) => n + Number(l.pre), 0) });
    }
    for (const l of r.lines) {
      if (gom.includes(l) || l.k === "phong") continue;
      const amount = Number(l.amount);
      if (l.k === "dieu_chinh") {
        // Điều chỉnh của sale: giảm = chiết khấu thương mại, tăng = khoản thu thêm; tính theo thuế suất tiền phòng
        if (!amount) continue;
        const pre = Math.round(Math.abs(amount) / (1 + ROOM_RATE / 100));
        out.push(amount < 0
          ? { name: `Chiết khấu thương mại Tháng ${mmyyyy(r.period)}`, rate: ROOM_RATE, pre, loai: CK_THUONG_MAI }
          : { name: `Phụ thu khác Tháng ${mmyyyy(r.period)}`, rate: ROOM_RATE, pre });
        continue;
      }
      const name = l.label.replace(/ tháng (\d{2}\/\d{4})/, " Tháng $1");
      out.push({ name, rate: Number(l.rate), pre: Number(l.pre) });
    }
    return out;
  }
  // Hoá đơn cũ chỉ có tiền phòng: thuế suất chọn trên màn hình
  const pct = legacyRate.endsWith("%") ? Number(legacyRate.replace("%", "")) : 0;
  const pay = Number(r.amount);
  const pre = inclusive ? Math.round(pay / (1 + pct / 100)) : pay;
  return [{ name: roomLineName(r), rate: legacyRate.endsWith("%") ? pct : legacyRate, pre }];
}

/** Hộ chiếu ghi cột "Số hộ chiếu", còn lại ghi cột "CCCD" */
function isPassport(r: VatRow) {
  if (r.id_type) return r.id_type === "passport";
  return !!r.id_number && !/^\d{12}$/.test(r.id_number.trim());
}

export function templateRows(rows: VatRow[], legacyRate: string, inclusive: boolean): (string | number | null)[][] {
  const out: (string | number | null)[][] = [];
  rows.forEach((r, i) => {
    invoiceItems(r, legacyRate, inclusive).forEach((it, j) => {
      const v: (string | number | null)[] = Array(LAST_COL).fill(null);
      const set = (c: number, x: string | number | null) => { v[c - 1] = x; };
      set(COL.stt, String(i + 1));
      if (j === 0) {
        set(COL.ngay, ddmmyyyy(r.collected_at));
        set(COL.diaChi, r.id_address ?? null);
        set(COL.nguoiMua, r.tenant_name);
        set(COL.sdt, r.phone ?? null);
        if (r.id_number) set(isPassport(r) ? COL.hoChieu : COL.cccd, r.id_number.trim());
        set(COL.httt, "TM/CK");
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
export async function downloadVatTemplate(rows: VatRow[], legacyRate: string, inclusive: boolean, fileName: string) {
  const res = await fetch(TEMPLATE_URL);
  if (!res.ok) throw new Error("Không tải được file mẫu");
  const { Workbook } = await import("exceljs");
  const wb = new Workbook();
  await wb.xlsx.load(await res.arrayBuffer());
  const ws = wb.worksheets[0];
  const last = Math.max(ws.rowCount, FIRST_DATA_ROW);
  for (let r = FIRST_DATA_ROW; r <= last; r++) for (let c = 1; c <= LAST_COL; c++) ws.getCell(r, c).value = null;
  templateRows(rows, legacyRate, inclusive).forEach((v, k) => {
    v.forEach((x, c) => { if (x !== null) ws.getCell(FIRST_DATA_ROW + k, c + 1).value = x; });
  });
  await saveWorkbook(wb, fileName);
}
