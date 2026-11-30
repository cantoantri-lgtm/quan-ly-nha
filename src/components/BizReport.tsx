import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { todayVN } from "../lib/dates";
import { bizAi, type AiAnswer } from "../lib/ai";
import { Combo } from "./ui";
import { AiAnswerView, Spark } from "./AiAnswer";
import "../biz.css";

/* Báo cáo kinh doanh: số liệu từ hàm SQL biz_report (theo quyền người xem), lọc kiểu Power BI
   Lead sale → Sale → Toà, kỳ tháng / quý / năm, phân tích AI lưu theo kỳ + phạm vi lọc. */

type Row = {
  month: string; building_id: string; code: string; name: string; active: boolean;
  sale_id: string | null; sale_name: string | null; lead_id: string | null; lead_name: string | null;
  rooms_total: number; rooms_rented: number; revenue: number; revenue_rent: number; revenue_other: number;
  revenue_deposit: number; collected: number; cost: number; cost_ops: number; cost_rent: number;
  overdue: number; overdue_n: number; source: string; due_soon: number; due_soon_n: number;
};
type Kind = "thang" | "quy" | "nam";
type Period = { kind: Kind; key: string; label: string; from: string; to: string; prevFrom: string; prevTo: string; months: string[]; prevMonths: string[] };

const START = "2026-10-01";   // tháng đầu có số liệu (T10 lấy từ sổ thu chi)
const KINDS: [Kind, string][] = [["thang", "Tháng"], ["quy", "Quý"], ["nam", "Năm"]];
const CAT = ["var(--cat-1)", "var(--cat-2)", "var(--cat-3)", "var(--cat-4)", "var(--cat-5)", "var(--cat-6)"];

