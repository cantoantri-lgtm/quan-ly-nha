import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import type { Building, Profile } from "./labels";
import type { Staff } from "./org";

type Ctx = {
  session: Session | null;
  profile: Profile | null;
  buildings: Building[];
  /** Người dùng nội bộ (không gồm Cộng tác viên) */
  people: Profile[];
  /** Tất cả tài khoản, kể cả Cộng tác viên — dùng ở trang Nhân sự */
  allPeople: Profile[];
  myBuildingIds: string[];
  loading: boolean;
  unread: number;
  pendingApprovals: number;
  refreshUnread: () => void;
  reloadBase: () => Promise<void>;
  toast: (msg: string) => void;
  toastMsg: string | null;
  isManager: boolean;
  isSupervisor: boolean;
  /** Cộng tác viên: chỉ xem bản đồ + phòng trống */
  isCollaborator: boolean;
  /** Khách hàng: xem phòng trống (không hoa hồng) và gửi phản ánh */
  isCustomer: boolean;
  /** Nhà thầu phụ (SQL 183): chỉ có mục Nhận hàng */
  isContractor: boolean;
  /** Dòng của tôi trong cơ cấu tổ chức (nếu đã được gán) */
  myStaff: Staff | null;
  /** Có thể đứng trong chuỗi duyệt: Leader, Trưởng phòng trở lên, hoặc giữ nhiệm vụ Nhân sự/Kế toán/Giám đốc */
  isApprover: boolean;
  /** Lead Sale trở lên: Quản lý, Giám sát, hoặc Leader / cấp L2+ trong sơ đồ công ty. Xem được báo cáo */
  isLeadUp: boolean;
  isAccountant: boolean;
  /** Nhân viên phụ trách nhân sự (xác nhận ngày công tác) */
  isHr: boolean;
  /** Được sửa luồng phê duyệt (bảng phân quyền, chức năng luong_duyet mức Sửa). CSDL chặn thật trong approval_flow_save */
  isFlowAdmin: boolean;
  /** Bảng phân quyền (105): mức quyền của tôi theo từng chức năng, 0 Không, 1 Xem, 2 Sửa */
  perms: Record<string, number>;
  /** Có quyền chức năng ở mức tối thiểu (mặc định Xem). Chỉ để ẩn/hiện, CSDL chặn thật */
  can: (feature: PermFeature, level?: 1 | 2) => boolean;
  permGroup: string | null;
  permGroupName: string | null;
  /** Anh Trí hoặc nhóm Admin: mở trang Phân quyền */
  isPermEditor: boolean;
  isPermSuper: boolean;
};

export type PermFeature = "so_do" | "luong" | "ho_so_ns" | "tai_khoan" | "bao_cao" | "bao_cao_ai" | "hd_gtgt" | "tk_nhan_tien" | "website" | "luong_duyet" | "cham_cong" | "dat_phong_ota" | "phong_tro" | "luu_tru";
type MyPerms = { group: string | null; group_name?: string | null; perms: Record<string, number>; editor: boolean; super: boolean };
const NO_PERMS: MyPerms = { group: null, group_name: null, perms: {}, editor: false, super: false };

