import { useEffect, useState } from "react";
import { friendlyError, supabase } from "./supabase";
import { OTHER_INCOME_CATS } from "./income";
import { EXPENSE_CATS } from "./expense";

/* ---------- Danh mục khoản thu khác / khoản chi (SQL 181). Quản lý, Kế toán sửa; CSDL chặn quyền. ---------- */
export type CatalogKind = "thu_khac" | "khoan_chi";
export type ReportGroup = "tp" | "dem" | "coc" | "pt";
export const CATALOG_KIND: Record<CatalogKind, string> = { thu_khac: "Khoản thu khác", khoan_chi: "Khoản chi" };
export const REPORT_GROUP: Record<ReportGroup, string> = {
  tp: "Tiền phòng", dem: "Thuê đêm", coc: "Tiền cọc (không tính doanh thu)", pt: "Thu khác (phiếu thu)",
};
export type CatalogItem = {
  id: string; kind: CatalogKind; name: string; report_group: ReportGroup | null; vat_rate: number | null;
  sort: number; is_active: boolean; is_system: boolean; note: string | null;
};
const COLS = "id,kind,name,report_group,vat_rate,sort,is_active,is_system,note";

/** Danh mục dự phòng khi chưa tải được (giữ app chạy nếu mạng chậm) */
function fallback(): CatalogItem[] {
  const thu = [...OTHER_INCOME_CATS.slice(0, 1), "Tiền thuê đêm", ...OTHER_INCOME_CATS.slice(1)];
  const grp = (n: string): ReportGroup => (n === "Tiền phòng" ? "tp" : n === "Tiền cọc" ? "coc" : n === "Tiền thuê đêm" ? "dem" : "pt");
  const rate = (n: string) => (n === "Tiền phòng" ? 10 : n === "Tiền cọc" ? 0 : 8);
  return [
    ...thu.map((n, i) => ({ id: `f-t-${i}`, kind: "thu_khac" as const, name: n, report_group: grp(n), vat_rate: rate(n), sort: i, is_active: true, is_system: false, note: null })),
    ...EXPENSE_CATS.map((n, i) => ({ id: `f-c-${i}`, kind: "khoan_chi" as const, name: n, report_group: null, vat_rate: null, sort: i, is_active: true, is_system: false, note: null })),
  ];
}

let cache: CatalogItem[] | null = null;
let pending: Promise<CatalogItem[]> | null = null;
const listeners = new Set<(l: CatalogItem[]) => void>();

export async function loadCatalog(force = false): Promise<CatalogItem[]> {
  if (cache && !force) return cache;
  if (pending && !force) return pending;
  pending = (async () => {
    const { data, error } = await supabase.from("catalog_items").select(COLS).order("sort").order("name");
    const list = error || !data?.length ? (cache ?? fallback()) : (data as CatalogItem[]).map((x) => ({ ...x, vat_rate: x.vat_rate == null ? null : Number(x.vat_rate) }));
    cache = list; pending = null;
    listeners.forEach((f) => f(list));
    return list;
  })();
  return pending;
}

/** Danh mục theo loại. Ô chọn chỉ hiện khoản đang dùng; khoản cũ của chứng từ đang sửa vẫn hiện để không mất. */
export function useCatalog(kind: CatalogKind) {
  const [all, setAll] = useState<CatalogItem[]>(cache ?? fallback());
  useEffect(() => {
    listeners.add(setAll);
    loadCatalog().then(setAll);
    return () => { listeners.delete(setAll); };
  }, []);
  const items = all.filter((x) => x.kind === kind);
  const active = items.filter((x) => x.is_active);
  const options = (current?: string) => {
    const base = active.map((x) => [x.name, x.name] as const);
    return current && !active.some((x) => x.name === current) ? [...base, [current, current] as const] : base;
  };
  const find = (name: string) => items.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
  const defaultRate = (name: string) => find(name)?.vat_rate ?? (name === "Tiền phòng" ? 10 : name === "Tiền cọc" ? 0 : 8);
  const group = (name: string): ReportGroup => find(name)?.report_group ?? (name === "Tiền phòng" ? "tp" : name === "Tiền cọc" ? "coc" : "pt");
  return { items, active, options, find, defaultRate, group };
}

export async function saveCatalog(x: { id?: string | null; kind: CatalogKind; name: string; group?: ReportGroup | null; vat?: number | null; active: boolean; note: string }) {
  const { error } = await supabase.rpc("catalog_save", {
    p_id: x.id ?? null, p_kind: x.kind, p_name: x.name, p_group: x.group ?? null, p_vat: x.vat ?? null, p_active: x.active, p_note: x.note,
  });
  if (error) throw new Error(friendlyError(error));
  await loadCatalog(true);
}
export async function deleteCatalog(id: string) {
  const { error } = await supabase.rpc("catalog_delete", { p_id: id });
  if (error) throw new Error(friendlyError(error));
  await loadCatalog(true);
}
export async function moveCatalog(id: string, up: boolean) {
  const { error } = await supabase.rpc("catalog_move", { p_id: id, p_up: up });
  if (error) throw new Error(friendlyError(error));
  await loadCatalog(true);
}
