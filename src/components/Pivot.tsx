import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { naturalCompare } from "../lib/money";
import { exportReport, parseShown, type XRow } from "../lib/xlsx";

/** Một cấp của bảng pivot: gom dòng theo key, hiện label. */
export type Dim<F> = { id: string; title: string; key: (f: F) => string; label: (f: F) => string;
  rank?: (f: F) => number;
  link?: (f: F) => string | null };   // có thì dòng cuối (không mở xuống) là liên kết tới chứng từ   // thứ tự cố định trong cấp (nhỏ trước), đặt trước khi so tên

type Node<A> = { path: string; key: string; label: string; rank: number; link: string | null; agg: A; level: number; children: Node<A>[] };

/** Bảng pivot bấm mở xuống từng cấp (như Pivot Table của Excel).
 *  facts: số liệu ở mức chi tiết nhất; dims: các cấp từ ngoài vào trong; zero/add: cách cộng dồn. */
export default function Pivot<F, A>({ facts, dims, zero, add, head, cells, order, total, totalLabel = "Cộng", exportAs }: {
  facts: F[];
  dims: Dim<F>[];
  zero: () => A;
  add: (a: A, f: F) => void;
  head: ReactNode;                                  // các ô <th> sau cột đầu
  cells: (a: A, dim: Dim<F>) => ReactNode;          // các ô <td> sau cột đầu cho một dòng
  order?: (a: A) => number;                         // sắp cấp ngoài cùng theo số (lớn trước); không có thì theo tên
  total?: A;                                        // dòng Cộng (tính riêng, tránh cộng trùng)
  totalLabel?: string;
  exportAs?: { file: string; sheet: string; title: string; sub?: string };   // có thì hiện nút Xuất Excel (xuất đủ mọi cấp)
}) {
  const roots = useMemo(() => {
    const build = (list: F[], level: number, parent: string): Node<A>[] => {
      const d = dims[level];
      const m = new Map<string, { label: string; rank: number; link: string | null; items: F[] }>();
      for (const f of list) {
        const k = d.key(f);
        const g = m.get(k) ?? { label: d.label(f), rank: d.rank ? d.rank(f) : 0, link: d.link ? d.link(f) : null, items: [] };
        g.items.push(f); m.set(k, g);
      }
      const nodes = [...m.entries()].map(([key, g]) => {
        const agg = zero();
        g.items.forEach((f) => add(agg, f));
        const path = `${parent}/${d.id}:${key}`;
        return { path, key, label: g.label, rank: g.rank, link: g.link, agg, level, children: level + 1 < dims.length ? build(g.items, level + 1, path) : [] };
      });
      const last = (n: Node<A>) => (/^(none|khong_toa)$/.test(n.key) ? 1 : 0);   // "Chưa gán…", "Không gắn toà" xuống cuối
      nodes.sort((a, b) => last(a) - last(b) || a.rank - b.rank || (level === 0 && order ? order(b.agg) - order(a.agg) : 0) || naturalCompare(a.label, b.label));
      return nodes;
    };
    return build(facts, 0, "");
  }, [facts, dims, zero, add, order]);

  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (p: string) => setOpen((s) => { const n = new Set(s); if (n.has(p)) n.delete(p); else n.add(p); return n; });
  const allPaths = (level: number) => {
    const out: string[] = [];
    const walk = (ns: Node<A>[]) => ns.forEach((n) => { if (n.children.length && n.level < level) { out.push(n.path); walk(n.children); } });
    walk(roots);
    return out;
  };
  const [busy, setBusy] = useState(false);
  async function doExport() {
    if (!exportAs) return;
    setBusy(true);
    try {
      // Dựng các ô giống trên màn hình rồi đọc lại chữ → số
      const { renderToStaticMarkup } = await import("react-dom/server");
      const doc = (html: string) => new DOMParser().parseFromString(`<table>${html}</table>`, "text/html");
      const cellsOf = (a: A, d: Dim<F>) => Array.from(doc(`<tbody><tr>${renderToStaticMarkup(<>{cells(a, d)}</>)}</tr></tbody>`).querySelectorAll("td")).map((td) => parseShown(td.textContent ?? ""));
      const headCells = Array.from(doc(`<thead><tr>${renderToStaticMarkup(<>{head}</>)}</tr></thead>`).querySelectorAll("th")).map((th) => (th.textContent ?? "").trim());
      const out: XRow[] = [];
      const walkAll = (ns: Node<A>[]) => ns.forEach((n) => { out.push({ cells: [n.label, ...cellsOf(n.agg, dims[n.level])], bold: n.level === 0, indent: n.level * 2 }); walkAll(n.children); });
      walkAll(roots);
      await exportReport(exportAs.file, { sheet: exportAs.sheet, title: exportAs.title, sub: exportAs.sub, head: [dims.map((d) => d.title).join(" › "), ...headCells], rows: out,
        total: total ? { cells: [totalLabel, ...cellsOf(total, dims[0])] } : undefined });
    } finally { setBusy(false); }
  }
  const rows: Node<A>[] = [];
  const walk = (ns: Node<A>[]) => ns.forEach((n) => { rows.push(n); if (open.has(n.path)) walk(n.children); });
  walk(roots);

  return (
    <>
      {dims.length > 1 || exportAs ? (
        <div className="pv-tools">
          {dims.length > 1 ? <>
            <span className="muted small">Mở xuống:</span>
            {dims.slice(1).map((d, i) => (
              <button key={d.id} type="button" className="btn ghost sm" onClick={() => setOpen(new Set(allPaths(i + 1)))}>{d.title}</button>
            ))}
            <button type="button" className="btn ghost sm" onClick={() => setOpen(new Set())} disabled={!open.size}>Thu gọn</button>
          </> : null}
          {exportAs ? <button type="button" className="btn secondary sm pv-xlsx" onClick={() => void doExport()} disabled={busy}>{busy ? "Đang xuất…" : "Xuất Excel"}</button> : null}
        </div>
      ) : null}
      <div className="rpt-wrap"><table className="rpt pv">
        <thead><tr><th>{dims.map((d) => d.title).join(" › ")}</th>{head}</tr></thead>
        <tbody>{rows.map((n) => {
          const can = n.children.length > 0, isOpen = open.has(n.path);
          return (
            <tr key={n.path} className={`pv-row pv-l${Math.min(n.level, 3)}`}>
              <td>
                {!can && n.link ? (
                  <Link to={n.link} className="pv-cell pv-link" style={{ paddingLeft: n.level * 14 }}>
                    <span className="pv-caret" aria-hidden="true">↗</span><span>{n.label}</span>
                  </Link>
                ) : <button type="button" className="pv-cell" style={{ paddingLeft: n.level * 14 }} disabled={!can}
                  aria-expanded={can ? isOpen : undefined} onClick={() => toggle(n.path)}>
                  <span className="pv-caret" aria-hidden="true">{can ? (isOpen ? "▾" : "▸") : ""}</span>
                  <span>{n.label}{can && !isOpen ? <small className="muted"> ({n.children.length})</small> : null}</span>
                </button>}
              </td>
              {cells(n.agg, dims[n.level])}
            </tr>
          );
        })}</tbody>
        {total ? <tfoot><tr><td>{totalLabel}</td>{cells(total, dims[0])}</tr></tfoot> : null}
      </table></div>
    </>
  );
}

