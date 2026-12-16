/** Chứng từ gốc của một dòng sổ thu chi toà (SQL 177: doc_kind, doc_id) → đường dẫn mở phiếu */
export type DocKind = "hoa_don" | "phieu_thu" | "thue_dem" | "thu_khac" | "khoan_chi" | "de_nghi" | "thue_toa";
export function docLink(kind: string | null | undefined, id: string | null | undefined, buildingId: string): string | null {
  switch (kind) {
    case "hoa_don": return id ? `/toa/${buildingId}/hoa-don?xem=${id}` : null;
    case "phieu_thu": return id ? `/thu-tien-khach?xem=${id}` : null;
    case "thue_dem": return `/luu-tru/${buildingId}`;
    case "thu_khac": return id ? `/toa/${buildingId}/thu-khac?xem=${id}` : null;
    case "khoan_chi": return id ? `/toa/${buildingId}/chi-phi?xem=${id}` : null;
    case "de_nghi": return id ? `/van-phong/${id}` : null;
    case "thue_toa": return "/bao-cao?tab=chi_phi";
    default: return null;
  }
}
export const DOC_LABEL: Record<DocKind, string> = {
  hoa_don: "Hoá đơn", phieu_thu: "Phiếu thu khách", thue_dem: "Doanh thu đêm", thu_khac: "Thu khác",
  khoan_chi: "Khoản chi", de_nghi: "Đề nghị", thue_toa: "Tiền thuê theo HĐ",
};
