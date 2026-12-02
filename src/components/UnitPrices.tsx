import { useEffect, useState } from "react";
import { supabase } from "../lib/supabase";
import { parseMoney, vnd } from "../lib/money";

/* Đơn giá điện, nước, xe, dịch vụ theo từng hợp đồng (SQL 134). Để trống = theo đơn giá chung của toà. */

export type PriceKey = "elec_price" | "water_price" | "vehicle_fee" | "service_fee";
export type Prices = Record<PriceKey, string>;
export type PriceCols = Record<PriceKey, number | null>;

export const PRICE_FIELDS: { key: PriceKey; kind: string; label: string; unit: string }[] = [
  { key: "elec_price", kind: "dien", label: "Điện", unit: "đ/kWh" },
  { key: "water_price", kind: "nuoc_nguoi", label: "Nước", unit: "đ/người/tháng" },
  { key: "vehicle_fee", kind: "xe", label: "Gửi xe", unit: "đ/xe/tháng" },
  { key: "service_fee", kind: "dich_vu", label: "Dịch vụ", unit: "đ/phòng/tháng" },
];

export const emptyPrices: Prices = { elec_price: "", water_price: "", vehicle_fee: "", service_fee: "" };
const fmt = (n: number | null | undefined) => (n == null ? "" : new Intl.NumberFormat("vi-VN").format(Math.round(Number(n))));

/** Đơn giá chung của toà (bảng phí trong Chính sách toà) */
export async function buildingPrices(buildingId: string): Promise<PriceCols> {
  const rs = await Promise.all(PRICE_FIELDS.map((f) => supabase.rpc("building_unit_price", { p_building: buildingId, p_kind: f.kind })));
  return Object.fromEntries(PRICE_FIELDS.map((f, i) => [f.key, rs[i].data == null ? null : Number(rs[i].data)])) as PriceCols;
}

export const pricesText = (c: Partial<PriceCols>): Prices =>
  Object.fromEntries(PRICE_FIELDS.map((f) => [f.key, fmt(c[f.key])])) as Prices;

/** Đổi ô nhập thành cột lưu CSDL. Ô trống = null (theo toà). Trả về chuỗi lỗi nếu nhập sai. */
export function priceColumns(p: Prices): PriceCols | string {
  const out = {} as PriceCols;
  for (const f of PRICE_FIELDS) {
    const raw = p[f.key].trim();
    if (!raw) { out[f.key] = null; continue; }
    const n = raw === "0" ? 0 : parseMoney(raw);
    if (n == null || n < 0) return `${f.label}: nhập số tiền đúng, VD 4.000 hoặc 120k.`;
    out[f.key] = n;
  }
  return out;
}

/** Ô nhập 4 đơn giá. Ô trống hiện gợi ý giá chung của toà. */
export function UnitPriceFields({ buildingId, value, onChange, disabled, idPrefix }: {
  buildingId: string; value: Prices; onChange: (p: Prices) => void; disabled?: boolean; idPrefix: string;
}) {
  const [base, setBase] = useState<PriceCols | null>(null);
  useEffect(() => { buildingPrices(buildingId).then(setBase).catch(() => setBase(null)); }, [buildingId]);
  return (
    <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0, gap: 8 }}>
      <legend className="small" style={{ padding: 0, marginBottom: 6 }}><b>Đơn giá theo thoả thuận</b> <span className="muted">(để trống = theo giá chung của toà, ghi 0 = không thu)</span></legend>
      <div className="price-grid">
        {PRICE_FIELDS.map((f) => {
          const b = base?.[f.key];
          const v = value[f.key].trim();
          const n = v ? (v === "0" ? 0 : parseMoney(v)) : null;
          const diff = b != null && n != null && n !== b;
          return (
            <label key={f.key} className="field" htmlFor={`${idPrefix}-${f.key}`}>
              <span>{f.label} <small className="muted">{f.unit}</small></span>
              <input id={`${idPrefix}-${f.key}`} className="input num" inputMode="decimal" disabled={disabled} value={value[f.key]}
                placeholder={b != null ? `Theo toà: ${fmt(b)}` : "Toà chưa có giá"} onChange={(e) => onChange({ ...value, [f.key]: e.target.value })} />
              {diff ? <small className="muted">Giá toà {vnd(b!)}</small> : null}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** Tóm tắt đơn giá riêng của hợp đồng, VD "Điện 3.500 đ/kWh · Xe 0". Không có thì "Theo giá chung của toà". */
export function pricesSummary(c: Partial<PriceCols>): string {
  const parts = PRICE_FIELDS.filter((f) => c[f.key] != null).map((f) => `${f.label} ${Number(c[f.key]) === 0 ? "không thu" : `${fmt(c[f.key])} ${f.unit}`}`);
  return parts.length ? parts.join(" · ") : "Theo giá chung của toà";
}
