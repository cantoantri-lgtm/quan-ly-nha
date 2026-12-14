// Edge Function: trợ lý báo cáo AI (theo bảng phân quyền, chức năng Báo cáo AI).
// AI không tự viết truy vấn. Hàm này gọi các hàm SQL ai_* bằng phiên của chính người hỏi
// (Postgres kiểm tra quyền), rồi gửi số liệu đã tổng hợp cho Gemini phân tích.
// Không gửi tên/điện thoại/CCCD khách thuê, không gửi lương.
// Body: { mode: "chat", question, chat_id?, context?: { building?, project?, label? } }
//       { mode: "weekly", force? }
//       { mode: "biz", kind, key, label, from, to, prev_from, prev_to, scope, scope_label, buildings?, force? } (Báo cáo kinh doanh)
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Phân tích cần suy luận nên để mức "low". Đổi được qua secret GEMINI_MODEL_BAO_CAO.
const MODELS = (Deno.env.get("GEMINI_MODEL_BAO_CAO") ?? "gemini-3.6-flash:low,gemini-3.8-flash:low,gemini-3.5-flash-lite")
  .split(",").map((s) => s.trim()).filter(Boolean)
  .map((s) => { const [model, level] = s.split(":"); return { model, level }; });

const SOURCES = ["Phòng & lấp đầy", "Hợp đồng & CCCD", "Điện các phòng & toà", "Doanh thu & công nợ", "Chi phí & ngân sách", "Công việc & dự án", "Lưu trú qua ngày"];
const PRIORITIES = ["thap", "binh_thuong", "cao", "gap"];
const HOURLY_LIMIT = 40;

const SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING", description: "Tiêu đề ngắn của câu hỏi, tối đa 60 ký tự" },
    summary: { type: "STRING", description: "Kết luận chính 1–3 câu, có con số" },
    kpis: {
      type: "ARRAY", description: "2–4 chỉ số chính",
      items: {
        type: "OBJECT",
        properties: {
          label: { type: "STRING" },
          value: { type: "STRING", description: "Đã định dạng, VD '82,5%', '125,4 tr', '12 phòng'" },
          note: { type: "STRING", description: "So sánh ngắn, VD '−3,2 điểm so với T10' hoặc rỗng" },
          tone: { type: "STRING", enum: ["good", "bad", "neutral"] },
        },
        required: ["label", "value", "note", "tone"],
      },
    },
    chart: {
      type: "OBJECT",
      properties: {
        type: { type: "STRING", enum: ["bar", "line", "none"] },
        title: { type: "STRING" },
        unit: { type: "STRING", description: "Đơn vị trục, VD 'triệu đ', '%', 'phòng'" },
        labels: { type: "ARRAY", items: { type: "STRING" } },
        series: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: { name: { type: "STRING" }, values: { type: "ARRAY", items: { type: "NUMBER" } } },
            required: ["name", "values"],
          },
        },
      },
      required: ["type", "title", "unit", "labels", "series"],
    },
    tables: {
      type: "ARRAY", description: "1–2 bảng số liệu, luôn có ít nhất 1 bảng",
      items: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          columns: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: { name: { type: "STRING" }, numeric: { type: "BOOLEAN", description: "Cột số (căn phải)" } },
              required: ["name", "numeric"],
            },
          },
          rows: { type: "ARRAY", items: { type: "ARRAY", items: { type: "STRING" } }, description: "Mỗi dòng là mảng ô đã định dạng, đủ số cột" },
          total: { type: "ARRAY", items: { type: "STRING" }, description: "Dòng tổng cộng đủ số cột, hoặc mảng rỗng" },
        },
        required: ["title", "columns", "rows", "total"],
      },
    },
    causes: { type: "ARRAY", items: { type: "STRING" }, description: "Nguyên nhân, mỗi ý 1 câu, dựa trên số liệu" },
    solutions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          text: { type: "STRING", description: "Giải pháp cụ thể, có con số hoặc phòng/toà nếu có" },
          task_title: { type: "STRING", description: "Tên việc ngắn bắt đầu bằng động từ, để tạo việc; rỗng nếu không phù hợp" },
          building: { type: "STRING", description: "Mã toà liên quan hoặc rỗng" },
          priority: { type: "STRING", enum: PRIORITIES },
          due_in_days: { type: "INTEGER", description: "Số ngày nên hoàn thành, 1–30" },
        },
        required: ["text", "task_title", "building", "priority", "due_in_days"],
      },
    },
    sources: { type: "ARRAY", items: { type: "STRING", enum: SOURCES } },
    followups: { type: "ARRAY", items: { type: "STRING" }, description: "2–3 câu hỏi tiếp gợi ý, ngắn" },
  },
  required: ["title", "summary", "kpis", "tables", "chart", "causes", "solutions", "sources", "followups"],
};