const SessionContext = createContext<Ctx | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [allPeople, setPeople] = useState<Profile[]>([]);
  const [myBuildingIds, setMyBuildingIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [unread, setUnread] = useState(0);
  const [pendingApprovals, setPending] = useState(0);
  const [myStaff, setMyStaff] = useState<Staff | null>(null);
  const [mp, setMp] = useState<MyPerms>(NO_PERMS);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<number>();
  const userRef = useRef<string | null>(null);   // người đang đăng nhập đã tải dữ liệu nền

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 4000);
  }, []);

  const refreshUnread = useCallback(async () => {
    const { count } = await supabase.from("notifications").select("id", { count: "exact", head: true }).is("read_at", null);
    setUnread(count ?? 0);
    // Số đề nghị đang chờ tôi duyệt (hoặc chờ tôi chi tiền)
    const { data: q } = await supabase.rpc("my_approval_queue");
    setPending(Array.isArray(q) ? q.length : 0);
  }, []);

  const loadBase = useCallback(async (uid: string) => {
    userRef.current = uid;
    const [p, b, ppl, mem, st, fa] = await Promise.all([
      supabase.from("profiles").select("id,full_name,phone,role,is_active,annual_leave_days").eq("id", uid).maybeSingle(),
      supabase.from("buildings").select("*").order("code"),
      supabase.from("profiles").select("id,full_name,phone,role,is_active,annual_leave_days").order("full_name"),
      supabase.from("building_members").select("building_id").eq("user_id", uid),
      supabase.from("org_staff").select("*").eq("profile_id", uid).maybeSingle(),
      supabase.rpc("my_perms"),
    ]);
    setMp((fa.data as MyPerms | null) ?? NO_PERMS);
    setMyStaff((st.data as Staff) ?? null);
    setProfile((p.data as Profile) ?? null);
    setBuildings((b.data as Building[]) ?? []);
    setPeople(((ppl.data as Profile[]) ?? []).filter((x) => x.role !== "khach_hang")); // khách hàng có trang riêng
    setMyBuildingIds(((mem.data as { building_id: string }[]) ?? []).map((m) => m.building_id));
  }, []);

  const reloadBase = useCallback(async () => {
    if (session?.user) await loadBase(session.user.id);
  }, [session, loadBase]);

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data }) => {
      setSession(data.session);
      if (data.session) await loadBase(data.session.user.id);
      setLoading(false);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      // SIGNED_IN còn bắn lại khi quay lại tab hoặc khi tab khác làm mới phiên: chỉ tải lại khi đổi sang người khác,
      // không che cả app bằng màn "Đang tải" (trang đang mở bị dựng lại, mất dữ liệu đang nhập)
      if (event === "SIGNED_IN" && s && s.user.id !== userRef.current) {
        setLoading(true);
        loadBase(s.user.id).finally(() => setLoading(false));
      }
      if (event === "SIGNED_OUT") {
        userRef.current = null;
        setProfile(null); setBuildings([]); setPeople([]); setMyBuildingIds([]); setUnread(0); setPending(0); setMp(NO_PERMS);
      }
    });
    return () => sub.subscription.unsubscribe();
  }, [loadBase]);

  // Thông báo mới hiện ngay (Realtime)
  useEffect(() => {
    if (!session?.user || !profile?.is_active) return;
    refreshUnread();
    const ch = supabase
      .channel("notif-" + session.user.id)
      .on("postgres_changes",
        { event: "INSERT", schema: "public", table: "notifications", filter: `user_id=eq.${session.user.id}` },
        (payload) => {
          const n = payload.new as { title: string; body: string | null };
          setUnread((u) => u + 1);
          toast(n.body ? `${n.title}: ${n.body}` : n.title);
          window.dispatchEvent(new CustomEvent("neo:notification"));
        })
      .subscribe();
    const onFocus = () => refreshUnread();
    window.addEventListener("focus", onFocus);
    return () => { supabase.removeChannel(ch); window.removeEventListener("focus", onFocus); };
  }, [session?.user?.id, profile?.is_active, refreshUnread, toast]);

  const people = useMemo(() => allPeople.filter((x) => x.role !== "cong_tac_vien" && x.role !== "khach_hang" && x.role !== "nha_thau"), [allPeople]);
  const can = useCallback((f: PermFeature, level: 1 | 2 = 1) => (mp.perms?.[f] ?? 0) >= level, [mp]);
  const value = useMemo<Ctx>(() => ({
    session, profile, buildings, people, allPeople, myBuildingIds, loading, unread, pendingApprovals, refreshUnread, reloadBase, toast, toastMsg,
    isManager: profile?.role === "quan_ly",
    isSupervisor: profile?.role === "giam_sat",
    isCollaborator: profile?.role === "cong_tac_vien",
    isCustomer: profile?.role === "khach_hang",
    isContractor: profile?.role === "nha_thau",
    myStaff,
    isApprover: !!myStaff && (myStaff.is_leader || !!myStaff.duty || (myStaff.level ?? 0) >= 3),
    isLeadUp: profile?.role === "quan_ly" || profile?.role === "giam_sat" || (!!myStaff && profile?.role === "nhan_vien" && (myStaff.is_leader || (myStaff.level ?? 0) >= 2)),
    isAccountant: myStaff?.duty === "ke_toan",
    isHr: myStaff?.duty === "nhan_su",
    isFlowAdmin: (mp.perms?.luong_duyet ?? 0) >= 2,
    perms: mp.perms ?? {},
    can,
    permGroup: mp.group,
    permGroupName: mp.group_name ?? null,
    isPermEditor: mp.editor,
    isPermSuper: mp.super,
  }), [session, profile, buildings, people, allPeople, myBuildingIds, loading, unread, pendingApprovals, refreshUnread, reloadBase, toast, toastMsg, myStaff, mp, can]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const c = useContext(SessionContext);
  if (!c) throw new Error("useSession must be inside SessionProvider");
  return c;
}