/** Gắn quản lý / leader sale / sale của toà vào từng dòng số liệu (SQL 151). Toà nhiều sale → dòng được nhân lên cho mỗi sale. */
export type SaleMap = { building_id: string; sale_key: string; sale_name: string; lead_key: string; lead_name: string; mgr_key: string; mgr_name: string };
export type WithSale<F> = F & { sale_key: string; sale_name: string; lead_key: string; lead_name: string; mgr_key: string; mgr_name: string };
export function withSales<F extends { building_id: string | null }>(facts: F[], map: SaleMap[]): WithSale<F>[] {
  const by = new Map<string, SaleMap[]>();
  map.forEach((m) => { const l = by.get(m.building_id) ?? []; if (!l.some((x) => x.sale_key === m.sale_key)) l.push(m); by.set(m.building_id, l); });
  const out: WithSale<F>[] = [];
  for (const f of facts) {
    const tuples = f.building_id ? by.get(f.building_id) : null;
    const mg = map[0] ?? { mgr_key: "none", mgr_name: "Chưa gán Quản lý" };
    if (!f.building_id) out.push({ ...f, sale_key: "khong_toa", sale_name: "Không gắn toà", lead_key: "khong_toa", lead_name: "Không gắn toà", mgr_key: "khong_toa", mgr_name: "Không gắn toà" });
    else if (!tuples?.length) out.push({ ...f, sale_key: "none", sale_name: "Chưa gán sale", lead_key: "none", lead_name: "Chưa gán sale", mgr_key: mg.mgr_key, mgr_name: mg.mgr_name });
    else tuples.forEach((t) => out.push({ ...f, sale_key: t.sale_key, sale_name: t.sale_name, lead_key: t.lead_key, lead_name: t.lead_name, mgr_key: t.mgr_key, mgr_name: t.mgr_name }));
  }
  return out;
}