function vnToday() {
  const d = new Date(Date.now() + 7 * 3600_000);
  return d.toISOString().slice(0, 10);
}
function vnMonday() {
  const d = new Date(Date.now() + 7 * 3600_000);
  const dow = (d.getUTCDay() + 6) % 7; // Thứ 2 = 0
  return new Date(d.getTime() - dow * 86400_000).toISOString().slice(0, 10);
}
function monthsAgo(n: number) {
  const d = new Date(Date.now() + 7 * 3600_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString().slice(0, 10);
}

const RULES = `Quy tắc:
1. Chỉ dùng số liệu trong DỮ LIỆU. Không bịa số, không bịa phòng, không bịa người. Thiếu dữ liệu thì nói rõ "chưa có dữ liệu …" và đề xuất cách ghi nhận.
2. Tiền VNĐ: viết "125,4 tr" (triệu) hoặc "1,2 tỷ"; phần trăm dùng dấu phẩy thập phân. Ngày dạng dd/mm.
3. summary: kết luận trước, có con số. Tối đa 3 câu.
4. causes: nguyên nhân có căn cứ từ số liệu (VD phòng trống lâu, giá niêm yết cao hơn phòng cùng toà, hợp đồng sắp hết, công nợ dồn ở một toà). Không đoán nguyên nhân bên ngoài nếu không có số liệu; nếu nêu giả thuyết thì ghi "có thể".
5. solutions: 2–4 việc cụ thể làm được trong 30 ngày, nêu rõ toà/phòng/số tiền khi có. task_title ngắn, bắt đầu bằng động từ.
6. chart: chọn 1 biểu đồ giúp hiểu nhất. Tiền tính theo triệu đồng (làm tròn 1 chữ số). labels tối đa 12. Không có số liệu phù hợp thì type "none" và mảng rỗng.
7. sources: chỉ các nhóm dữ liệu thực sự dùng.
8. Câu ngắn, tiếng Việt có dấu, giọng báo cáo cho chủ doanh nghiệp. Không dùng gạch ngang dài.
9. Công ty nghỉ Chủ nhật. Phòng cho thuê theo đêm (lưu trú qua ngày) không có hợp đồng tháng. Một toà có thể vừa có phòng thuê tháng vừa có phòng thuê theo đêm (VD 89CMT8): đừng kết luận toà "không có lưu trú qua ngày" khi "Lưu trú qua ngày" có số liệu của toà đó.
10. Câu hỏi ngoài phạm vi số liệu kinh doanh (VD chuyện riêng, lương, thông tin cá nhân khách) thì từ chối lịch sự trong summary, các mảng để rỗng.
11. "Hợp đồng & CCCD" chỉ có trạng thái theo phòng (đã có hợp đồng chưa, đủ giấy tờ chưa, thiếu số / đồng ý lưu / ảnh), không có tên hay số giấy tờ. Trả lời được câu hỏi phòng nào đã / chưa có hợp đồng, phòng nào thiếu CCCD; liệt kê mã phòng theo toà. Không đoán tên khách.
12. "Điện các phòng & toà": kỳ ghi điện hiện tại (current_period), từng toà có số phòng cần ghi, đã ghi, danh sách mã phòng chưa ghi (rooms_not_recorded), kWh từng phòng kỳ này và kỳ trước (room_kwh), và bảng so sánh compare theo kỳ: building_kwh (đồng hồ tổng toà), rooms_kwh (tổng các phòng), diff_kwh và diff_pct (chênh lệch). Câu hỏi về phòng chưa ghi số điện: liệt kê mã phòng theo toà. Phòng tăng hoặc giảm điện bất thường: so kwh_this với kwh_prev (từ 30% trở lên là đáng chú ý). Chênh lệch toà: chỉ kết luận khi complete = true; nếu building_kwh null thì nói toà chưa ghi đồng hồ tổng điện; nếu còn phòng chưa ghi thì nói chênh lệch chưa chính xác. Chênh lệch trên 15% là cao, gợi ý kiểm tra điện khu chung, phòng trống, đồng hồ hoặc câu trộm. Tiền điện = kWh × elec_price.
13. tables: LUÔN có ít nhất 1 bảng số liệu (tối đa 2), kể cả khi đã có kpis và chart. Người dùng nêu dòng/cột cụ thể thì làm đúng các dòng/cột đó, đúng thứ tự và đúng tên cột họ dùng. Không nêu thì tự chọn bảng chi tiết nhất cho câu hỏi (thường dòng là toà, sale, phòng hoặc tháng). Mỗi ô là chuỗi đã định dạng theo quy tắc 2; cột số đặt numeric = true. Số lượng phòng ghi số nguyên. Có thể cộng được thì thêm dòng tổng (total, đủ số cột, ô đầu "Tổng"), không thì total rỗng. Ô không có trong DỮ LIỆU ghi "–" và nói rõ trong summary là chưa có dữ liệu đó. Tối đa 8 cột, 40 dòng; nhiều hơn thì giữ các dòng quan trọng nhất và ghi rõ trong tiêu đề bảng.
14. "Lưu trú qua ngày": toà có phòng thuê theo đêm (khách OTA Booking.com, Trip.com, Expedia và khách trực tiếp). Đọc note trong dữ liệu. Báo cáo doanh số lưu trú: dùng theo_thang (đêm bán, đêm có sẵn, công suất %, doanh thu, hoa hồng OTA, thực nhận, ADR = giá bán bình quân mỗi đêm, RevPAR = doanh thu trên mỗi đêm phòng có sẵn), theo_kenh (so sánh kênh và % hoa hồng), theo_loai_phong (ADR từng loại, so với giá niêm yết nếu có), huy_dat_phong và ti_le_huy, toa.hom_nay (khách đang ở, đến / đi hôm nay, chưa hoàn tất nhận phòng, chưa xếp phòng 7 ngày tới, quá ngày trả chưa trả phòng), toa.tien (khách trả tại chỗ chưa thu, OTA chưa chuyển tiền về). Tháng "đặt trước" là số đã đặt, ghi rõ là chưa chắc chắn; "tháng này" gồm cả đêm đã đặt tới cuối tháng. Doanh thu lưu trú tính theo đêm ở nên có thể khác "Doanh thu & công nợ" (tiền thực thu); khi nói về lưu trú thì dùng số của "Lưu trú qua ngày". Không có tên khách, không đoán tên.`;

// Model bận (503, 500, 502, 504), hết lượt riêng của model (429) hoặc chờ quá lâu: chuyển sang model kế tiếp
const BUSY = [429, 500, 502, 503, 504];
const PER_MODEL_MS = 40_000;

async function callGemini(key: string, contents: unknown[], system: string) {
  let lastErr = "";
  let busy = false;
  for (const { model, level } of MODELS) {
    const t0 = performance.now();
    const generationConfig: Record<string, unknown> = {
      responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0.3, maxOutputTokens: 16384,
    };
    if (level) generationConfig.thinkingConfig = { thinkingLevel: level };
    let res: Response;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig }),
        signal: AbortSignal.timeout(PER_MODEL_MS),
      });
    } catch (e) {
      lastErr = `${model}: ${(e as Error).name === "TimeoutError" ? "quá " + PER_MODEL_MS / 1000 + " giây" : (e as Error).message}`;
      console.error("gemini lỗi", lastErr);
      busy = true;
      continue;
    }
    const body = await res.json().catch(() => ({}));
    const ms = Math.round(performance.now() - t0);
    if (res.ok) {
      const u = body?.usageMetadata ?? {};
      console.log(`gemini ${model}${level ? ":" + level : ""} ${ms}ms in=${u.promptTokenCount} out=${u.candidatesTokenCount} think=${u.thoughtsTokenCount ?? 0}`);
      const text = body?.candidates?.[0]?.content?.parts?.filter((p: { thought?: boolean }) => !p.thought)
        .map((p: { text?: string }) => p.text ?? "").join("") ?? "";
      try { return { model, data: JSON.parse(text) }; } catch {
        lastErr = `${model}: trả kết quả không đọc được`; console.error(lastErr, text.slice(0, 300)); continue;
      }
    }
    lastErr = `${model}: ${res.status} ${body?.error?.message ?? ""}`;
    console.error(`gemini lỗi ${ms}ms`, lastErr);
    if (BUSY.includes(res.status)) { busy = true; continue; }
    if (![400, 403, 404].includes(res.status) || !/model|not found|not supported|permission|thinking|no longer available/i.test(lastErr)) break;
  }
  if (busy) throw new Error("busy:" + lastErr);
  throw new Error(lastErr || "Gemini không trả kết quả");
}

