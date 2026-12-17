/**
 * Điền file mẫu "danh sách hóa đơn để nhập vào phần mềm" (public/mau-hoa-don-gtgt.xlsx).
 * Giữ nguyên 11 dòng đầu của file mẫu (hướng dẫn + tiêu đề cột), dữ liệu bắt đầu từ dòng 12.
 * Mỗi khoản thu = 1 hoá đơn, các dòng hàng cùng "Số thứ tự hóa đơn".
 * Nội dung hoá đơn 3 dòng: Tiền thuê trọ (10%), Tiền điện, nước (8%), Tiền dịch vụ khác (dịch vụ, xe, khác, 8%).
 * Đủ 38 cột A..AL, tên cột giữ nguyên file mẫu.
 * Thông tin người mua chỉ ghi ở dòng đầu của hoá đơn (như dòng ví dụ của file mẫu).
 * Tên khách ghi cả cột "Tên đơn vị mua hàng" và "Người mua hàng" (anh Trí chốt 09/12/2026).
 * Tiền thuế GTGT mỗi dòng = số tiền đã gồm thuế trừ thành tiền chưa thuế, nên thành tiền + tiền thuế = số khách trả.
 * Đơn khách lưu trú qua ngày (SQL 155): 1 dòng "Tiền phòng lưu trú phòng X toà Y từ ngày dd/mm đến ngày dd/mm", ĐVT Phòng, số lượng 1,
 * thuế suất SQL trả về (8% đến hết 2026, 10% từ 2027).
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
const COL = { stt: 1, ngay: 2, donVi: 3, diaChi: 5, nguoiMua: 7, sdt: 10, cccd: 11, hoChieu: 12, httt: 15, thueSuat: 20, tienThue: 21, tenHang: 22, dvt: 24, soLuong: 25, donGia: 26, thanhTien: 29, loai: 30 };
const ROOM_RATE = 10;

function ddmmyyyy(iso: string) { const [y, m, d] = iso.slice(0, 10).split("-"); return `${d}/${m}/${y}`; }
function mmyyyy(iso: string | null) { if (!iso) return ""; const [y, m] = iso.slice(0, 10).split("-"); return `${m}/${y}`; }

type Item = { name: string; rate: number; pre: number; gross: number; group: "phong" | "dien_nuoc" | "dich_vu" | "khac" | "luu_tru"; loai?: number; unit?: string };

/** Ba nhóm nội dung trên hoá đơn (anh Trí chốt 05/12/2026): tiền thuê trọ, tiền điện nước, tiền dịch vụ khác */
export const VAT_GROUP_NAME = { phong: "Tiền thuê trọ", dien_nuoc: "Tiền điện, nước", dich_vu: "Tiền dịch vụ khác", luu_tru: "Tiền phòng lưu trú" } as const;
const ELEC = new Set(["dien", "nuoc"]);
const SVC_RATE = 8;
type Grp = "phong" | "dien_nuoc" | "dich_vu";
/**
 * Điều chỉnh của sale vào dòng nào: theo nhóm lý do (SQL 138): Số điện → điện nước; Bổ sung phí → dịch vụ khác; còn lại → tiền thuê.
 * Điều chỉnh cũ chưa có nhóm lý do: đoán theo chữ sale ghi (phòng, hợp đồng → tiền thuê; điện, nước, số liệu → điện nước; xe, phí → dịch vụ khác).
 */
function adjTarget(cat: string | undefined, amount: number, label: string): Grp {
  if (cat) return cat === "so_dien" ? "dien_nuoc" : cat === "bo_sung_phi" || (amount > 0 && cat === "khac") ? "dich_vu" : "phong";
  const t = label.toLowerCase();
  if (/trả phòng|vào từ|hỗ trợ|tiền phòng|hđ|hợp đồng|giảm giá|thoả thuận|thỏa thuận/.test(t)) return "phong";
  if (/điện|nước|kwh|số liệu/.test(t)) return "dien_nuoc";
  if (/xe|dịch vụ|phí/.test(t)) return "dich_vu";
  return amount > 0 ? "dich_vu" : "phong";
}
const preOf = (gross: number, rate: number) => Math.round(gross / (1 + rate / 100));

