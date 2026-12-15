import { useState } from "react";
import { useSession } from "../lib/session";

/** Nút Xuất Excel cho bảng không mở xuống */
export default function XlsxBtn({ onClick, label = "Xuất Excel" }: { onClick: () => Promise<void> | void; label?: string }) {
  const [busy, setBusy] = useState(false);
  const { toast } = useSession();
  return (
    <div className="pv-tools"><button type="button" className="btn secondary sm pv-xlsx" disabled={busy}
      onClick={async () => { setBusy(true); try { await onClick(); } catch (e) { toast((e as Error).message); } setBusy(false); }}>{busy ? "Đang xuất…" : label}</button></div>
  );
}

