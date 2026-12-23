import { parseMoney } from "./money";
import { friendlyError, supabase } from "./supabase";

/* Đề nghị mua hàng (kind = mua_hang): danh sách hàng ở purchase_lines, SQL 080 */

export type PLine = {
  id: string; request_id: string; line_no: number; item_name: string; spec: string | null; unit: string | null;
  quantity: number; unit_price: number; amount: number; note: string | null; src_line_id?: string | null;
};
export type PLineDraft = { item_name: string; spec: string; unit: string; quantity: string; unit_price: string; note: string };
/** Đơn mua hàng đã duyệt để đề nghị thanh toán tham chiếu (purchase_pickable, SQL 183) */
export type PurchasePick = {
  id: string; doc_no: string | null; reason: string; amount: number; requester_name: string | null; doc_date: string | null;
  building_id: string | null; project_id: string | null; project_item_id: string | null; payee: string | null; paid: number; pending: number; loa_id: string | null;
  bank_info: string | null; tax_code: string | null; vendor_name: string | null; po_state: string | null; received_value: number;
};

export const emptyPLine = (): PLineDraft => ({ item_name: "", spec: "", unit: "", quantity: "1", unit_price: "", note: "" });
const qty = (s: string) => { const n = Number(String(s).replace(/\s/g, "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
export const pQty = qty;
export const pAmount = (l: PLineDraft) => Math.round(qty(l.quantity) * (parseMoney(l.unit_price) ?? 0));
export const pFilled = (l: PLineDraft) => !!(l.item_name.trim() || l.unit_price.trim() || l.spec.trim());
export const pTotal = (list: PLineDraft[]) => list.filter(pFilled).reduce((s, l) => s + pAmount(l), 0);
const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(n);
export const pFromRow = (r: PLine): PLineDraft => ({
  item_name: r.item_name, spec: r.spec ?? "", unit: r.unit ?? "", quantity: String(r.quantity).replace(".", ","),
  unit_price: fmt(Number(r.unit_price)), note: r.note ?? "",
});

/** Kiểm tra trước khi gửi: trả về câu báo lỗi hoặc null */
export function checkPLines(list: PLineDraft[]): string | null {
  const rows = list.filter(pFilled);
  if (!rows.length) return "Nhập ít nhất một mặt hàng cần mua.";
  for (let i = 0; i < rows.length; i++) {
    const n = list.indexOf(rows[i]) + 1;
    if (!rows[i].item_name.trim()) return `Dòng ${n}: nhập tên hàng.`;
    if (!(qty(rows[i].quantity) > 0)) return `Dòng ${n}: số lượng phải lớn hơn 0.`;
    if (parseMoney(rows[i].unit_price) == null) return `Dòng ${n}: nhập đơn giá dự kiến.`;
  }
  return null;
}

export async function loadPLines(requestId: string): Promise<PLine[]> {
  const { data } = await supabase.from("purchase_lines").select("*").eq("request_id", requestId).order("line_no");
  return (data ?? []) as PLine[];
}

/** Ghi lại toàn bộ danh sách hàng (xoá rồi thêm). Trả về lỗi hoặc null */
export async function savePLines(requestId: string, list: PLineDraft[], replace: boolean): Promise<string | null> {
  if (replace) {
    const d = await supabase.from("purchase_lines").delete().eq("request_id", requestId);
    if (d.error) return friendlyError(d.error);
  }
  const rows = list.filter(pFilled).map((l, i) => ({
    request_id: requestId, line_no: i + 1, item_name: l.item_name.trim(), spec: l.spec.trim() || null, unit: l.unit.trim() || null,
    quantity: qty(l.quantity), unit_price: parseMoney(l.unit_price) ?? 0, note: l.note.trim() || null,
  }));
  if (!rows.length) return null;
  const r = await supabase.from("purchase_lines").insert(rows);
  return r.error ? friendlyError(r.error) : null;
}

/* ===== Báo giá NCC và duyệt NCC & giá (SQL 108) ===== */
export type Vendor = {
  id: string; name: string; tax_code: string | null; contact_name: string | null; phone: string | null; email: string | null;
  address: string | null; goods: string | null; bank_name: string | null; bank_account: string | null; bank_holder: string | null;
  note: string | null; is_active: boolean;
};
export type Quote = {
  id: string; request_id: string; vendor_id: string; total: number; vat_included: boolean; delivery_days: number | null;
  payment_terms: string | null; warranty: string | null; note: string | null; created_at: string;
};
export type PurchaseSettings = { quote_threshold: number; min_quotes: number };
export const DEFAULT_PSETTINGS: PurchaseSettings = { quote_threshold: 5_000_000, min_quotes: 3 };

export async function loadVendors(): Promise<Vendor[]> {
  const { data } = await supabase.from("purchase_vendors").select("*").order("name");
  return (data ?? []) as Vendor[];
}
export async function loadQuotes(requestId: string): Promise<Quote[]> {
  const { data } = await supabase.from("purchase_quotes").select("*").eq("request_id", requestId).order("total");
  return (data ?? []) as Quote[];
}
export async function loadPurchaseSettings(): Promise<PurchaseSettings> {
  const { data } = await supabase.from("purchase_settings").select("quote_threshold,min_quotes").eq("id", 1).maybeSingle();
  return data ? { quote_threshold: Number(data.quote_threshold), min_quotes: Number(data.min_quotes) } : DEFAULT_PSETTINGS;
}

/** Cần ghi lý do khi trình: thiếu số báo giá trên hạn mức, hoặc không chọn giá thấp nhất (khớp purchase_price_submit) */
export function reasonNeeded(chosen: Quote | undefined, quotes: Quote[], cfg: PurchaseSettings): string | null {
  if (!chosen) return null;
  const low = Math.min(...quotes.map((q) => Number(q.total)));
  const why: string[] = [];
  if (Number(chosen.total) >= cfg.quote_threshold && quotes.length < cfg.min_quotes)
    why.push(`đơn từ ${new Intl.NumberFormat("vi-VN").format(cfg.quote_threshold)} đ cần ${cfg.min_quotes} báo giá, đang có ${quotes.length}`);
  if (Number(chosen.total) > low) why.push("NCC được chọn không phải giá thấp nhất");
  return why.length ? why.join("; ") : null;
}

/* ===== Đơn mua hàng, nhận hàng (SQL 183) ===== */
/** Dòng đơn mua hàng đang soạn: thêm dòng gốc trong đề nghị (src_line_id) và đề nghị chứa dòng đó (src_req), "" nếu thêm mới */
export type PoLineDraft = PLineDraft & { src_line_id: string; src_req: string };
export const emptyPoLine = (): PoLineDraft => ({ ...emptyPLine(), src_line_id: "", src_req: "" });
export const poLineFromSrc = (l: PLine): PoLineDraft => ({ ...pFromRow(l), src_line_id: l.id, src_req: l.request_id });

export type PoCandidate = {
  id: string; doc_no: string | null; reason: string; amount: number | null; requester_name: string | null; doc_date: string | null;
  building_id: string | null; project_id: string | null; project_item_id: string | null; place: string;
};
export type PoLink = {
  id: string; kind: string; doc_no: string | null; reason: string | null; status: string; po_state: string | null;
  amount: number | null; requester_name: string | null; can_open: boolean;
};
export type RecvOrder = {
  id: string; doc_no: string | null; place: string; address: string | null; deliver_on: string | null; po_state: string | null;
  receiver_name: string | null; buyer_name: string | null; line_count: number; approved_at: string | null; received_on: string | null;
};
export type RecvLine = { line_id: string; line_no: number; item_name: string; spec: string | null; unit: string | null; quantity: number; received: number; bad: number };
export type Receipt = {
  id: string; received_on: string; note: string | null; created_at: string; by_name: string | null;
  lines: { line_id: string; item_name: string; unit: string | null; qty: number; bad_note: string | null }[];
};

/** VAT trên đơn: "" = giá đã gồm VAT */
export const PO_VAT_OPTS: readonly (readonly [string, string])[] = [["incl", "Giá đã gồm VAT"], ["0", "VAT 0%"], ["5", "VAT 5%"], ["8", "VAT 8%"], ["10", "VAT 10%"]];
export const poTotal = (lines: PoLineDraft[], vat: number | null) => Math.round(pTotal(lines) * (1 + (vat ?? 0) / 100));

/** Dòng đơn khác đề nghị gốc thế nào: mô tả ngắn để người duyệt thấy, null nếu giống */
export function poLineDiff(l: { src_line_id: string | null; item_name: string; spec: string | null; quantity: number }, src: PLine | undefined): string | null {
  if (!l.src_line_id) return "thêm mới";
  if (!src) return null;
  const out: string[] = [];
  if (l.item_name.trim() !== src.item_name.trim()) out.push(`tên gốc: ${src.item_name}`);
  if ((l.spec ?? "").trim() !== (src.spec ?? "").trim()) out.push("đổi quy cách");
  if (Number(l.quantity) !== Number(src.quantity)) out.push(`SL đề nghị ${String(src.quantity).replace(".", ",")}`);
  return out.length ? out.join(", ") : null;
}

export async function savePo(a: {
  id: string | null; vendor: string; requests: string[]; building: string | null; project: string | null; item: string | null;
  receiver: string; deliverOn: string | null; address: string; terms: string; vat: number | null; reason: string; lines: PoLineDraft[];
}): Promise<string> {
  const lines = a.lines.filter(pFilled).map((l) => ({
    item_name: l.item_name.trim(), spec: l.spec.trim(), unit: l.unit.trim(), quantity: pQty(l.quantity),
    unit_price: parseMoney(l.unit_price) ?? 0, note: l.note.trim(), src_line_id: l.src_line_id || null,
  }));
  const { data, error } = await supabase.rpc("po_save", {
    p_id: a.id, p_vendor: a.vendor, p_requests: a.requests, p_building: a.building, p_project: a.project, p_item: a.item,
    p_receiver: a.receiver, p_deliver_on: a.deliverOn, p_address: a.address, p_terms: a.terms, p_vat: a.vat, p_reason: a.reason, p_lines: lines,
  });
  if (error) throw new Error(friendlyError(error));
  return data as string;
}