const iso = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}-01`;
const ym = (s: string) => ({ y: Number(s.slice(0, 4)), m: Number(s.slice(5, 7)) });
function addMonths(s: string, n: number) { const { y, m } = ym(s); const t = y * 12 + (m - 1) + n; return iso(Math.floor(t / 12), (t % 12) + 1); }
function monthEnd(s: string) { const { y, m } = ym(s); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); }
function span(from: string, count: number) { return Array.from({ length: count }, (_, i) => addMonths(from, i)); }
const mLabel = (s: string) => `T${ym(s).m}/${String(ym(s).y).slice(2)}`;

function makePeriod(kind: Kind, start: string): Period {
  const len = kind === "thang" ? 1 : kind === "quy" ? 3 : 12;
  const months = span(start, len), prevMonths = span(addMonths(start, -len), len);
  const { y, m } = ym(start);
  const label = kind === "thang" ? `Tháng ${m}/${y}` : kind === "quy" ? `Quý ${Math.floor((m - 1) / 3) + 1}/${y}` : `Năm ${y}`;
  const key = kind === "thang" ? start.slice(0, 7) : kind === "quy" ? `${y}-Q${Math.floor((m - 1) / 3) + 1}` : String(y);
  return { kind, key, label, from: months[0], to: monthEnd(months[len - 1]), prevFrom: prevMonths[0], prevTo: monthEnd(prevMonths[len - 1]), months, prevMonths };
}

/** Các kỳ chọn được: từ T10/2026 đến tháng hiện tại, mới nhất trước */
function periodOptions(kind: Kind, today: string): Period[] {
  const cur = today.slice(0, 7) + "-01";
  const out: Period[] = [];
  if (kind === "thang") for (let s = cur; s >= START; s = addMonths(s, -1)) out.push(makePeriod("thang", s));
  if (kind === "quy") {
    const { y, m } = ym(cur);
    for (let s = iso(y, Math.floor((m - 1) / 3) * 3 + 1); monthEnd(addMonths(s, 2)) >= START; s = addMonths(s, -3)) out.push(makePeriod("quy", s));
  }
  if (kind === "nam") for (let y = ym(cur).y; y >= ym(START).y; y--) out.push(makePeriod("nam", iso(y, 1)));
  return out;
}

/** Tiền gọn: 125,4tr · 1,25 tỷ · có dấu âm */
function money(n: number) {
  const a = Math.abs(n), s = n < 0 ? "−" : "";
  if (a >= 1e9) return s + (a / 1e9).toFixed(2).replace(/\.?0+$/, "").replace(".", ",") + " tỷ";
  if (a >= 1e6) return s + (a / 1e6).toFixed(a >= 1e8 ? 0 : 1).replace(/\.0$/, "").replace(".", ",") + "tr";
  if (a >= 1e3) return s + Math.round(a / 1e3) + "k";
  return s + Math.round(a);
}
const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : null);
const pctText = (v: number | null) => (v == null ? "–" : v.toLocaleString("vi-VN") + "%");

type Agg = { revenue: number; deposit: number; cost: number; profit: number; overdue: number; overdueN: number; dueSoon: number; dueSoonN: number; rented: number; total: number; active: number; last: string | null };
/** Cộng dồn tiền thực thu cả kỳ (không gồm cọc); phòng, công nợ, số toà lấy theo tháng cuối có số liệu trong kỳ */
function agg(rows: Row[]): Agg {
  const last = rows.reduce<string | null>((x, r) => (!x || r.month > x ? r.month : x), null);
  const a: Agg = { revenue: 0, deposit: 0, cost: 0, profit: 0, overdue: 0, overdueN: 0, dueSoon: 0, dueSoonN: 0, rented: 0, total: 0, active: 0, last };
  for (const r of rows) {
    a.revenue += Number(r.revenue); a.deposit += Number(r.revenue_deposit); a.cost += Number(r.cost);
    if (r.month === last) {
      a.overdue += Number(r.overdue); a.overdueN += r.overdue_n; a.dueSoon += Number(r.due_soon ?? 0); a.dueSoonN += r.due_soon_n ?? 0;
      if (r.active) { a.rented += r.rooms_rented; a.total += r.rooms_total; if (r.rooms_total > 0) a.active += 1; }
    }
  }
  a.profit = a.revenue - a.cost;
  return a;
}

function delta(now: number, prev: number, upGood = true) {
  if (!prev) return null;
  const p = Math.round(((now - prev) / Math.abs(prev)) * 1000) / 10;
  return { text: `${p > 0 ? "+" : p < 0 ? "−" : "±"}${Math.abs(p).toLocaleString("vi-VN")}%`, tone: p === 0 ? "neutral" : (p > 0) === upGood ? "good" : "bad" };
}

function useWidth<T extends HTMLElement>(): [RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(340);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(260, Math.floor(e.contentRect.width))));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  return [ref as RefObject<T>, w];
}

function niceTicks(min: number, max: number, n = 4) {
  const raw = (max - min) / n || 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw) ?? raw;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const out: number[] = []; for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v));
  return out;
}

type MonthAgg = Agg & { month: string };

/* ---------- Biểu đồ tiền: doanh thu, chi phí (đường), lợi nhuận (cột), một trục ---------- */
function MoneyChart({ data, sel }: { data: MonthAgg[]; sel: Set<string> }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<number | null>(null);
  const H = 230, L = 46, R = 8, T = 12, B = 26;
  const vals = data.flatMap((d) => [d.revenue, d.cost, d.profit]);
  const ticks = niceTicks(Math.min(0, ...vals), Math.max(1, ...vals));
  const lo = ticks[0], top = ticks[ticks.length - 1];
  const y = (v: number) => T + (H - T - B) * (1 - (v - lo) / (top - lo || 1));
  const band = (W - L - R) / Math.max(1, data.length);
  const cx = (i: number) => L + band * i + band / 2;
  const bw = Math.min(26, band * 0.42);
  const line = (k: "revenue" | "cost") => data.map((d, i) => `${cx(i)},${y(d[k])}`).join(" ");
  const h = hi != null ? data[hi] : null;
  return (
    <div className="biz-plot" ref={ref}>
      <svg width={W} height={H} role="img" aria-label="Doanh thu, chi phí và lợi nhuận theo tháng" onMouseLeave={() => setHi(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={v === 0 ? "biz-zero" : "biz-grid"} />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" className="biz-tick">{money(v)}</text>
          </g>
        ))}
        {data.map((d, i) => (
          <g key={d.month}>
            {sel.has(d.month) ? <rect x={L + band * i + 1} y={T} width={band - 2} height={H - T - B} className="biz-sel" /> : null}
            <text x={cx(i)} y={H - 8} textAnchor="middle" className={"biz-tick" + (sel.has(d.month) ? " on" : "")}>{mLabel(d.month)}</text>
            <path d={bar(cx(i) - bw / 2, y(d.profit), bw, y(0))} style={{ fill: CAT[2] }} />
          </g>
        ))}
        <polyline points={line("cost")} fill="none" style={{ stroke: CAT[1] }} strokeWidth={2} strokeLinejoin="round" />
        <polyline points={line("revenue")} fill="none" style={{ stroke: CAT[0] }} strokeWidth={2} strokeLinejoin="round" />
        {data.map((d, i) => (
          <g key={"m" + d.month}>
            <circle cx={cx(i)} cy={y(d.cost)} r={4} className="biz-dot" style={{ fill: CAT[1] }} />
            <circle cx={cx(i)} cy={y(d.revenue)} r={4} className="biz-dot" style={{ fill: CAT[0] }} />
          </g>
        ))}
        {hi != null ? <line x1={cx(hi)} x2={cx(hi)} y1={T} y2={H - B} className="biz-cross" /> : null}
        {data.map((d, i) => <rect key={"h" + d.month} x={L + band * i} y={0} width={band} height={H} fill="transparent" onMouseEnter={() => setHi(i)} onClick={() => setHi(i)} />)}
      </svg>
      {h ? (
        <div className="biz-tip" style={{ left: Math.min(W - 150, Math.max(0, cx(hi!) - 75)) }}>
          <b>{mLabel(h.month)}</b>
          <span><i style={{ background: CAT[0] }} />Doanh thu <em>{money(h.revenue)}</em></span>
          <span><i style={{ background: CAT[1] }} />Chi phí <em>{money(h.cost)}</em></span>
          <span><i style={{ background: CAT[2] }} />Lợi nhuận <em>{money(h.profit)}</em></span>
        </div>
      ) : null}
    </div>
  );
}

/** Cột bo 4px ở đầu dữ liệu, bám gốc 0 (âm thì bo ở dưới) */
function bar(x: number, yv: number, w: number, y0: number) {
  const hgt = Math.abs(y0 - yv); if (hgt < 0.5) return "";
  const r = Math.min(4, hgt, w / 2);
  if (yv <= y0) return `M${x},${y0}V${yv + r}Q${x},${yv} ${x + r},${yv}H${x + w - r}Q${x + w},${yv} ${x + w},${yv + r}V${y0}Z`;
  return `M${x},${y0}V${yv - r}Q${x},${yv} ${x + r},${yv}H${x + w - r}Q${x + w},${yv} ${x + w},${yv - r}V${y0}Z`;
}

/* ---------- Hai biểu đồ nhỏ: phòng đã thuê (cột) và lấp đầy % (đường) ---------- */
function MiniChart({ data, kind, sel }: { data: MonthAgg[]; kind: "rooms" | "occ"; sel: Set<string> }) {
  const [ref, W] = useWidth<HTMLDivElement>();
  const [hi, setHi] = useState<number | null>(null);
  const H = 150, L = 32, R = 6, T = 14, B = 22;
  const v = (d: MonthAgg) => (kind === "rooms" ? d.rented : pct(d.rented, d.total) ?? 0);
  const max = kind === "occ" ? 100 : Math.max(1, ...data.map((d) => d.total));
  const ticks = kind === "occ" ? [0, 50, 100] : niceTicks(0, max, 2);
  const topV = ticks[ticks.length - 1];
  const y = (x: number) => T + (H - T - B) * (1 - x / (topV || 1));
  const band = (W - L - R) / Math.max(1, data.length);
  const cx = (i: number) => L + band * i + band / 2;
  const bw = Math.min(22, band * 0.5);
  const color = kind === "rooms" ? CAT[0] : CAT[3];
  const h = hi != null ? data[hi] : null;
  return (
    <div className="biz-plot" ref={ref}>
      <svg width={W} height={H} role="img" aria-label={kind === "rooms" ? "Số phòng đã thuê theo tháng" : "Tỉ lệ lấp đầy theo tháng"} onMouseLeave={() => setHi(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className={t === 0 ? "biz-zero" : "biz-grid"} />
            <text x={L - 5} y={y(t) + 4} textAnchor="end" className="biz-tick">{kind === "occ" ? t + "%" : t}</text>
          </g>
        ))}
        {data.map((d, i) => (
          <g key={d.month}>
            {sel.has(d.month) ? <rect x={L + band * i + 1} y={T} width={band - 2} height={H - T - B} className="biz-sel" /> : null}
            <text x={cx(i)} y={H - 6} textAnchor="middle" className={"biz-tick" + (sel.has(d.month) ? " on" : "")}>{mLabel(d.month)}</text>
            {kind === "rooms" ? <path d={bar(cx(i) - bw / 2, y(v(d)), bw, y(0))} style={{ fill: color }} /> : null}
          </g>
        ))}
        {kind === "occ" ? (
          <>
            <polyline points={data.map((d, i) => `${cx(i)},${y(v(d))}`).join(" ")} fill="none" style={{ stroke: color }} strokeWidth={2} />
            {data.map((d, i) => <circle key={d.month} cx={cx(i)} cy={y(v(d))} r={4} className="biz-dot" style={{ fill: color }} />)}
          </>
        ) : null}
        {data.length ? (() => { const i = data.length - 1; return <text x={cx(i)} y={y(v(data[i])) - 7} textAnchor="middle" className="biz-val">{kind === "occ" ? pctText(v(data[i])) : `${data[i].rented}/${data[i].total}`}</text>; })() : null}
        {data.map((d, i) => <rect key={"h" + d.month} x={L + band * i} y={0} width={band} height={H} fill="transparent" onMouseEnter={() => setHi(i)} onClick={() => setHi(i)} />)}
      </svg>
      {h ? (
        <div className="biz-tip" style={{ left: Math.min(W - 130, Math.max(0, cx(hi!) - 65)) }}>
          <b>{mLabel(h.month)}</b>
          <span>Đã thuê <em>{h.rented}/{h.total} phòng</em></span>
          <span>Lấp đầy <em>{pctText(pct(h.rented, h.total))}</em></span>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- Vòng doanh thu theo toà (bấm để lọc) ---------- */
function Donut({ parts, picked, onPick }: { parts: { id: string; code: string; value: number; color: string }[]; picked: Set<string>; onPick: (id: string) => void }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const R = 70, r = 46, C = 80;
  let a0 = -Math.PI / 2;
  const arcs = parts.map((p) => {
    const a1 = a0 + (2 * Math.PI * p.value) / (total || 1);
    const gap = parts.length > 1 ? 0.02 : 0;
    const s = a0 + gap / 2, e = a1 - gap / 2, big = e - s > Math.PI ? 1 : 0;
    const pt = (rad: number, a: number) => `${C + rad * Math.cos(a)},${C + rad * Math.sin(a)}`;
    const d = parts.length === 1
      ? `M${C},${C - R}A${R},${R} 0 1 1 ${C - 0.01},${C - R}L${C - 0.01},${C - r}A${r},${r} 0 1 0 ${C},${C - r}Z`
      : `M${pt(R, s)}A${R},${R} 0 ${big} 1 ${pt(R, e)}L${pt(r, e)}A${r},${r} 0 ${big} 0 ${pt(r, s)}Z`;
    a0 = a1;
    return { ...p, d };
  });
  if (!total) return <p className="muted biz-empty">Chưa có doanh thu trong kỳ.</p>;
  return (
    <div className="biz-donut">
      <svg width={160} height={160} viewBox="0 0 160 160" role="img" aria-label="Tỉ trọng doanh thu theo toà">
        {arcs.map((a) => (
          <path key={a.id} d={a.d} style={{ fill: a.color }} className={picked.size && !picked.has(a.id) ? "dim" : ""}
            onClick={() => onPick(a.id)}><title>{`${a.code}: ${money(a.value)} (${pctText(pct(a.value, total))})`}</title></path>
        ))}
        <text x={C} y={C - 2} textAnchor="middle" className="biz-dc">{money(total)}</text>
        <text x={C} y={C + 15} textAnchor="middle" className="biz-tick">doanh thu</text>
      </svg>
      <ul>
        {arcs.map((a) => (
          <li key={a.id}>
            <button type="button" aria-pressed={picked.has(a.id)} onClick={() => onPick(a.id)}>
              <i style={{ background: a.color }} /><span>{a.code}</span><em>{money(a.value)}</em><small>{pctText(pct(a.value, total))}</small>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

type Node = { key: string; name: string; kind: "lead" | "sale" | "toa"; id: string | null; a: Agg; kids: Node[]; tag?: string };

export function BizReport() {
  const { toast } = useSession();
  const today = todayVN();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>("thang");
  const opts = useMemo(() => periodOptions(kind, today), [kind, today]);
  const [pkey, setPkey] = useState("");
  const period = opts.find((p) => p.key === pkey) ?? opts[0];
  const [lead, setLead] = useState("");
  const [sale, setSale] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [ai, setAi] = useState<{ answer: AiAnswer; created_at: string } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiErr, setAiErr] = useState<string | null>(null);

  useEffect(() => {
    supabase.rpc("biz_report", { p_from: START, p_to: monthEnd(today.slice(0, 7) + "-01") }).then(({ data, error }) => {
      if (error) setErr("Không tải được số liệu kinh doanh. " + error.message);
      else setRows(((data ?? []) as Row[]).map((r) => ({ ...r, month: String(r.month).slice(0, 10) })));
    });
  }, [today]);

  const all = rows ?? [];
  /* Màu theo toà cố định theo mã toà, lọc không đổi màu */
  const colorOf = useMemo(() => {
    const codes = [...new Map(all.map((r) => [r.building_id, r.code])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    return new Map(codes.map(([id], i) => [id, i < CAT.length ? CAT[i] : "var(--muted)"]));
  }, [all]);

  const people = useMemo(() => {
    const leads = new Map<string, string>(), sales = new Map<string, { name: string; lead: string }>();
    for (const r of all) {
      leads.set(r.lead_id ?? "-", r.lead_name ?? "Chưa có lead sale");
      sales.set(r.sale_id ?? "-", { name: r.sale_name ?? "Chưa gán sale", lead: r.lead_id ?? "-" });
    }
    return { leads, sales };
  }, [all]);
  const saleOpts = [...people.sales.entries()].filter(([, s]) => !lead || s.lead === lead).map(([id, s]) => [id, s.name] as const);
  const inPeople = (r: Row) => (!lead || (r.lead_id ?? "-") === lead) && (!sale || (r.sale_id ?? "-") === sale);
  const buildings = [...new Map(all.filter(inPeople).map((r) => [r.building_id, r])).values()].sort((a, b) => a.code.localeCompare(b.code));
  const scoped = all.filter((r) => inPeople(r) && (!picked.size || picked.has(r.building_id)));
  const sel = new Set(period.months);
  const cur = scoped.filter((r) => sel.has(r.month));
  const prev = scoped.filter((r) => period.prevMonths.includes(r.month));
  const A = agg(cur), P = agg(prev);
  const hasPrev = prev.length > 0;

  const trend: MonthAgg[] = [...new Set(scoped.map((r) => r.month))].filter((m) => m <= period.months[period.months.length - 1]).sort().slice(-12)
    .map((m) => ({ month: m, ...agg(scoped.filter((r) => r.month === m)) }));

  const donut = [...new Map(cur.map((r) => [r.building_id, r])).values()]
    .map((b) => ({ id: b.building_id, code: b.code, color: colorOf.get(b.building_id) ?? CAT[0], value: cur.filter((r) => r.building_id === b.building_id).reduce((s, r) => s + Number(r.revenue), 0) }))
    .filter((p) => p.value > 0).sort((a, b) => b.value - a.value);

  /* Cây Lead sale → Sale → Toà theo kỳ đang xem, theo đúng bộ lọc */
  const tree: Node[] = (() => {
    const base = all.filter((r) => inPeople(r) && sel.has(r.month) && (!picked.size || picked.has(r.building_id)));
    const by = <K extends string>(rs: Row[], k: (r: Row) => K) => { const m = new Map<K, Row[]>(); for (const r of rs) m.set(k(r), [...(m.get(k(r)) ?? []), r]); return m; };
    return [...by(base, (r) => r.lead_id ?? "-").entries()].map(([lid, lr]) => ({
      key: "l" + lid, name: lr[0].lead_name ?? "Chưa có lead sale", kind: "lead" as const, id: lid, a: agg(lr),
      kids: [...by(lr, (r) => r.sale_id ?? "-").entries()].map(([sid, sr]) => ({
        key: "s" + sid, name: sr[0].sale_name ?? "Chưa gán sale", kind: "sale" as const, id: sid, a: agg(sr),
        kids: [...by(sr, (r) => r.building_id).entries()].map(([bid, br]) => ({
          key: "b" + bid, name: br[0].code, kind: "toa" as const, id: bid, a: agg(br), kids: [], tag: br[0].active ? undefined : "Sửa chữa",
        })).sort((a, b) => b.a.revenue - a.a.revenue),
      })).sort((a, b) => b.a.revenue - a.a.revenue),
    })).sort((a, b) => b.a.revenue - a.a.revenue);
  })();

  /* Phạm vi lọc cho AI: khoá lưu + nhãn dễ đọc */
  const scopeKey = lead || sale || picked.size ? `L:${lead || "*"}|S:${sale || "*"}|B:${[...picked].sort().join(",")}` : "";
  const scopeLabel = [
    lead ? "Lead sale " + people.leads.get(lead) : "", sale ? "Sale " + people.sales.get(sale)?.name : "",
    picked.size ? "Toà " + buildings.filter((b) => picked.has(b.building_id)).map((b) => b.code).join(", ") : "",
  ].filter(Boolean).join(" · ") || "Toàn công ty";
  const past = period.to < today;
  const aiReq = {
    kind: period.kind, key: period.key, label: period.label, from: period.from, to: period.to,
    prev_from: period.prevFrom, prev_to: period.prevTo, scope: scopeKey, scope_label: scopeLabel,
    buildings: picked.size ? [...picked] : [...new Set(scoped.map((r) => r.building_id))],
  };

  async function runAi(force: boolean) {
    setAiBusy(true); setAiErr(null);
    try { const r = await bizAi({ ...aiReq, force }); setAi({ answer: r.answer, created_at: r.created_at }); if (force) toast("Đã phân tích lại"); }
    catch (e) { setAiErr((e as Error).message); }
    finally { setAiBusy(false); }
  }
  useEffect(() => {
    if (!rows) return;
    let live = true;
    setAi(null); setAiErr(null);
    supabase.from("ai_biz_reports").select("content,created_at").eq("period_kind", period.kind).eq("period_key", period.key).eq("scope", scopeKey).maybeSingle()
      .then(({ data }) => {
        if (!live) return;
        if (data) setAi({ answer: data.content as AiAnswer, created_at: data.created_at as string });
        else if (past && cur.length) void runAi(false);   // kỳ đã qua: tự lập một lần rồi lưu
      });
    return () => { live = false; };
  }, [rows, period.kind, period.key, scopeKey]);   // eslint-disable-line react-hooks/exhaustive-deps

  const togglePick = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const filtered = !!(lead || sale || picked.size);
  const clear = () => { setLead(""); setSale(""); setPicked(new Set()); };
  const occ = pct(A.rented, A.total), occPrev = pct(P.rented, P.total);
  const dRev = hasPrev ? delta(A.revenue, P.revenue) : null, dPro = hasPrev ? delta(A.profit, P.profit) : null;

  function drill(n: Node) {
    if (n.kind === "lead") { setLead(n.id ?? ""); setSale(""); setPicked(new Set()); }
    else if (n.kind === "sale") { setSale(n.id ?? ""); setPicked(new Set()); }
    else if (n.id) setPicked(new Set([n.id]));
  }
  const toggleOpen = (k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  function rowsOf(nodes: Node[], depth: number): ReactElement[] {
    return nodes.flatMap((n) => {
      const isOpen = open.has(n.key) || n.kind === "lead" && tree.length === 1;
      const me = (
        <tr key={n.key} className={`d${depth}`}>
          <th scope="row">
            {n.kids.length ? <button type="button" className="biz-tg" aria-expanded={isOpen} aria-label={isOpen ? "Thu gọn" : "Mở rộng"} onClick={() => toggleOpen(n.key)}>{isOpen ? "▾" : "▸"}</button> : <span className="biz-tg" />}
            <button type="button" className="biz-nm" title="Lọc theo mục này" onClick={() => drill(n)}>{n.name}</button>
            {n.tag ? <small className="biz-tag">{n.tag}</small> : null}
          </th>
          <td className="num">{n.a.total ? `${n.a.rented}/${n.a.total}` : "–"}</td>
          <td className="num">{pctText(pct(n.a.rented, n.a.total))}</td>
          <td className="num">{n.a.overdue ? money(n.a.overdue) : "–"}</td>
          <td className="num">{money(n.a.revenue)}</td>
          <td className="num">{money(n.a.cost)}</td>
          <td className={"num " + (n.a.profit < 0 ? "neg" : "")}>{money(n.a.profit)}</td>
        </tr>
      );
      return [me, ...(isOpen ? rowsOf(n.kids, depth + 1) : [])];
    });
  }

  if (err) return <div className="error-box" role="alert">{err}</div>;
  if (!rows) return <div className="ai-wait" role="status"><i /><i /><i /> Đang tải số liệu kinh doanh…</div>;

  return (
    <div className="biz">
      <section className="biz-filters" aria-label="Bộ lọc">
        <label><small>Kỳ</small><Combo value={kind} options={KINDS} label="Loại kỳ" onChange={(k) => { setKind(k); setPkey(""); }} /></label>
        <label><small>{KINDS.find(([k]) => k === kind)?.[1]}</small><Combo value={period.key} options={opts.map((p) => [p.key, p.label] as const)} label="Chọn kỳ" onChange={setPkey} /></label>
        <label><small>Lead sale</small><Combo value={lead} options={[["", "Tất cả"], ...[...people.leads.entries()]] as [string, string][]} label="Lead sale" onChange={(v) => { setLead(v); setSale(""); setPicked(new Set()); }} /></label>
        <label><small>Sale</small><Combo value={sale} options={[["", "Tất cả"], ...saleOpts] as [string, string][]} label="Sale" onChange={(v) => { setSale(v); setPicked(new Set()); }} /></label>
        <div className="chips biz-chips" role="group" aria-label="Lọc theo toà">
          <button type="button" className="chip" aria-pressed={!picked.size} onClick={() => setPicked(new Set())}>Tất cả toà</button>
          {buildings.map((b) => (
            <button key={b.building_id} type="button" className="chip" aria-pressed={picked.has(b.building_id)} onClick={() => togglePick(b.building_id)}>
              <i className="biz-sw" style={{ background: colorOf.get(b.building_id) }} />{b.code}
            </button>
          ))}
        </div>
        <div className="biz-scope">
          <small className="muted">{period.label} · {scopeLabel}</small>
          {filtered ? <button type="button" className="btn ghost sm" onClick={clear}>Xoá lọc</button> : null}
        </div>
      </section>

      <div className="ai-cards biz-kpis">
        <article className="ai-card">
          <small>Doanh thu thực thu</small>
          <b className="num">{money(A.revenue)}</b>
          {dRev ? <span className={dRev.tone}>{dRev.text} so với kỳ trước</span> : <span>Chưa có kỳ trước để so</span>}
          {A.deposit ? <em>Cọc nhận {money(A.deposit)}, không tính vào doanh thu</em> : null}
        </article>
        <article className="ai-card">
          <small>Lợi nhuận</small>
          <b className={"num" + (A.profit < 0 ? " neg" : "")}>{money(A.profit)}</b>
          {dPro ? <span className={dPro.tone}>{dPro.text} so với kỳ trước</span> : <span>Chi phí {money(A.cost)}</span>}
          <em>Biên lợi nhuận {pctText(pct(A.profit, A.revenue))}</em>
        </article>
        <article className="ai-card">
          <small>Lấp đầy</small>
          <b className="num">{pctText(occ)}</b>
          <span className={occ == null ? "" : occ >= 85 ? "good" : occ < 70 ? "bad" : ""}>{A.rented}/{A.total} phòng kinh doanh</span>
          <em>{A.active} toà kinh doanh{occPrev != null && occ != null ? ` · kỳ trước ${pctText(occPrev)}` : ""}</em>
        </article>
        <article className="ai-card">
          <small>Công nợ quá hạn</small>
          <b className="num">{money(A.overdue)}</b>
          <span className={A.overdue > 0 ? "bad" : "good"}>{A.overdueN ? `${A.overdueN} hoá đơn` : "Không có hoá đơn quá hạn"}</span>
          {A.dueSoon ? <em>Chưa đến hạn (ngày 3): {money(A.dueSoon)} · {A.dueSoonN} hoá đơn</em> : A.last ? <em>Chốt cuối {mLabel(A.last)}, hạn thu ngày 3</em> : null}
        </article>
      </div>

      <section className="biz-card">
        <header><h3>Doanh thu, chi phí, lợi nhuận</h3><small className="muted">theo tháng, đồng</small></header>
        <div className="ai-legend">
          <span><i style={{ background: CAT[0] }} />Doanh thu</span><span><i style={{ background: CAT[1] }} />Chi phí</span><span><i style={{ background: CAT[2] }} />Lợi nhuận</span>
        </div>
        <MoneyChart data={trend} sel={sel} />
      </section>

      <div className="biz-two">
        <section className="biz-card">
          <header><h3>Phòng đã thuê</h3><small className="muted">cuối tháng</small></header>
          <MiniChart data={trend} kind="rooms" sel={sel} />
        </section>
        <section className="biz-card">
          <header><h3>Tỉ lệ lấp đầy</h3><small className="muted">phòng thuê / phòng kinh doanh</small></header>
          <MiniChart data={trend} kind="occ" sel={sel} />
        </section>
      </div>

      <details className="biz-card biz-data">
        <summary>Bảng số liệu theo tháng</summary>
        <div className="biz-scroll">
          <table className="biz-table">
            <thead><tr><th scope="col">Tháng</th><th scope="col">Doanh thu</th><th scope="col">Chi phí</th><th scope="col">Lợi nhuận</th><th scope="col">Phòng thuê</th><th scope="col">Lấp đầy</th></tr></thead>
            <tbody>
              {trend.map((d) => (
                <tr key={d.month}><th scope="row">{mLabel(d.month)}</th><td className="num">{money(d.revenue)}</td><td className="num">{money(d.cost)}</td>
                  <td className={"num " + (d.profit < 0 ? "neg" : "")}>{money(d.profit)}</td><td className="num">{d.rented}/{d.total}</td><td className="num">{pctText(pct(d.rented, d.total))}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <section className="biz-card">
        <header><h3>Doanh thu theo toà</h3><small className="muted">{period.label} · bấm để lọc</small></header>
        <Donut parts={donut} picked={picked} onPick={togglePick} />
      </section>

      <section className="biz-card">
        <header><h3>Lead sale → Sale → Toà</h3><small className="muted">bấm tên để lọc, bấm ▸ để mở</small></header>
        <div className="biz-scroll">
          <table className="biz-table biz-tree">
            <thead><tr><th scope="col">Phụ trách</th><th scope="col">Phòng</th><th scope="col">Lấp đầy</th><th scope="col">Nợ quá hạn</th><th scope="col">Doanh thu</th><th scope="col">Chi phí</th><th scope="col">Lợi nhuận</th></tr></thead>
            <tbody>{tree.length ? rowsOf(tree, 0) : <tr><td colSpan={7} className="muted">Không có số liệu trong kỳ.</td></tr>}</tbody>
            {tree.length > 1 || tree[0]?.kids.length ? (
              <tfoot><tr><th scope="row">Cộng</th><td className="num">{A.total ? `${A.rented}/${A.total}` : "–"}</td><td className="num">{pctText(occ)}</td><td className="num">{A.overdue ? money(A.overdue) : "–"}</td>
                <td className="num">{money(A.revenue)}</td><td className="num">{money(A.cost)}</td><td className={"num " + (A.profit < 0 ? "neg" : "")}>{money(A.profit)}</td></tr></tfoot>
            ) : null}
          </table>
        </div>
      </section>

      <section className="ai-week biz-ai">
        <header>
          <span className="ai-av"><Spark size={17} /></span>
          <div><b>Phân tích AI · {period.label}</b><small>{ai ? `${scopeLabel} · lập lúc ${new Date(ai.created_at).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })}` : scopeLabel}</small></div>
          <span className="grow" />
          <span className="ai-wact">
            <button type="button" className="btn ghost sm" disabled={aiBusy || !cur.length} onClick={() => runAi(!!ai)}>{aiBusy ? "Đang phân tích…" : ai ? "Phân tích lại" : "Phân tích"}</button>
          </span>
        </header>
        {aiErr ? <div className="error-box" role="alert">{aiErr}</div> : null}
        {aiBusy ? <div className="ai-wait" role="status"><i /><i /><i /> Đang đọc số liệu kỳ này và kỳ trước, khoảng 10–20 giây…</div> : null}
        {!ai && !aiBusy && !aiErr ? <p className="muted biz-empty">{!cur.length ? "Kỳ này chưa có số liệu." : past ? "Đang mở phân tích đã lưu…" : "Kỳ đang chạy. Bấm Phân tích để AI đọc số liệu đến hôm nay."}</p> : null}
        {ai ? <AiAnswerView a={ai.answer} /> : null}
      </section>

      <footer className="biz-notes">
        <p>Doanh thu là tiền thực thu trong tháng: hoá đơn tính theo ngày thu (hoá đơn tháng 12 gồm tiền phòng tháng 12 và điện nước kỳ 11), phiếu thu khách, thu khác. Tiền cọc tách riêng, không tính vào doanh thu.</p>
        <p>Hạn thu ngày 3 hằng tháng. Chưa thu sau ngày 3 là công nợ quá hạn; công nợ tháng đã qua chốt tại cuối tháng. Tiền thu trước 01/11/2026 tính vào tháng 11.</p>
        <p>Tháng 10/2026 lấy số tổng trong sổ thu chi (chưa gồm hoa hồng, thưởng nóng) và chưa có công nợ.</p>
        <p>Chi phí gồm chi phí toà và tiền thuê toà hằng tháng. Toà đang sửa chữa không tính vào phòng kinh doanh.</p>
      </footer>
    </div>
  );
}
