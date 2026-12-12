import { friendlyError, supabase } from "./supabase";

/* ---------- Thu khác của toà (SQL 099; SQL 164 thêm Tiền phòng, Tiền cọc và thuế GTGT) ---------- */
export const OTHER_INCOME_CATS = ["Tiền phòng", "Tiền cọc", "Gửi xe vãng lai", "Giặt sấy", "Dọn phòng", "Bán phế liệu", "Làm thẻ, chìa khoá", "Đền bù hư hỏng", "Khác"] as const;
export const otherIncomeOptions = OTHER_INCOME_CATS.map((c) => [c, c] as const);

/** Thuế suất mặc định theo khoản (khớp income_default_rate SQL 164): cọc không phải doanh thu */
export const incomeDefaultRate = (cat: string) => (cat === "Tiền phòng" ? 10 : cat === "Tiền cọc" ? 0 : 8);
export const INCOME_RATES: [string, string][] = [["10", "10%"], ["8", "8%"], ["5", "5%"], ["0", "0% / không chịu thuế"]];

export type IncomeMethod = "tien_mat" | "chuyen_khoan";
export const INCOME_METHOD: Record<IncomeMethod, string> = { tien_mat: "Tiền mặt", chuyen_khoan: "Chuyển khoản vào tài khoản công ty" };
export type Handover = "chua_nop" | "da_nop";
export const HANDOVER_LABEL: Record<Handover, string> = { chua_nop: "Chưa nộp Kế toán", da_nop: "Đã nộp" };

export type OtherIncome = {
  id: string; building_id: string; received_on: string; category: string; amount: number; note: string | null; payer_name: string | null;
  method: IncomeMethod; received_by: string | null; handover_status: Handover; handed_at: string | null; handed_by: string | null; created_at: string;
  vat_rate: number | null; pre_amount: number | null; vat_amount: number | null;
};
export const INC_COLS = "id,building_id,received_on,category,amount,note,payer_name,method,received_by,handover_status,handed_at,handed_by,created_at,vat_rate,pre_amount,vat_amount";

export async function saveIncome(x: { id?: string | null; building: string; date: string; category: string; amount: number; note: string; method: IncomeMethod; payer: string; vatRate: number }) {
  const { error } = await supabase.rpc("income_save", {
    p_id: x.id ?? null, p_building: x.building, p_date: x.date, p_category: x.category, p_amount: x.amount, p_note: x.note,
    p_method: x.method, p_payer_name: x.payer, p_vat_rate: x.vatRate,
  });
  if (error) throw new Error(friendlyError(error));
}
