import { createClient } from "@supabase/supabase-js";

// Khoá công khai (publishable) — an toàn khi để trong code trình duyệt; dữ liệu được bảo vệ bằng RLS.
const URL = import.meta.env.VITE_SUPABASE_URL ?? "https://nbxnupvceeyqqwrabjfc.supabase.co";
const KEY = import.meta.env.VITE_SUPABASE_KEY ?? "sb_publishable_hETTG4G-xty-xj1rm2B3NQ_fILjnDux";

// Khung xem trước website trong trang Cài đặt website (/phong?xem=thu trong iframe): không dùng chung phiên đăng nhập,
// để iframe không ghi vào kho đăng nhập của tab chính (gây tab chính tải lại liên tục).
const isPreviewFrame = typeof window !== "undefined" && window.parent !== window
  && window.location.pathname.startsWith("/phong") && new URLSearchParams(window.location.search).get("xem") === "thu";

// Mọi yêu cầu tới Supabase có hạn chờ: mạng chập chờn thì báo lỗi để thử lại, không treo im lặng.
// Tải tệp lên và Edge Function (AI, gửi tin) được chờ lâu hơn.
export const TIMEOUT_MSG = "Máy chủ chưa phản hồi (mạng chậm hoặc mất kết nối). Kiểm tra mạng rồi thử lại.";
function timedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const ms = /\/functions\/v1\//.test(url) ? 120_000
    : /\/storage\/v1\/object\//.test(url) && (method === "POST" || method === "PUT") ? 120_000 : 30_000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new DOMException(TIMEOUT_MSG, "TimeoutError")), ms);
  const outer = init?.signal;
  if (outer) { if (outer.aborted) ctl.abort(outer.reason); else outer.addEventListener("abort", () => ctl.abort(outer.reason), { once: true }); }
  return fetch(input, { ...init, signal: ctl.signal }).finally(() => clearTimeout(timer));
}

export const supabase = createClient(URL, KEY, {
  global: { fetch: timedFetch },
  auth: isPreviewFrame
    ? { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "neo-nestly-preview" }
    : { persistSession: true, autoRefreshToken: true, storageKey: "neo-nestly-auth" },
});

export const EMAIL_DOMAIN = "neonestly.app";

export function normPhone(p: string) {
  let s = (p ?? "").replace(/[^\d+]/g, "");
  if (s.startsWith("+84")) s = "0" + s.slice(3);
  else if (s.startsWith("84") && s.length === 11) s = "0" + s.slice(2);
  return s;
}
export const phoneToEmail = (p: string) => `${normPhone(p)}@${EMAIL_DOMAIN}`;

/** Đăng xuất trên thiết bị này. Không dùng mặc định "global": nó huỷ phiên ở mọi thiết bị khác,
 *  các tab còn lại vẫn trông như đang đăng nhập nhưng Edge Function trả 401 "phiên đã hết". */
export const signOutHere = () => supabase.auth.signOut({ scope: "local" });

/** Gọi Edge Function quản lý tài khoản; trả lỗi tiếng Việt từ server nếu có.
 *  Phiên bị huỷ (401): thử làm mới một lần; không được thì đăng xuất để người dùng đăng nhập lại. */
export async function callAccountFn<T = unknown>(body: Record<string, unknown>, retried = false): Promise<T> {
  const { data, error } = await supabase.functions.invoke("quan-ly-tai-khoan", { body });
  if (error && (error as { context?: Response }).context?.status === 401) {
    if (!retried) {
      const { data: r } = await supabase.auth.refreshSession();
      if (r.session) return callAccountFn<T>(body, true);
    }
    await signOutHere();
    throw new Error("Phiên đăng nhập đã hết. Anh/chị đăng nhập lại rồi thử lại.");
  }
  if (error) {
    let msg = "Không kết nối được máy chủ. Thử lại sau ít phút.";
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === "function") {
        const j = await ctx.json();
        if (j?.error) msg = j.error;
      }
    } catch { /* giữ thông báo mặc định */ }
    throw new Error(msg);
  }
  return data as T;
}

/** Chuyển lỗi Supabase/Postgres thành câu tiếng Việt dễ hiểu. */
export function friendlyError(e: unknown): string {
  const m = (e as { message?: string })?.message ?? String(e);
  if (/row-level security/i.test(m)) return "Bạn không có quyền thực hiện thao tác này.";
  if (/tenants_id_number_required/i.test(m)) return "Khách ở trọ bắt buộc có số CCCD hoặc hộ chiếu.";
  if (/duplicate key/i.test(m)) return "Dữ liệu bị trùng (mã hoặc số điện thoại đã tồn tại).";
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return "Mất kết nối mạng. Kiểm tra mạng rồi thử lại.";
  if (/TimeoutError|aborted|máy chủ chưa phản hồi/i.test(m) || (e as { name?: string })?.name === "TimeoutError") return TIMEOUT_MSG;
  return m;
}
