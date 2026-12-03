import { useSession } from "../lib/session";
import { Combo } from "./ui";

/* Ngày thu tiền hằng tháng (SQL 137): mặc định ngày 3, chỉ lead sale trở lên được đổi. Quá hạn tính từ ngày hôm sau. */
const DAYS = Array.from({ length: 28 }, (_, i) => [String(i + 1), i + 1 === 3 ? "Ngày 3 (mặc định)" : `Ngày ${i + 1}`] as const);

export default function BillingDayField({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  const { isLeadUp } = useSession();
  return (
    <label className="field" htmlFor={id}><span>Ngày thu tiền hằng tháng</span>
      <Combo id={id} value={value} options={DAYS} onChange={onChange} disabled={!isLeadUp} label="Ngày thu tiền hằng tháng" />
      <small className="muted">{isLeadUp ? "Quá hạn tính từ ngày hôm sau. Đổi ngày thì hạn các hoá đơn chưa thu từ tháng này đổi theo." : "Mặc định ngày 3. Cần ngày khác thì báo lead sale điều chỉnh."}</small>
    </label>
  );
}
