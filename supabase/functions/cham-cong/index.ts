// Edge Function: nhận dữ liệu từ máy chấm công ZKTeco theo giao thức Push (ADMS / "Tự động tải dữ liệu").
// Máy gọi https://<app>/iclock/<đường dẫn>?SN=<số máy>; Vercel chuyển tiếp tới hàm này (verify_jwt = false vì máy không có JWT).
// Hỗ trợ 2 kiểu firmware:
//   - Access Control (AC, Push 3.x): POST /iclock/registry → GET /iclock/push → POST /iclock/cdata?table=rtlog
//   - Chấm công (T&A, Push 2.x):     GET /iclock/cdata?options=all → POST /iclock/cdata?table=ATTLOG
// Bảo vệ: máy lạ tự vào danh sách ở trạng thái chưa duyệt (enabled = false), chỉ máy được bật mới lưu lần quẹt;
// có thể khoá theo IP (allowed_ip). Quyền xem do Postgres quyết định (SQL 142).
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const TZ = 7;   // giờ Việt Nam
const text = (body: string, type = "text/plain; charset=utf-8") =>
  new Response(body, { status: 200, headers: { "Content-Type": type } });
const MAX_LINES = 2000;

type Dev = { sn: string; name: string; enabled: boolean; allowed_ip: string | null; registry_code: string; session_id: number; push_mode: string | null; uploads: number };

/** Giờ dạng "YYYY-MM-DD HH:MM:SS" (giờ trên máy = giờ Việt Nam) hoặc số giây nén kiểu ZKTeco */
function toIso(time: string | undefined, packed?: string): string | null {
  if (time && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(time.trim())) return time.trim().replace(" ", "T") + "+07:00";
  if (packed && /^\d+$/.test(packed)) {
    let t = Number(packed);
    const s = t % 60; t = Math.floor(t / 60);
    const mi = t % 60; t = Math.floor(t / 60);
    const h = t % 24; t = Math.floor(t / 24);
    const d = (t % 31) + 1; t = Math.floor(t / 31);
    const mo = (t % 12) + 1; t = Math.floor(t / 12);
    const y = t + 2000;
    const p = (n: number) => String(n).padStart(2, "0");
    return `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:${p(s)}+07:00`;
  }
  return null;
}

/** Tách dòng "key=value\tkey=value" (bỏ tiền tố tên bảng như "transaction ", "user ") */
function kv(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of line.replace(/^[A-Za-z_]+ (?=[A-Za-z_]+=)/, "").split(/\t+/)) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

type Punch = { pin: string; punched_at: string; event: number | null; verify_type: number | null; inout: number | null; valid: boolean };

function parsePunches(body: string): Punch[] {
  const out: Punch[] = [];
  for (const raw of body.split(/\r\n|\n|\r/).slice(0, MAX_LINES)) {
    const line = raw.trim();
    if (!line) continue;
    let pin = "", at: string | null = null, event: number | null = null, verify: number | null = null, inout: number | null = null;
    if (line.includes("=")) {
      const f = kv(line);
      pin = f.pin ?? f.userid ?? f.user_id ?? "";
      at = toIso(f.time ?? f.checktime ?? f.datetime, f.time_second);
      event = f.event != null && f.event !== "" ? Number(f.event) : null;
      verify = f.verifytype != null ? Number(f.verifytype) : f.verified != null ? Number(f.verified) : null;
      inout = f.inoutstatus != null ? Number(f.inoutstatus) : f.status != null ? Number(f.status) : null;
    } else {
      const c = line.split("\t");                  // ATTLOG: PIN \t thời gian \t trạng thái \t kiểu xác thực ...
      pin = (c[0] ?? "").trim();
      at = toIso(c[1]);
      inout = c[2] != null && c[2] !== "" ? Number(c[2]) : null;
      verify = c[3] != null && c[3] !== "" ? Number(c[3]) : null;
    }
    if (!pin || pin === "0" || !at || !/^[A-Za-z0-9_-]{1,24}$/.test(pin)) continue;   // pin 0 = cửa, người lạ, báo động
    // Máy Access Control: mã sự kiện từ 20 trở lên là bị từ chối / báo động (sai giờ, sai thẻ, chống quay vòng…)
    const valid = event == null || (Number.isFinite(event) && event < 20);
    out.push({ pin, punched_at: at, event: Number.isFinite(event as number) ? event : null, verify_type: Number.isFinite(verify as number) ? verify : null, inout: Number.isFinite(inout as number) ? inout : null, valid });
  }
  return out;
}