// Làm sạch kết quả AI trước khi lưu/trả về
function clean(d: Record<string, unknown>) {
  const s = (v: unknown, n = 600) => String(v ?? "").slice(0, n);
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  const chart = (d.chart ?? {}) as Record<string, unknown>;
  const labels = arr(chart.labels).map((x) => s(x, 40)).slice(0, 12);
  const series = arr(chart.series).slice(0, 4).map((x: Record<string, unknown>) => ({
    name: s(x?.name, 60),
    values: arr(x?.values).slice(0, labels.length).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)),
  })).filter((x) => x.values.length);
  return {
    title: s(d.title, 80) || "Báo cáo",
    summary: s(d.summary, 900),
    kpis: arr(d.kpis).slice(0, 4).map((k: Record<string, unknown>) => ({
      label: s(k?.label, 50), value: s(k?.value, 30), note: s(k?.note, 80),
      tone: ["good", "bad", "neutral"].includes(String(k?.tone)) ? k.tone : "neutral",
    })),
    tables: arr(d.tables).slice(0, 2).map((t: Record<string, unknown>) => {
      const cols = arr(t?.columns).slice(0, 8).map((c: Record<string, unknown>) => ({ name: s(c?.name, 40), numeric: !!c?.numeric }));
      const row = (r: unknown) => cols.map((_, i) => s(arr(r)[i], 60));
      const total = arr(t?.total);
      return { title: s(t?.title, 100), columns: cols, rows: arr(t?.rows).slice(0, 40).map(row), total: total.length ? row(total) : [] };
    }).filter((t) => t.columns.length && t.rows.length),
    chart: { type: series.length && labels.length && ["bar", "line"].includes(String(chart.type)) ? chart.type : "none",
      title: s(chart.title, 80), unit: s(chart.unit, 20), labels, series },
    causes: arr(d.causes).slice(0, 6).map((x) => s(x, 400)).filter(Boolean),
    solutions: arr(d.solutions).slice(0, 5).map((x: Record<string, unknown>) => ({
      text: s(x?.text, 400), task_title: s(x?.task_title, 120), building: s(x?.building, 20),
      priority: PRIORITIES.includes(String(x?.priority)) ? x.priority : "binh_thuong",
      due_in_days: Math.min(30, Math.max(1, Math.round(Number(x?.due_in_days) || 7))),
    })).filter((x) => x.text),
    sources: [...new Set(arr(d.sources).map(String).filter((x) => SOURCES.includes(x)))],
    followups: arr(d.followups).slice(0, 3).map((x) => s(x, 120)).filter(Boolean),
  };
}