/**
 * Các dòng hàng của một hoá đơn (đơn giá = giá chưa thuế), tối đa 3 dòng:
 * 1. Tiền thuê trọ (10%)  2. Tiền điện, nước (8%)  3. Tiền dịch vụ khác: phí dịch vụ, gửi xe, khoản khác (8%).
 * Khoản khác có thuế suất khác 8% giữ dòng riêng (một hoá đơn không gộp hai thuế suất vào một dòng).
 * Điều chỉnh của sale cộng/trừ vào số tiền (đã gồm thuế) của dòng tương ứng để tổng hoá đơn bằng số khách trả.
 * Hoá đơn cũ không có dòng chi tiết: coi là tiền thuê 10%, số tiền đã gồm thuế.
 */
export function invoiceItems(r: VatRow): Item[] {
  const m = mmyyyy(r.period);
  const roomName = `${VAT_GROUP_NAME.phong} phòng ${r.room_code}${r.building_address?.trim() ? ` tại địa chỉ: ${r.building_address.trim()}` : ""} Tháng ${m}`;
  const stay = r.lines?.find((l) => l.k === "luu_tru");
  if (stay) return [{ name: stay.label, rate: Number(stay.rate), gross: Number(r.amount), pre: preOf(Number(r.amount), Number(stay.rate)), group: "luu_tru", unit: "Phòng" }];
  if (!r.lines?.length) return [{ name: roomName, rate: ROOM_RATE, gross: Number(r.amount), pre: preOf(Number(r.amount), ROOM_RATE), group: "phong" }];
  const sum = { phong: 0, dien_nuoc: 0, dich_vu: 0 };
  let roomRate = ROOM_RATE;
  const others: Item[] = [];
  const adj: { cat?: string; amount: number; label: string }[] = [];
  for (const l of r.lines as (VatLine & { cat?: string })[]) {
    const amount = Number(l.amount), rate = Number(l.rate);
    if (l.k === "phong") { sum.phong += amount; roomRate = rate; }
    else if (l.k === "dieu_chinh") { if (amount) adj.push({ cat: l.cat, amount, label: l.label ?? "" }); }
    else if (rate === SVC_RATE) { if (ELEC.has(l.k)) sum.dien_nuoc += amount; else sum.dich_vu += amount; }
    else others.push({ name: l.label.replace(/ tháng (\d{2}\/\d{4})/, " Tháng $1"), rate, gross: amount, pre: preOf(amount, rate), group: "khac" });
  }
  for (const a of adj) sum[adjTarget(a.cat, a.amount, a.label)] += a.amount;
  // Trừ quá số tiền của một dòng thì phần thiếu trừ tiếp vào các dòng còn lại
  const ORDER: Record<Grp, Grp[]> = { dien_nuoc: ["dich_vu", "phong"], dich_vu: ["dien_nuoc", "phong"], phong: ["dich_vu", "dien_nuoc"] };
  for (const g of ["dien_nuoc", "dich_vu", "phong"] as Grp[]) {
    for (const o of ORDER[g]) {
      if (sum[g] >= 0) break;
      const take = Math.min(-sum[g], Math.max(sum[o], 0));
      sum[o] -= take; sum[g] += take;
    }
  }
  const out: Item[] = [];
  if (sum.phong > 0) out.push({ name: roomName, rate: roomRate, gross: sum.phong, pre: preOf(sum.phong, roomRate), group: "phong" });
  if (sum.dien_nuoc > 0) out.push({ name: `${VAT_GROUP_NAME.dien_nuoc} Tháng ${m}`, rate: SVC_RATE, gross: sum.dien_nuoc, pre: preOf(sum.dien_nuoc, SVC_RATE), group: "dien_nuoc" });
  if (sum.dich_vu > 0) out.push({ name: `${VAT_GROUP_NAME.dich_vu} Tháng ${m}`, rate: SVC_RATE, gross: sum.dich_vu, pre: preOf(sum.dich_vu, SVC_RATE), group: "dich_vu" });
  return [...out, ...others.filter((o) => o.gross > 0)];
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
        set(COL.donVi, r.tenant_name);
        set(COL.nguoiMua, r.tenant_name);
        set(COL.sdt, r.phone ?? null);
        if (r.id_number) set(isPassport(r) ? COL.hoChieu : COL.cccd, r.id_number.trim());
        set(COL.httt, paidViaShort(r.paid_via));
      }
      set(COL.thueSuat, it.rate);
      set(COL.tienThue, it.gross - it.pre);
      set(COL.tenHang, it.name);
      set(COL.dvt, it.unit ?? "Tháng");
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