/** Danh sách người trên máy: AC "user pin=1\tname=..." hoặc T&A "USER PIN=1\tName=..." */
function parseUsers(body: string): { pin: string; device_name: string | null }[] {
  const out = new Map<string, string | null>();
  for (const raw of body.split(/\r\n|\n|\r/).slice(0, MAX_LINES)) {
    const line = raw.trim();
    if (!/^(user|USER)\b/.test(line) && !/(^|\t)pin=/i.test(line)) continue;
    const f = kv(line.replace(/^USER /, "user "));
    const pin = f.pin ?? "";
    if (!pin || pin === "0" || !/^[A-Za-z0-9_-]{1,24}$/.test(pin)) continue;
    out.set(pin, (f.name ?? "").slice(0, 60) || null);
  }
  return [...out].map(([pin, device_name]) => ({ pin, device_name }));
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const at = url.pathname.indexOf("/iclock/");
  const path = at >= 0 ? url.pathname.slice(at + 8).replace(/\/+$/, "").toLowerCase() : "";
  const q = url.searchParams;
  const get = (k: string) => q.get(k) ?? q.get(k.toLowerCase()) ?? q.get(k.toUpperCase()) ?? "";
  const sn = get("SN").trim();
  const body = req.method === "POST" ? (await req.text()).slice(0, 2_000_000) : "";
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(sn)) return text("OK");

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;
  const table = (get("table") || get("tablename")).toLowerCase();

  // Máy: tạo mới ở trạng thái chưa duyệt nếu lạ
  let { data: dev } = await db.from("attendance_devices").select("sn,name,enabled,allowed_ip,registry_code,session_id,push_mode,uploads").eq("sn", sn).maybeSingle<Dev>();
  if (!dev) {
    await db.from("attendance_devices").upsert({ sn, name: `Máy ${sn}` }, { onConflict: "sn", ignoreDuplicates: true });
    dev = (await db.from("attendance_devices").select("sn,name,enabled,allowed_ip,registry_code,session_id,push_mode,uploads").eq("sn", sn).maybeSingle<Dev>()).data;
    if (!dev) return text("OK");
  }
  const blocked = !!dev.allowed_ip && !!ip && !dev.allowed_ip.split(/[\s,;]+/).filter(Boolean).includes(ip);
  const pushver = get("pushver");
  const isAc = path === "registry" || path === "push" || get("DeviceType").toLowerCase() === "acc" || dev.push_mode === "ac" || /^3\./.test(pushver);
  const seen: Record<string, unknown> = { last_seen: new Date().toISOString(), last_ip: ip, last_path: `${req.method} ${path}${table ? " " + table : ""}`.slice(0, 80) };
  if (pushver) seen.push_ver = pushver.slice(0, 20);
  if (path === "registry" || (path === "cdata" && get("c").toLowerCase() === "registry")) seen.push_mode = "ac";
  else if (!dev.push_mode && path === "cdata" && get("options").toLowerCase() === "all" && !isAc) seen.push_mode = "ta";
  await db.from("attendance_devices").update(seen).eq("sn", sn);
  if (blocked) return text("OK");

  // ---- Bắt tay ----
  if (path === "registry" || (path === "cdata" && req.method === "POST" && get("c").toLowerCase() === "registry")) {
    return text(`RegistryCode=${dev.registry_code}\n`);
  }
  if (path === "push") {
    return text([
      "ServerVersion=3.1.1", "ServerName=NeoNestly", "PushVersion=3.1.1", "ErrorDelay=60", "RequestDelay=30",
      "TransTimes=00:00\t12:00", "TransInterval=1", "TransTables=User\tTransaction", "Realtime=1",
      `SessionID=${dev.session_id}`, "TimeoutSec=30", `TimeZone=${TZ}`,
    ].join("\n") + "\n", "application/push; charset=UTF-8");
  }
  if (path === "cdata" && req.method === "GET") {
    if (isAc) {
      if (dev.push_mode !== "ac") return text("OK");   // chưa đăng ký: máy sẽ gọi /iclock/registry
      return text([
        "registry=ok", `RegistryCode=${dev.registry_code}`, "ServerVersion=3.1.1", "ServerName=NeoNestly", "PushProtVer=3.1.1",
        "ErrorDelay=60", "RequestDelay=30", "TransTimes=00:00\t12:00", "TransInterval=1", "TransTables=User\tTransaction",
        "Realtime=1", `SessionID=${dev.session_id}`, "TimeoutSec=30", `TimeZone=${TZ}`,
      ].join("\n") + "\n");
    }
    return text([
      `GET OPTION FROM: ${sn}`, "ATTLOGStamp=None", "OPERLOGStamp=None", "ATTPHOTOStamp=None", "ErrorDelay=60", "Delay=30",
      "TransTimes=00:00;12:00", "TransInterval=1", "TransFlag=TransData AttLog OpLog EnrollUser ChgUser", `TimeZone=${TZ}`,
      "Realtime=1", "Encrypt=None",
    ].join("\n") + "\n");
  }
  if (path === "getrequest" || path === "devicecmd" || path === "ping") return text("OK");

  // ---- Dữ liệu ----
  if (req.method === "POST" && (path === "cdata" || path === "querydata")) {
    if (!dev.enabled) return text("OK");            // máy chưa được duyệt: nhận nhưng không lưu
    const isUserTable = table === "user" || table === "userinfo" || (table === "operlog" && /(^|\n)USER /.test(body)) || (table === "tabledata" && get("tablename").toLowerCase() === "user");
    if (isUserTable) {
      const users = parseUsers(body);
      if (users.length) {
        const { data: known } = await db.from("attendance_users").select("pin").eq("device_sn", sn).in("pin", users.map((u) => u.pin));
        const have = new Set((known ?? []).map((k: { pin: string }) => k.pin));
        const fresh = users.filter((u) => !have.has(u.pin)).map((u) => ({ device_sn: sn, ...u }));
        if (fresh.length) await db.from("attendance_users").insert(fresh);
        for (const u of users.filter((x) => have.has(x.pin) && x.device_name)) {
          await db.from("attendance_users").update({ device_name: u.device_name }).eq("device_sn", sn).eq("pin", u.pin);
        }
      }
      return text("OK");
    }
    if (["rtlog", "attlog", "transaction", ""].includes(table) || path === "querydata") {
      const punches = parsePunches(body);
      if (punches.length) {
        const { error } = await db.from("attendance_logs").upsert(punches.map((p) => ({ device_sn: sn, ...p })), { onConflict: "device_sn,pin,punched_at", ignoreDuplicates: true });
        if (error) { console.error("luu cham cong", error.message); return new Response("ERROR", { status: 500 }); }
        // Mã mới chưa có trong danh sách người trên máy: thêm để gán tài khoản
        const pins = [...new Set(punches.map((p) => p.pin))];
        await db.from("attendance_users").upsert(pins.map((pin) => ({ device_sn: sn, pin })), { onConflict: "device_sn,pin", ignoreDuplicates: true });
        await db.from("attendance_devices").update({ last_upload: new Date().toISOString(), uploads: (dev.uploads ?? 0) + punches.length }).eq("sn", sn);
      }
      return text(table === "attlog" ? `OK: ${punches.length}` : "OK");
    }
    return text("OK");
  }
  return text("OK");
});