async function loadData(db: SupabaseClient) {
  const from = monthsAgo(11);
  const calls = await Promise.all([
    db.rpc("ai_buildings"),
    db.rpc("ai_occupancy", { p_building: null, p_months: 12 }),
    db.rpc("ai_revenue", { p_from: from, p_to: null, p_building: null }),
    db.rpc("ai_costs", { p_from: from, p_to: null, p_building: null }),
    db.rpc("ai_work"),
    db.rpc("ai_contracts", { p_building: null }),
    db.rpc("ai_electricity", { p_building: null }),
    db.rpc("ai_stays", { p_building: null, p_from: null, p_to: null }),
  ]);
  const err = calls.find((c) => c.error)?.error;
  if (err) throw new Error("db:" + err.message);
  const [b, occ, rev, cost, work, ctr, elec, stays] = calls.map((c) => c.data);
  return { "Danh sách toà": b, "Phòng & lấp đầy": occ, "Hợp đồng & CCCD": ctr, "Điện các phòng & toà": elec, "Doanh thu & công nợ": rev, "Chi phí & ngân sách": cost, "Công việc & dự án": work, "Lưu trú qua ngày": stays };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Chỉ hỗ trợ POST" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: who } = await admin.auth.getUser(token);
  if (!who?.user) return json({ error: "Phiên đăng nhập đã hết, vui lòng đăng nhập lại" }, 401);
  const { data: me } = await admin.from("profiles").select("id,full_name,role,is_active").eq("id", who.user.id).single();
  if (!me?.is_active) return json({ error: "Tài khoản chưa được kích hoạt" }, 403);
  // Quyền theo bảng phân quyền (105): chức năng "Báo cáo AI" mức Xem trở lên
  const { data: lv } = await admin.rpc("perm_level_for", { p_user: me.id, p_feature: "bao_cao_ai" });
  if (Number(lv ?? 0) < 1) return json({ error: "Bạn chưa được quyền dùng trợ lý báo cáo AI" }, 403);

  // Mọi truy vấn số liệu và lưu lịch sử chạy bằng phiên của người hỏi (RLS + ai_guard)
  const db = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  let key = Deno.env.get("GEMINI_API_KEY");
  if (!key) {
    const { data: k } = await admin.rpc("app_secret", { p_name: "gemini_api_key" });
    key = (k as string | null) ?? undefined;
  }
  if (!key) return json({ error: "Tính năng chưa bật: cần cài khoá Gemini (GEMINI_API_KEY) trên Supabase.", code: "no_key" }, 503);

  let body: { mode?: string; question?: string; chat_id?: string; force?: boolean;
    context?: { building?: string; project?: string; label?: string };
    kind?: string; key?: string; label?: string; from?: string; to?: string; prev_from?: string; prev_to?: string;
    scope?: string; scope_label?: string; buildings?: string[] };
  try { body = await req.json(); } catch { return json({ error: "Dữ liệu gửi lên không hợp lệ" }, 400); }
  const mode = body.mode === "weekly" ? "weekly" : body.mode === "biz" ? "biz" : "chat";
  const today = vnToday();

  try {
    // ---------- Nhận định tuần ----------
    if (mode === "weekly") {
      const week = vnMonday();
      if (!body.force) {
        const { data: old } = await db.from("ai_reports").select("week_start,content,created_at").eq("week_start", week).maybeSingle();
        if (old) return json({ week_start: old.week_start, created_at: old.created_at, answer: old.content, cached: true });
      }
      const data = await loadData(db);
      const system = `Bạn là chuyên viên phân tích kinh doanh của Next Living, công ty cho thuê căn hộ dịch vụ và khách sạn tại TP.HCM. Hôm nay ${today}, tuần bắt đầu ${week}.
Nhiệm vụ: lập NHẬN ĐỊNH TUẦN cho chủ doanh nghiệp. Chọn 3 điểm quan trọng nhất trong toàn bộ số liệu (ưu tiên: lấp đầy giảm, phòng trống lâu, công nợ quá hạn, chi phí tăng bất thường, dự án chậm, việc trễ hạn; với lưu trú qua ngày: công suất thấp, đơn huỷ nhiều, khách chưa hoàn tất nhận phòng, tiền OTA chưa về). summary nêu 3 điểm đó gọn trong 3 câu. kpis là 4 chỉ số: lấp đầy, doanh thu tháng, công nợ quá hạn, dự án/việc trễ.
${RULES}`;
      const contents = [{ role: "user", parts: [{ text: `DỮ LIỆU (JSON):\n${JSON.stringify(data)}\n\nLập nhận định tuần.` }] }];
      const { model, data: out } = await callGemini(key, contents, system);
      const answer = { ...clean(out), as_of: today, model };
      const { data: saved, error } = await db.from("ai_reports")
        .upsert({ week_start: week, content: answer, created_by: me.id, created_at: new Date().toISOString() }, { onConflict: "week_start" })
        .select("week_start,created_at").single();
      if (error) console.error("luu ai_reports", error.message);
      return json({ week_start: week, created_at: saved?.created_at ?? new Date().toISOString(), answer, cached: false });
    }

    // ---------- Báo cáo kinh doanh theo kỳ (tháng / quý / năm) ----------
    if (mode === "biz") {
      const kind = ["thang", "quy", "nam"].includes(String(body.kind)) ? String(body.kind) : "thang";
      const pkey = String(body.key ?? "").slice(0, 20);
      const scope = String(body.scope ?? "").slice(0, 400);
      const iso = /^\d{4}-\d{2}-\d{2}$/;
      if (!pkey || ![body.from, body.to, body.prev_from, body.prev_to].every((d) => iso.test(String(d)))) return json({ error: "Kỳ báo cáo không hợp lệ" }, 400);
      if (!body.force) {
        const { data: old } = await db.from("ai_biz_reports").select("content,created_at").eq("period_kind", kind).eq("period_key", pkey).eq("scope", scope).maybeSingle();
        if (old) return json({ answer: old.content, created_at: old.created_at, cached: true });
      }
      const pick = new Set((body.buildings ?? []).map(String));
      const load = async (f: string, t: string) => {
        const { data, error } = await db.rpc("biz_report", { p_from: f, p_to: t });
        if (error) throw new Error("db:" + error.message);
        return ((data ?? []) as Record<string, unknown>[]).filter((r) => !pick.size || pick.has(String(r.building_id)));
      };
      const stays = async (f: string, t: string) => {
        const { data, error } = await db.rpc("ai_stays", { p_building: null, p_from: f, p_to: t });
        if (error) { console.error("ai_stays", error.message); return null; }
        const d = data as Record<string, unknown> & { toa?: { building_id: string; code: string }[] };
        if (!d?.toa?.length) return null;
        const codes = new Set(d.toa.filter((x) => !pick.size || pick.has(String(x.building_id))).map((x) => x.code));
        if (!codes.size) return null;
        const keep = (v: unknown) => (Array.isArray(v) ? v.filter((r: Record<string, unknown>) => codes.has(String(r.toa ?? r.code))) : v);
        return { note: d.note, toa: keep(d.toa), theo_thang: keep(d.theo_thang), theo_kenh: keep(d.theo_kenh), theo_loai_phong: keep(d.theo_loai_phong), huy_dat_phong: keep(d.huy_dat_phong) };
      };
      const [cur, prev, stayCur, stayPrev] = await Promise.all([load(body.from!, body.to!), load(body.prev_from!, body.prev_to!),
        stays(body.from!, body.to!), stays(body.prev_from!, body.prev_to!)]);
      const n = (v: unknown) => Number(v ?? 0);
      const sumBy = (rows: Record<string, unknown>[], keyOf: (r: Record<string, unknown>) => string, label: (r: Record<string, unknown>) => string) => {
        const m = new Map<string, Record<string, number | string>>();
        const months = new Set(rows.map((r) => String(r.month)));
        const last = [...months].sort().pop();
        for (const r of rows) {
          const k = keyOf(r);
          const o = m.get(k) ?? { ten: label(r), doanh_thu: 0, coc_nhan: 0, chi_phi: 0, loi_nhuan: 0, cong_no_qua_han: 0, phai_thu_chua_den_han: 0, phong_thue_cuoi_ky: 0, phong_kinh_doanh: 0 };
          o.doanh_thu = Number(o.doanh_thu) + n(r.revenue); o.coc_nhan = Number(o.coc_nhan) + n(r.revenue_deposit);
          o.chi_phi = Number(o.chi_phi) + n(r.cost); o.loi_nhuan = Number(o.doanh_thu) - Number(o.chi_phi);
          if (String(r.month) === last) {
            o.cong_no_qua_han = Number(o.cong_no_qua_han) + n(r.overdue); o.phai_thu_chua_den_han = Number(o.phai_thu_chua_den_han) + n(r.due_soon);
            o.phong_thue_cuoi_ky = Number(o.phong_thue_cuoi_ky) + n(r.rooms_rented); o.phong_kinh_doanh = Number(o.phong_kinh_doanh) + n(r.rooms_total);
          }
          m.set(k, o);
        }
        return [...m.values()].map((o) => ({ ...o, lap_day_pct: Number(o.phong_kinh_doanh) ? Math.round(1000 * Number(o.phong_thue_cuoi_ky) / Number(o.phong_kinh_doanh)) / 10 : null }));
      };
      const all = (rows: Record<string, unknown>[]) => sumBy(rows, () => "all", () => "Tổng")[0] ?? null;
      const data = {
        ky: body.label, tu: body.from, den: body.to, pham_vi: body.scope_label || "Toàn công ty",
        tong_ky_nay: all(cur), tong_ky_truoc: all(prev),
        theo_thang: sumBy(cur, (r) => String(r.month), (r) => String(r.month).slice(0, 7)),
        theo_toa: sumBy(cur, (r) => String(r.code), (r) => String(r.code)),
        theo_sale: sumBy(cur, (r) => String(r.sale_name ?? "Chưa gán sale"), (r) => String(r.sale_name ?? "Chưa gán sale")),
        theo_lead_sale: sumBy(cur, (r) => String(r.lead_name ?? "-"), (r) => String(r.lead_name ?? "-")),
        luu_tru_qua_ngay_ky_nay: stayCur, luu_tru_qua_ngay_ky_truoc: stayPrev ? { theo_thang: stayPrev.theo_thang, theo_kenh: stayPrev.theo_kenh } : null,
        ghi_chu: [
          "Doanh thu = tiền THỰC THU trong tháng: hoá đơn tính theo ngày thu (hoá đơn tháng 12 gồm tiền phòng T12 và điện nước kỳ T11), phiếu thu khách, thu khác. Tiền cọc (coc_nhan) tách riêng, KHÔNG tính vào doanh thu.",
          "Hạn thu ngày 3 hằng tháng. Chưa thu sau ngày 3 là công nợ quá hạn; ngày 1–3 là phải thu chưa đến hạn. Công nợ tháng đã qua chốt tại cuối tháng đó.",
          "Tháng trước 11/2026 lấy số tổng trong sổ thu chi (BÁO CÁO TỔNG), chưa gồm hoa hồng, thưởng nóng; không có công nợ.",
          "Chi phí gồm chi phí toà và tiền thuê toà hằng tháng.",
        ],
      };
      const system = `Bạn là chuyên viên phân tích kinh doanh của Next Vision (thương hiệu cho thuê Next Living), cho thuê căn hộ dịch vụ tại TP.HCM. Hôm nay ${today}.
Nhiệm vụ: viết BÁO CÁO KINH DOANH kỳ ${body.label} cho chủ doanh nghiệp, phạm vi: ${data.pham_vi}.
summary: 3 câu, nêu doanh thu, lợi nhuận, lấp đầy và so với kỳ trước (nếu kỳ trước có số). kpis: doanh thu, lợi nhuận, lấp đầy, công nợ quá hạn.
causes: vì sao toà hoặc sale tốt/kém (lấp đầy thấp, chi phí thuê cao so với doanh thu, công nợ dồn, khách trả trễ sau ngày 3 làm doanh thu tháng thấp…).
solutions: việc cụ thể theo toà hoặc theo sale, có số. chart: type "none" (trang đã có biểu đồ).
Nếu luu_tru_qua_ngay_ky_nay có số liệu: thêm 1 câu về lưu trú qua ngày trong summary (đêm bán, công suất, doanh thu, kênh chính) và 1 bảng riêng "Lưu trú qua ngày" (dòng là toà hoặc kênh: đêm bán, công suất, doanh thu, hoa hồng OTA, ADR). Doanh thu lưu trú tính theo đêm ở, không cộng lại vào doanh thu thực thu.
Văn viết thẳng, câu ngắn, không sáo rỗng, không mở đầu kiểu "Trong kỳ này". Không dùng gạch ngang dài.
${RULES}`;
      const contents = [{ role: "user", parts: [{ text: `DỮ LIỆU (JSON):\n${JSON.stringify(data)}\n\nViết báo cáo kinh doanh.` }] }];
      const { model, data: out } = await callGemini(key, contents, system);
      const answer = { ...clean(out), as_of: today, model };
      const { data: saved, error } = await db.from("ai_biz_reports")
        .upsert({ period_kind: kind, period_key: pkey, scope, content: answer, created_by: me.id, created_at: new Date().toISOString() }, { onConflict: "period_kind,period_key,scope" })
        .select("created_at").single();
      if (error) console.error("luu ai_biz_reports", error.message);
      return json({ answer, created_at: saved?.created_at ?? new Date().toISOString(), cached: false });
    }

    // ---------- Hỏi đáp ----------
    const question = String(body.question ?? "").trim();
    if (!question) return json({ error: "Chưa có câu hỏi" }, 400);
    if (question.length > 1500) return json({ error: "Câu hỏi quá dài, tối đa 1.500 ký tự" }, 413);

    const { count } = await admin.from("ai_messages").select("id, ai_chats!inner(user_id)", { count: "exact", head: true })
      .eq("role", "user").eq("ai_chats.user_id", me.id).gte("created_at", new Date(Date.now() - 3600_000).toISOString());
    if ((count ?? 0) >= HOURLY_LIMIT) return json({ error: `Đã hỏi ${HOURLY_LIMIT} câu trong 1 giờ. Thử lại sau ít phút.` }, 429);

    const ctx = body.context ?? {};
    let chatId = body.chat_id ?? null;
    let history: { role: string; content: Record<string, unknown> }[] = [];
    if (chatId) {
      const { data: h, error } = await db.from("ai_messages").select("role,content").eq("chat_id", chatId)
        .order("created_at", { ascending: false }).limit(8);
      if (error) return json({ error: "Không mở được cuộc hỏi cũ" }, 404);
      history = (h ?? []).reverse();
    }

    const data = await loadData(db);
    const where = ctx.label || ctx.building || ctx.project
      ? `Người hỏi đang xem: ${[ctx.label, ctx.building && "toà " + ctx.building, ctx.project && "dự án " + ctx.project].filter(Boolean).join(", ")}. Nếu câu hỏi không nói rõ toà/dự án khác thì tập trung vào đây.`
      : "Người hỏi đang ở trang tổng quan, phân tích toàn công ty trừ khi câu hỏi nêu toà/dự án cụ thể.";
    const system = `Bạn là chuyên viên phân tích kinh doanh của Next Living, công ty cho thuê căn hộ dịch vụ và khách sạn tại TP.HCM. Hôm nay ${today}.
Trả lời câu hỏi của chủ doanh nghiệp: thống kê, đánh giá, tìm nguyên nhân, đề xuất giải pháp. ${where}
${RULES}`;
    const contents = [
      ...history.map((m) => ({
        role: m.role === "user" ? "user" : "model",
        parts: [{ text: m.role === "user" ? String(m.content?.text ?? "")
          : JSON.stringify({ summary: m.content?.summary, causes: m.content?.causes, solutions: (m.content?.solutions as { text: string }[] | undefined)?.map((x) => x.text) }) }],
      })),
      { role: "user", parts: [{ text: `DỮ LIỆU (JSON, cập nhật ${today}):\n${JSON.stringify(data)}\n\nCÂU HỎI: ${question}` }] },
    ];
    const { model, data: out } = await callGemini(key, contents, system);
    const answer = { ...clean(out), as_of: today, model };

    if (!chatId) {
      const { data: c, error } = await db.from("ai_chats")
        .insert({ title: answer.title || question.slice(0, 60), context: Object.keys(ctx).length ? ctx : null })
        .select("id").single();
      if (error) throw new Error("db:" + error.message);
      chatId = c.id;
    } else {
      await db.from("ai_chats").update({ updated_at: new Date().toISOString() }).eq("id", chatId);
    }
    await db.from("ai_messages").insert([
      { chat_id: chatId, role: "user", content: { text: question, context: ctx } },
      { chat_id: chatId, role: "assistant", content: answer },
    ]);
    return json({ chat_id: chatId, answer });
  } catch (e) {
    const msg = (e as Error).message;
    console.error("tro-ly-bao-cao", msg);
    if (msg.startsWith("db:")) return json({ error: "Không lấy được số liệu: " + msg.slice(3, 200) }, 403);
    if (msg.startsWith("busy:")) return json({ error: "Máy chủ AI của Google đang quá tải, cả 3 model đều bận. Anh thử lại sau 1–2 phút.", code: "busy" }, 503);
    if (/API key|API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)) return json({ error: "Khoá Gemini không hợp lệ hoặc hết hạn.", code: "bad_key" }, 502);
    if (/quota|RESOURCE_EXHAUSTED|429/i.test(msg)) return json({ error: "Đã dùng hết hạn mức AI tạm thời. Thử lại sau ít phút." }, 429);
    return json({ error: "AI chưa trả lời được: " + msg.slice(0, 300) }, 502);
  }
});
