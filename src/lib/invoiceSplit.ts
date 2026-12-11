/**
 * Chia số tiền một hoá đơn tiền phòng theo khoản: Tiền phòng, Tiền điện, Tiền nước, Tiền xe, Tiền dịch vụ khác, Thu khác (SQL 159).
 * Dùng chung cho form Sửa phiếu thu / Sửa chi tiết hoá đơn và file Excel Hoá đơn GTGT đầy đủ thông tin.
 * Điều chỉnh của sale cộng / trừ vào khoản theo lý do sale chọn; điều chỉnh cũ chưa có lý do thì đoán theo chữ sale ghi
 * (điện, số liệu → Tiền điện; xe → Tiền xe; nước; phí, dịch vụ; phòng, hợp đồng…). Không đoán được: cộng thêm vào Thu khác, trừ vào Tiền phòng.
 * Trừ quá số tiền của một khoản thì trừ tiếp các khoản khác. Tổng các khoản luôn bằng số tiền hoá đơn.
 */
export type FixK = "phong" | "dien" | "nuoc" | "xe" | "dich_vu" | "khac";
export const FIX_KS: FixK[] = ["phong", "dien", "nuoc", "xe", "dich_vu", "khac"];
export const FIX_TITLE: Record<FixK, string> = { phong: "Tiền phòng", dien: "Tiền điện", nuoc: "Tiền nước", xe: "Tiền xe", dich_vu: "Tiền dịch vụ khác", khac: "Thu khác" };
/** Dòng hoá đơn → khoản */
export const fixKOf = (k: string): FixK => (k === "phong" || k === "dien" || k === "nuoc" || k === "xe" || k === "dich_vu" ? k : "khac");
/** Điều chỉnh cộng / trừ vào khoản nào (lý do sale chọn, SQL 138; điều chỉnh cũ đoán theo chữ) */
function adjTarget(cat: string | undefined, label: string, amount: number): FixK {
  const t = label.toLowerCase();
  if (cat === "so_dien") return "dien";
  if (cat === "bo_sung_phi") return /\bxe\b/.test(t) ? "xe" : "dich_vu";
  if (cat === "tra_phong" || cat === "vao_giua_thang" || cat === "thoa_thuan" || cat === "tien_du") return "phong";
  if (/điện|kwh|số liệu/.test(t)) return "dien";
  if (/\bxe\b/.test(t)) return "xe";
  if (/nước/.test(t)) return "nuoc";
  if (/dịch vụ|phí/.test(t)) return "dich_vu";
  if (/phòng|hđ|hợp đồng|vào từ|giảm giá|thoả thuận|thỏa thuận|hỗ trợ/.test(t)) return "phong";
  return amount > 0 ? "khac" : "phong";
}
const SPILL: FixK[] = ["dich_vu", "xe", "khac", "nuoc", "dien", "phong"];

type Line = { k: string; label: string; amount: number | string; rate?: number | string; detail?: string | null; cat?: string; fix?: boolean };
export type Split = Record<FixK, { a: number; rate: number | null; detail: string[]; label: string | null }>;

export function splitInvoice(lines: Line[] | null | undefined, amount: number): Split {
  const sum = Object.fromEntries(FIX_KS.map((k) => [k, { a: 0, rate: null as number | null, detail: [] as string[], label: null as string | null }])) as Split;
  const ls = lines ?? [];
  for (const l of ls) {
    if (l.k === "dieu_chinh") continue;
    const k = fixKOf(l.k);
    sum[k].a += Number(l.amount); sum[k].rate ??= l.rate != null ? Number(l.rate) : null;
    if (l.detail) sum[k].detail.push(l.detail);
    if (l.fix || k === "khac") sum[k].label ??= l.label;
  }
  for (const l of ls) {
    if (l.k !== "dieu_chinh") continue;
    const v = Number(l.amount), why = l.label.replace(/^Điều chỉnh\s*/i, "").replace(/^\((.*)\)$/, "$1");
    const first = adjTarget(l.cat, l.label, v);
    if (v > 0) { sum[first].a += v; if (first === "khac") sum.khac.detail.push(why); continue; }
    let left = -v;
    for (const k of [first, ...SPILL.filter((x) => x !== first)]) {
      const take = Math.min(left, Math.max(sum[k].a, 0));
      sum[k].a -= take; left -= take;
      if (!left) break;
    }
  }
  if (!ls.length) sum.phong.a = Number(amount);
  for (const k of FIX_KS) sum[k].a = Math.max(0, Math.round(sum[k].a));
  return sum;
}
