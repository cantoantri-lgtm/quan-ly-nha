-- 183: Quy trình mua hàng (23/12/2026, anh Trí chốt, xem docs/superpowers/specs/2026-12-23-quy-trinh-mua-hang-design.md)
--  Đề nghị mua hàng (Leader → Trưởng phòng) → Đơn mua hàng (nhân viên mua hàng lập, Trưởng phòng duyệt)
--  → Bàn giao, nghiệm thu (người nhận ở công trường: nhân viên hoặc nhà thầu phụ) → Đề nghị thanh toán tham chiếu đơn.
--  * Bỏ khỏi app bước báo giá / duyệt NCC & giá (SQL 108): đề nghị duyệt xong là buy_stage = 'da_chot' (chờ đặt hàng).
--  * Đơn mua hàng = requests.kind 'don_mua_hang' (183a): dùng lại luồng duyệt, số chứng từ DH + YYMM + 4 số.
--    Một NCC, một nơi giao (toà hoặc dự án), một người nhận; gom đề nghị đã duyệt cùng nơi giao.
--  * Nhà thầu phụ: profiles.role 'nha_thau'. app_role() trả null nên không đọc được bảng nào có giá;
--    chỉ đọc / nhận hàng qua po_receive_list, po_receive_lines, po_receipts, po_receive (không có cột giá, NCC).
--  * Ảnh nhận hàng: tệp đính kèm của đơn, tên tệp bắt đầu bằng "nhan-hang-" (người nhận chỉ thấy các tệp này).

-- ========== Nhà thầu phụ không phải nhân sự ==========
create or replace function public.app_role() returns public.user_role
language sql stable security definer set search_path = public as $$
  select role from public.profiles where id = auth.uid() and is_active and role not in ('cong_tac_vien', 'khach_hang', 'nha_thau')
$$;

-- ========== Cột đơn mua hàng ==========
alter table public.requests
  add column if not exists po_receiver_id uuid references public.profiles(id) on delete set null,
  add column if not exists po_deliver_on date,
  add column if not exists po_address text check (char_length(po_address) <= 300),
  add column if not exists po_terms text check (char_length(po_terms) <= 300),
  add column if not exists po_vat_rate numeric check (po_vat_rate is null or po_vat_rate in (0, 5, 8, 10)),
  add column if not exists po_state text check (po_state in ('cho_giao', 'dang_giao', 'da_nhan', 'da_dong')),
  add column if not exists po_received_on date,
  add column if not exists po_close_note text check (char_length(po_close_note) <= 500);
create index if not exists requests_po_receiver on public.requests(po_receiver_id) where kind = 'don_mua_hang';

alter table public.purchase_lines add column if not exists src_line_id uuid references public.purchase_lines(id) on delete set null;

create table if not exists public.purchase_order_requests (
  order_id uuid not null references public.requests(id) on delete cascade,
  request_id uuid not null references public.requests(id) on delete cascade,
  primary key (order_id, request_id)
);
create index if not exists por_request on public.purchase_order_requests(request_id);

create table if not exists public.purchase_receipts (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.requests(id) on delete cascade,
  received_on date not null,
  received_by uuid references public.profiles(id) on delete set null,
  note text check (char_length(note) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists purchase_receipts_order on public.purchase_receipts(order_id, created_at);

create table if not exists public.purchase_receipt_lines (
  receipt_id uuid not null references public.purchase_receipts(id) on delete cascade,
  line_id uuid not null references public.purchase_lines(id) on delete cascade,
  qty numeric(14,2) not null check (qty >= 0),
  bad_note text check (char_length(bad_note) <= 300),   -- có ghi = không đạt (không tính vào số đã nhận)
  primary key (receipt_id, line_id)
);
create index if not exists prl_line on public.purchase_receipt_lines(line_id);

-- ========== Luồng duyệt, nhãn, số chứng từ ==========
create sequence if not exists public.po_doc_seq;

create or replace function public.default_flow(p_kind request_kind) returns text[]
language sql immutable set search_path = public as $$
  select case
    when p_kind = 'mua_hang' then array['leader','truong_phong']
    when p_kind = 'don_mua_hang' then array['truong_phong']
    when p_kind = 'mua_hang_gia' then array['ke_toan','giam_doc']
    when p_kind in ('thanh_toan','tam_ung','loa') then array['leader','truong_phong','ke_toan','giam_doc']
    else array['leader','truong_phong','nhan_su'] end
$$;

create or replace function public.request_label(k request_kind, s text) returns text
language sql immutable set search_path = public as $$
  select case k
    when 'nghi_phep' then case s when 'khong_luong' then 'Nghỉ không lương' else 'Nghỉ phép năm' end
    when 'ra_ngoai'  then 'Làm việc bên ngoài'
    when 'cong_tac'  then 'Đi công tác'
    when 'thanh_toan' then 'Đề nghị thanh toán'
    when 'tam_ung'   then 'Đề nghị tạm ứng'
    when 'loa'       then 'Tờ trình (LOA)'
    when 'mua_hang'  then 'Đề nghị mua hàng'
    when 'don_mua_hang' then 'Đơn mua hàng'
    when 'mua_hang_gia' then 'Duyệt NCC & giá'
  end
$$;

create or replace function public.notif_category(p_type text, p_entity text) returns text
language sql immutable set search_path = public as $$
  select case
    when p_entity is null and p_type = 'khac' then 'he_thong'
    when p_entity in ('task', 'project') and p_type = 'giao_viec' then 'giao_viec'
    when p_entity = 'task' and p_type = 'nhac_viec' then 'nhac_viec'
    when p_entity = 'task' and p_type = 'tre_han' then 'tre_han'
    when p_entity in ('task', 'project') then 'cap_nhat_viec'
    when p_entity in ('request', 'po_receive') then 'de_nghi'
    when p_entity = 'feedback' then 'phan_anh'
    when p_entity = 'bill' or (p_entity = 'building' and p_type in ('nhac_thu_tien', 'cap_nhat_viec')) then 'thu_tien'
    when p_entity in ('building', 'building_meter') then 'toa_nha'
    when p_entity = 'ota_message' then 'tin_nhan_khach'
    when p_entity in ('ota_booking', 'stay') then 'dat_phong'
    when p_entity = 'vat_day' then 'hoa_don_gtgt'
    when p_entity = 'ai_report' then 'bao_cao'
    else 'khac' end
$$;

do $$
declare d text;
begin
  d := pg_get_functiondef('public.tg_requests_doc()'::regprocedure);
  if position(E'    else\n      new.doc_no := null; new.doc_date := null;' in d) = 0 then raise exception 'tg_requests_doc đã khác'; end if;
  execute replace(d, E'    else\n      new.doc_no := null; new.doc_date := null;',
    E'    elsif new.kind = ''don_mua_hang'' then\n      new.doc_no := ''DH'' || to_char(now() at time zone ''Asia/Ho_Chi_Minh'', ''YYMM'') || lpad(nextval(''public.po_doc_seq'')::text, 4, ''0'');\n      new.doc_date := (now() at time zone ''Asia/Ho_Chi_Minh'')::date;\n      new.currency := ''VND'';\n    else\n      new.doc_no := null; new.doc_date := null;');

  d := pg_get_functiondef('public.tg_requests_project_guard()'::regprocedure);
  if position($x$if new.kind not in ('thanh_toan','tam_ung','mua_hang') then$x$ in d) = 0 then raise exception 'tg_requests_project_guard đã khác'; end if;
  d := replace(d, $x$if new.kind not in ('thanh_toan','tam_ung','mua_hang') then$x$, $x$if new.kind not in ('thanh_toan','tam_ung','mua_hang','don_mua_hang') then$x$);
  -- đơn mua hàng: po_save đã kiểm tra dự án theo đề nghị, người mua hàng không cần là thành viên dự án
  if position('if not public.project_can_see(new.project_id) then' in d) = 0 then raise exception 'tg_requests_project_guard đã khác (2)'; end if;
  d := replace(d, 'if not public.project_can_see(new.project_id) then', 'if new.kind <> ''don_mua_hang'' and not public.project_can_see(new.project_id) then');
  execute d;

  d := pg_get_functiondef('public.tg_requests_notify()'::regprocedure);
  if position($x$when new.kind in ('thanh_toan','tam_ung','mua_hang') then ' · '$x$ in d) = 0 then raise exception 'tg_requests_notify đã khác'; end if;
  execute replace(d, $x$when new.kind in ('thanh_toan','tam_ung','mua_hang') then ' · '$x$, $x$when new.kind in ('thanh_toan','tam_ung','mua_hang','don_mua_hang') then ' · '$x$);

  d := pg_get_functiondef('public.storage_path_ok(text, boolean)'::regprocedure);
  if position(E'  if public.app_role() is null then return false; end if;\n  if parts[1] = ''de-nghi'' then' in d) = 0 then raise exception 'storage_path_ok đã khác'; end if;
  execute replace(d, E'  if public.app_role() is null then return false; end if;\n  if parts[1] = ''de-nghi'' then',
    E'  -- ảnh nhận hàng của đơn mua hàng (SQL 183): người nhận (kể cả nhà thầu phụ) xem / tải lên\n'
    || E'  if parts[1] = ''de-nghi'' and coalesce(parts[3], '''') like ''nhan-hang-%'' and public.is_active_user() then\n'
    || E'    select * into rq from public.requests where id = o;\n'
    || E'    if found and rq.kind = ''don_mua_hang'' and rq.status in (''da_duyet'',''hoan_tat'') and rq.po_receiver_id = auth.uid()\n'
    || E'       and (not p_write or rq.po_state in (''cho_giao'',''dang_giao'')) then return true; end if;\n'
    || E'  end if;\n'
    || E'  if public.app_role() is null then return false; end if;\n  if parts[1] = ''de-nghi'' then');
end $$;

-- ========== Giai đoạn đề nghị / đơn ==========
create or replace function public.tg_requests_buy_stage() returns trigger
language plpgsql security definer set search_path = public as $$
declare rpc boolean := coalesce(current_setting('app.buy_rpc', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    if new.kind = 'mua_hang_gia' then raise exception 'Không tạo được phiếu loại này'; end if;
    if new.kind = 'don_mua_hang' and not rpc then raise exception 'Lập đơn mua hàng ở màn hình Đơn mua hàng'; end if;
    new.buy_stage := case when new.kind = 'mua_hang' then 'nhu_cau' end;
    if new.kind <> 'don_mua_hang' then
      new.buy_vendor_id := null; new.po_receiver_id := null; new.po_deliver_on := null; new.po_address := null;
      new.po_terms := null; new.po_vat_rate := null;
    end if;
    new.buy_estimate := null; new.buy_quote_id := null; new.buy_reason := null; new.buy_round := 0;
    new.po_state := null; new.po_received_on := null; new.po_close_note := null;
    return new;
  end if;
  if not rpc then
    new.buy_stage := old.buy_stage; new.buy_estimate := old.buy_estimate; new.buy_vendor_id := old.buy_vendor_id;
    new.buy_quote_id := old.buy_quote_id; new.buy_reason := old.buy_reason; new.buy_round := old.buy_round;
    new.po_receiver_id := old.po_receiver_id; new.po_deliver_on := old.po_deliver_on; new.po_address := old.po_address;
    new.po_terms := old.po_terms; new.po_vat_rate := old.po_vat_rate; new.po_state := old.po_state;
    new.po_received_on := old.po_received_on; new.po_close_note := old.po_close_note;
  end if;
  if new.kind = 'don_mua_hang' and new.status is distinct from old.status then
    if old.status = 'cho_duyet' and new.status = 'da_duyet' then new.po_state := 'cho_giao';
    elsif new.status not in ('da_duyet', 'hoan_tat') then new.po_state := null;
    end if;
  end if;
  if new.kind <> 'mua_hang' or new.buy_stage is null or new.status is not distinct from old.status then return new; end if;
  if old.status = 'cho_duyet' and new.status = 'da_duyet' and new.buy_stage in ('nhu_cau', 'duyet_gia') then
    new.buy_stage := 'da_chot';
  elsif new.buy_stage = 'duyet_gia' and new.status in ('tu_choi', 'tra_lai') then
    new.status := 'da_duyet'; new.buy_stage := 'bao_gia';
  end if;
  return new;
end $$;

-- Ai lập đơn mua hàng: người giữ nhiệm vụ Mua hàng, Quản lý; không ai giữ nhiệm vụ thì người đề nghị
create or replace function public.po_can_create() returns boolean
language sql stable security definer set search_path = public as $$
  select public.app_role() is not null and (public.is_duty('mua_hang') or public.is_manager() or not public.purchase_has_buyer())
$$;

create or replace function public.purchase_stage_notify(p_new requests, p_old requests) returns void
language plpgsql security definer set search_path = public as $$
declare who text; what text; m record;
begin
  select full_name into who from public.profiles where id = p_new.requester_id;
  what := 'Đề nghị mua hàng' || coalesce(' ' || p_new.doc_no, '') || ' · ' || left(coalesce(p_new.reason, ''), 80);
  if p_new.buy_stage = 'da_chot' and p_old.buy_stage is distinct from 'da_chot' then
    perform public.notify(p_new.requester_id, 'khac', 'Đề nghị mua hàng đã duyệt, chờ đặt hàng', what, 'request', p_new.id);
    if public.purchase_has_buyer() then
      for m in select distinct o.profile_id id from public.org_staff o join public.profiles p on p.id = o.profile_id
               where o.duty = 'mua_hang' and p.is_active and o.profile_id <> p_new.requester_id loop
        perform public.notify(m.id, 'khac', 'Cần đặt hàng: lập đơn mua hàng', coalesce(who, '?') || ': ' || what, 'request', p_new.id);
      end loop;
    end if;
  elsif p_old.buy_stage = 'duyet_gia' and p_new.buy_stage = 'bao_gia' then
    perform public.notify(p_new.requester_id, 'khac', 'Chưa duyệt NCC & giá, cần báo giá lại',
      what || coalesce(' — ' || nullif(btrim(p_new.decision_note), ''), ''), 'request', p_new.id);
  end if;
end $$;

-- Đơn duyệt xong: báo người nhận hàng
create or replace function public.tg_requests_po_notify() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind = 'don_mua_hang' and new.status = 'da_duyet' and old.status = 'cho_duyet' and new.po_receiver_id is not null then
    perform public.notify(new.po_receiver_id, 'khac', 'Có đơn hàng cần nhận',
      'Đơn mua hàng ' || coalesce(new.doc_no, '') || ' · ' || public.po_place(new.id)
      || coalesce(' · hẹn giao ' || to_char(new.po_deliver_on, 'DD/MM'), ''), 'po_receive', new.id);
  end if;
  return null;
end $$;

-- Nơi giao của đơn: "MÃ · Tên toà" hoặc "MÃ · Tên dự án (hạng mục)"
create or replace function public.po_place(p_order uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select p.code || ' · ' || p.name || coalesce(' (' || i.name || ')', '') from public.requests r join public.projects p on p.id = r.project_id
       left join public.project_items i on i.id = r.project_item_id where r.id = p_order),
    (select b.code || ' · ' || b.name from public.requests r join public.buildings b on b.id = r.building_id where r.id = p_order),
    'Chưa rõ nơi giao')
$$;

drop trigger if exists requests_po_notify on public.requests;
create trigger requests_po_notify after update of status on public.requests
  for each row execute function public.tg_requests_po_notify();

-- ========== Ai xem được ==========
create or replace function public.can_see_request(p_request uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.app_role() is not null and exists (
    select 1 from public.requests r where r.id = p_request and (
      r.requester_id = auth.uid()
      or (r.status <> 'nhap' and (public.is_manager() or public.is_request_approver(r.id)
           or (public.is_duty('ke_toan') and r.kind in ('thanh_toan','tam_ung','mua_hang','don_mua_hang') and r.status in ('da_duyet','hoan_tat'))))
      or (r.kind = 'loa' and (public.loa_can_use(r.id) or public.loa_linked_visible(r.id)))
      or (r.kind in ('mua_hang','don_mua_hang') and r.status <> 'nhap' and public.purchase_linked_visible(r.id))
      or (r.kind = 'mua_hang' and r.buy_stage in ('bao_gia', 'duyet_gia', 'da_chot') and public.is_duty('mua_hang'))
      -- đề nghị trong đơn: người lập đơn, người duyệt đơn thấy đề nghị
      or (r.kind = 'mua_hang' and exists (select 1 from public.purchase_order_requests l join public.requests o on o.id = l.order_id
            where l.request_id = r.id and (o.requester_id = auth.uid() or (o.status <> 'nhap' and public.is_request_approver(o.id)))))
      -- đơn mua hàng: người nhận (nhân viên) khi đã duyệt, người đề nghị của các đề nghị trong đơn
      or (r.kind = 'don_mua_hang' and r.status in ('da_duyet','hoan_tat') and r.po_receiver_id = auth.uid())
      or (r.kind = 'don_mua_hang' and r.status <> 'nhap' and exists (select 1 from public.purchase_order_requests l join public.requests m on m.id = l.request_id
            where l.order_id = r.id and m.requester_id = auth.uid()))
      or (r.kind = 'cong_tac' and r.status <> 'nhap'
          and (r.traveler_id = auth.uid() or (public.is_duty('nhan_su') and r.status in ('da_duyet','hoan_tat'))))))
$$;

drop policy if exists requests_select_po on public.requests;
create policy requests_select_po on public.requests for select to authenticated
  using (kind in ('mua_hang', 'don_mua_hang') and public.can_see_request(id));

alter table public.purchase_order_requests enable row level security;
revoke all on public.purchase_order_requests from anon, authenticated;
grant select on public.purchase_order_requests to authenticated;
drop policy if exists por_select on public.purchase_order_requests;
create policy por_select on public.purchase_order_requests for select to authenticated
  using (public.can_see_request(order_id) or public.can_see_request(request_id));

alter table public.purchase_receipts enable row level security;
revoke all on public.purchase_receipts from anon, authenticated;
grant select on public.purchase_receipts to authenticated;
drop policy if exists preceipts_select on public.purchase_receipts;
create policy preceipts_select on public.purchase_receipts for select to authenticated using (public.can_see_request(order_id));

alter table public.purchase_receipt_lines enable row level security;
revoke all on public.purchase_receipt_lines from anon, authenticated;
grant select on public.purchase_receipt_lines to authenticated;
drop policy if exists prl_select on public.purchase_receipt_lines;
create policy prl_select on public.purchase_receipt_lines for select to authenticated
  using (exists (select 1 from public.purchase_receipts x where x.id = receipt_id and public.can_see_request(x.order_id)));

-- ========== Việc chờ tôi: đặt hàng, nhận hàng ==========
create or replace function public.my_approval_queue() returns table(request_id uuid, phase text)
language sql stable security definer set search_path = public as $$
  select r.id, 'duyet'::text from public.requests r
   where r.status = 'cho_duyet' and r.requester_id <> auth.uid() and public.app_role() is not null
     and exists (select 1 from (select s.* from public.request_steps s where s.request_id = r.id and s.status = 'cho'
                                order by s.step_no limit 1) cur
                 where cur.approver_id = auth.uid() or (cur.approver_id is null and public.is_manager()))
  union all
  select r.id, 'chi'::text from public.requests r
   where r.status = 'da_duyet' and r.kind in ('thanh_toan','tam_ung') and public.app_role() is not null
     and (public.is_manager() or public.is_duty('ke_toan'))
  union all
  select r.id, 'dat_hang'::text from public.requests r
   where r.kind = 'mua_hang' and r.status = 'da_duyet' and r.buy_stage = 'da_chot' and public.app_role() is not null
     and (public.is_duty('mua_hang') or (r.requester_id = auth.uid() and not public.purchase_has_buyer()))
     and not exists (select 1 from public.purchase_order_requests l join public.requests o on o.id = l.order_id
                     where l.request_id = r.id and o.status not in ('tu_choi', 'da_huy') and coalesce(o.po_state, '') <> 'da_dong')
  union all
  select r.id, 'nhan_hang'::text from public.requests r
   where r.kind = 'don_mua_hang' and r.status = 'da_duyet' and r.po_state in ('cho_giao', 'dang_giao')
     and r.po_receiver_id = auth.uid() and public.app_role() is not null
$$;

-- ========== Đề nghị chờ đặt hàng (để gom vào đơn) ==========
create or replace function public.po_candidates(p_order uuid default null) returns table(
  id uuid, doc_no text, reason text, amount bigint, requester_name text, doc_date date,
  building_id uuid, project_id uuid, project_item_id uuid, place text)
language sql stable security definer set search_path = public as $$
  select r.id, r.doc_no, r.reason, r.amount, p.full_name, r.doc_date, r.building_id, r.project_id, r.project_item_id,
    coalesce((select pj.code || ' · ' || pj.name || coalesce(' (' || i.name || ')', '') from public.projects pj
                left join public.project_items i on i.id = r.project_item_id where pj.id = r.project_id),
             (select b.code || ' · ' || b.name from public.buildings b where b.id = r.building_id), 'Chưa gắn toà / dự án')
  from public.requests r left join public.profiles p on p.id = r.requester_id
  where r.kind = 'mua_hang' and r.status in ('da_duyet', 'hoan_tat') and coalesce(r.buy_stage, 'da_chot') = 'da_chot'
    and public.po_can_create() and (public.is_duty('mua_hang') or public.is_manager() or r.requester_id = auth.uid())
    and not exists (select 1 from public.purchase_order_requests l join public.requests o on o.id = l.order_id
                    where l.request_id = r.id and o.id is distinct from p_order
                      and o.status not in ('tu_choi', 'da_huy') and coalesce(o.po_state, '') <> 'da_dong')
  order by r.doc_date desc nulls last, r.created_at desc
  limit 300
$$;

-- Đơn ↔ đề nghị: truyền id đơn thì trả các đề nghị trong đơn, truyền id đề nghị thì trả các đơn chứa nó
create or replace function public.po_links(p_id uuid) returns table(
  id uuid, kind text, doc_no text, reason text, status text, po_state text, amount bigint, requester_name text, can_open boolean)
language sql stable security definer set search_path = public as $$
  select x.id, x.kind::text, x.doc_no, case when public.can_see_request(x.id) then x.reason end, x.status::text, x.po_state,
    case when public.can_see_request(x.id) then x.amount end, p.full_name, public.can_see_request(x.id)
  from public.purchase_order_requests l
  join public.requests x on x.id = case when l.order_id = p_id then l.request_id else l.order_id end
  left join public.profiles p on p.id = x.requester_id
  where (l.order_id = p_id or l.request_id = p_id) and public.can_see_request(p_id)
  order by x.created_at
$$;

-- ========== Lập / sửa đơn mua hàng ==========
create or replace function public.po_save(p_id uuid, p_vendor uuid, p_requests uuid[], p_building uuid, p_project uuid, p_item uuid,
  p_receiver uuid, p_deliver_on date, p_address text, p_terms text, p_vat numeric, p_reason text, p_lines jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o public.requests; v public.purchase_vendors; m public.requests; rid uuid; nid uuid;
  ln jsonb; i int := 0; sub numeric := 0; q numeric; pr numeric; src uuid; tot bigint; pj uuid := p_project; nm text;
  today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
begin
  if me is null or not public.po_can_create() then raise exception 'Chỉ nhân viên mua hàng hoặc Quản lý lập đơn mua hàng'; end if;
  if p_id is not null then
    select * into o from public.requests where id = p_id for update;
    if not found or o.kind <> 'don_mua_hang' then raise exception 'Không tìm thấy đơn mua hàng'; end if;
    if o.requester_id <> me then raise exception 'Chỉ người lập đơn sửa được đơn này'; end if;
    if o.status not in ('tra_lai', 'tu_choi', 'da_huy') then raise exception 'Đơn đang chờ duyệt hoặc đã duyệt nên chưa sửa được'; end if;
  end if;
  select * into v from public.purchase_vendors where id = p_vendor and is_active;
  if not found then raise exception 'Chọn nhà cung cấp trong danh bạ'; end if;
  if p_item is not null then
    select i.project_id into pj from public.project_items i where i.id = p_item;
    if pj is null or (p_project is not null and pj <> p_project) then raise exception 'Hạng mục không thuộc dự án đã chọn'; end if;
  end if;
  if pj is null and p_building is null then raise exception 'Chọn nơi giao: một toà nhà hoặc một dự án'; end if;
  if pj is not null and p_building is not null then raise exception 'Mỗi đơn chỉ giao về một nơi: chọn toà nhà hoặc dự án'; end if;
  if p_receiver is null then raise exception 'Chọn người nhận hàng'; end if;
  if p_receiver = me then raise exception 'Người lập đơn không làm người nhận hàng. Chọn người ở công trường'; end if;
  if not exists (select 1 from public.profiles where id = p_receiver and is_active and role in ('quan_ly','giam_sat','nhan_vien','nha_thau')) then
    raise exception 'Người nhận phải là nhân viên hoặc nhà thầu phụ đang hoạt động';
  end if;
  if p_vat is not null and p_vat not in (0, 5, 8, 10) then raise exception 'Thuế VAT chỉ nhận 0, 5, 8 hoặc 10%%'; end if;
  if p_deliver_on is not null and p_deliver_on < today - 30 then raise exception 'Ngày hẹn giao không hợp lệ'; end if;
  if p_requests is null or coalesce(cardinality(p_requests), 0) = 0 then raise exception 'Chọn ít nhất một đề nghị mua hàng đã duyệt'; end if;
  foreach rid in array p_requests loop
    select * into m from public.requests where id = rid;
    if not found or m.kind <> 'mua_hang' or m.status not in ('da_duyet', 'hoan_tat') or coalesce(m.buy_stage, 'da_chot') <> 'da_chot' then
      raise exception 'Đề nghị mua hàng % chưa duyệt xong', coalesce(m.doc_no, '?');
    end if;
    if (pj is not null and m.project_id is distinct from pj) or (pj is null and (m.building_id is distinct from p_building or m.project_id is not null)) then
      raise exception 'Đề nghị % giao về nơi khác. Mỗi đơn chỉ gom đề nghị cùng toà hoặc cùng dự án', coalesce(m.doc_no, '?');
    end if;
    if not public.is_duty('mua_hang') and not public.is_manager() and m.requester_id <> me then
      raise exception 'Chỉ nhân viên mua hàng hoặc Quản lý lập đơn mua hàng';
    end if;
    select x.doc_no into nm from public.purchase_order_requests l join public.requests x on x.id = l.order_id
     where l.request_id = rid and x.id is distinct from p_id and x.status not in ('tu_choi', 'da_huy') and coalesce(x.po_state, '') <> 'da_dong' limit 1;
    if found then raise exception 'Đề nghị % đã có trong đơn mua hàng %', coalesce(m.doc_no, '?'), coalesce(nm, '?'); end if;
  end loop;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then raise exception 'Nhập ít nhất một mặt hàng'; end if;
  if jsonb_array_length(p_lines) > 200 then raise exception 'Đơn tối đa 200 dòng hàng'; end if;
  for ln in select value from jsonb_array_elements(p_lines) loop
    i := i + 1;
    if char_length(btrim(coalesce(ln->>'item_name', ''))) not between 1 and 300 then raise exception 'Dòng %: nhập tên hàng', i; end if;
    begin q := (ln->>'quantity')::numeric; pr := (ln->>'unit_price')::numeric; src := nullif(ln->>'src_line_id', '')::uuid;
    exception when others then raise exception 'Dòng %: số lượng hoặc đơn giá không hợp lệ', i; end;
    if q is null or q <= 0 then raise exception 'Dòng %: số lượng phải lớn hơn 0', i; end if;
    if pr is null or pr < 0 then raise exception 'Dòng %: nhập đơn giá', i; end if;
    if src is not null and not exists (select 1 from public.purchase_lines s where s.id = src and s.request_id = any(p_requests)) then
      raise exception 'Dòng %: dòng gốc không thuộc đề nghị đã chọn', i;
    end if;
    sub := sub + round(q * pr);
  end loop;
  tot := round(sub * (1 + coalesce(p_vat, 0) / 100.0));

  perform set_config('app.buy_rpc', 'on', true);
  if p_id is null then
    insert into public.requests (kind, reason, amount, start_date, building_id, project_id, project_item_id, payee, bank_info,
      buy_vendor_id, po_receiver_id, po_deliver_on, po_address, po_terms, po_vat_rate)
    values ('don_mua_hang', coalesce(nullif(btrim(p_reason), ''), 'Đơn mua hàng ' || v.name), tot, today,
      case when pj is null then p_building end, pj, p_item, v.name,
      nullif(concat_ws(' · ', nullif(v.bank_account, ''), nullif(v.bank_name, ''), nullif(v.bank_holder, '')), ''),
      v.id, p_receiver, p_deliver_on, nullif(btrim(p_address), ''), nullif(btrim(p_terms), ''), p_vat)
    returning id into nid;
  else
    update public.requests set reason = coalesce(nullif(btrim(p_reason), ''), 'Đơn mua hàng ' || v.name), amount = tot,
      building_id = case when pj is null then p_building end, project_id = pj, project_item_id = p_item,
      payee = v.name, bank_info = nullif(concat_ws(' · ', nullif(v.bank_account, ''), nullif(v.bank_name, ''), nullif(v.bank_holder, '')), ''),
      buy_vendor_id = v.id, po_receiver_id = p_receiver, po_deliver_on = p_deliver_on, po_address = nullif(btrim(p_address), ''),
      po_terms = nullif(btrim(p_terms), ''), po_vat_rate = p_vat
    where id = p_id;
    delete from public.purchase_lines where request_id = p_id;
    delete from public.purchase_order_requests where order_id = p_id;
    nid := p_id;
  end if;
  insert into public.purchase_order_requests (order_id, request_id) select nid, x from unnest(p_requests) x on conflict do nothing;
  i := 0;
  for ln in select value from jsonb_array_elements(p_lines) loop
    i := i + 1;
    insert into public.purchase_lines (request_id, line_no, item_name, spec, unit, quantity, unit_price, note, src_line_id)
    values (nid, i, btrim(ln->>'item_name'), nullif(btrim(coalesce(ln->>'spec', '')), ''), nullif(btrim(coalesce(ln->>'unit', '')), ''),
      (ln->>'quantity')::numeric, round((ln->>'unit_price')::numeric), nullif(btrim(coalesce(ln->>'note', '')), ''), nullif(ln->>'src_line_id', '')::uuid);
  end loop;
  perform set_config('app.buy_rpc', 'off', true);
  if p_id is not null then perform public.resubmit_request(nid); end if;
  return nid;
end $$;

-- ========== Người nhận ==========
create or replace function public.po_set_receiver(p_order uuid, p_receiver uuid) returns void
language plpgsql security definer set search_path = public as $$
declare o public.requests;
begin
  select * into o from public.requests where id = p_order for update;
  if not found or o.kind <> 'don_mua_hang' then raise exception 'Không tìm thấy đơn mua hàng'; end if;
  if not (o.requester_id = auth.uid() or public.is_manager()) or public.app_role() is null then raise exception 'Chỉ người lập đơn hoặc Quản lý đổi người nhận'; end if;
  if o.po_state in ('da_nhan', 'da_dong') or o.status not in ('cho_duyet', 'da_duyet') then raise exception 'Đơn đã nhận đủ, đã đóng hoặc chưa gửi duyệt'; end if;
  if p_receiver is null or p_receiver = o.requester_id then raise exception 'Người lập đơn không làm người nhận hàng'; end if;
  if not exists (select 1 from public.profiles where id = p_receiver and is_active and role in ('quan_ly','giam_sat','nhan_vien','nha_thau')) then
    raise exception 'Người nhận phải là nhân viên hoặc nhà thầu phụ đang hoạt động';
  end if;
  perform set_config('app.buy_rpc', 'on', true); perform set_config('app.step_flow', 'on', true);
  update public.requests set po_receiver_id = p_receiver where id = p_order;
  perform set_config('app.buy_rpc', 'off', true); perform set_config('app.step_flow', 'off', true);
  if o.status = 'da_duyet' then
    perform public.notify(p_receiver, 'khac', 'Có đơn hàng cần nhận',
      'Đơn mua hàng ' || coalesce(o.doc_no, '') || ' · ' || public.po_place(o.id) || coalesce(' · hẹn giao ' || to_char(o.po_deliver_on, 'DD/MM'), ''),
      'po_receive', o.id);
  end if;
end $$;

-- Đơn tôi cần nhận (nhân viên, nhà thầu phụ); Quản lý thấy mọi đơn đang giao
create or replace function public.po_receive_list() returns table(
  id uuid, doc_no text, place text, address text, deliver_on date, po_state text, receiver_name text, buyer_name text,
  line_count int, approved_at timestamptz, received_on date)
language sql stable security definer set search_path = public as $$
  select r.id, r.doc_no, public.po_place(r.id), r.po_address, r.po_deliver_on, r.po_state,
    (select full_name from public.profiles where id = r.po_receiver_id), (select full_name from public.profiles where id = r.requester_id),
    (select count(*)::int from public.purchase_lines l where l.request_id = r.id), r.decided_at, r.po_received_on
  from public.requests r
  where r.kind = 'don_mua_hang' and r.status in ('da_duyet', 'hoan_tat') and public.is_active_user()
    and (r.po_receiver_id = auth.uid() or (public.app_role() is not null and public.is_manager()))
  order by (r.po_state in ('cho_giao', 'dang_giao')) desc, r.po_deliver_on nulls last, r.created_at desc
  limit 300
$$;

create or replace function public.po_can_receive(p_order uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_active_user() and exists (select 1 from public.requests r where r.id = p_order and r.kind = 'don_mua_hang'
    and r.status in ('da_duyet', 'hoan_tat') and (r.po_receiver_id = auth.uid() or (public.app_role() is not null and public.is_manager())))
$$;

-- Dòng hàng để nhận: không có đơn giá, thành tiền, NCC
create or replace function public.po_receive_lines(p_order uuid) returns table(
  line_id uuid, line_no int, item_name text, spec text, unit text, quantity numeric, received numeric, bad numeric)
language sql stable security definer set search_path = public as $$
  select l.id, l.line_no, l.item_name, l.spec, l.unit, l.quantity,
    coalesce((select sum(x.qty) from public.purchase_receipt_lines x where x.line_id = l.id and x.bad_note is null), 0),
    coalesce((select sum(x.qty) from public.purchase_receipt_lines x where x.line_id = l.id and x.bad_note is not null), 0)
  from public.purchase_lines l
  where l.request_id = p_order and (public.po_can_receive(p_order) or public.can_see_request(p_order))
  order by l.line_no
$$;

-- Các lần nhận hàng của đơn
create or replace function public.po_receipts(p_order uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id, 'received_on', x.received_on, 'note', x.note, 'created_at', x.created_at,
      'by_name', (select full_name from public.profiles where id = x.received_by),
      'lines', (select coalesce(jsonb_agg(jsonb_build_object('line_id', y.line_id, 'item_name', l.item_name, 'unit', l.unit, 'qty', y.qty, 'bad_note', y.bad_note)
                  order by l.line_no), '[]'::jsonb)
                from public.purchase_receipt_lines y join public.purchase_lines l on l.id = y.line_id where y.receipt_id = x.id))
    order by x.created_at), '[]'::jsonb)
  from public.purchase_receipts x
  where x.order_id = p_order and (public.po_can_receive(p_order) or public.can_see_request(p_order))
$$;

-- Ghi một lần nhận hàng
create or replace function public.po_receive(p_order uuid, p_date date, p_lines jsonb, p_note text) returns uuid
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); o public.requests; ln jsonb; l public.purchase_lines; q numeric; bad text; got numeric;
  rid uuid; d date := coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date); n_ok int := 0; n_bad int := 0; done boolean; who text; m record;
begin
  select * into o from public.requests where id = p_order for update;
  if not found or o.kind <> 'don_mua_hang' then raise exception 'Không tìm thấy đơn mua hàng'; end if;
  if not public.is_active_user() or not (o.po_receiver_id = me or (public.app_role() is not null and public.is_manager())) then
    raise exception 'Chỉ người nhận ghi trên đơn hoặc Quản lý xác nhận nhận hàng';
  end if;
  if o.status <> 'da_duyet' or o.po_state not in ('cho_giao', 'dang_giao') then raise exception 'Đơn chưa duyệt, đã nhận đủ hoặc đã đóng'; end if;
  if d > (now() at time zone 'Asia/Ho_Chi_Minh')::date then raise exception 'Ngày nhận không được sau hôm nay'; end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then raise exception 'Nhập số lượng nhận'; end if;
  insert into public.purchase_receipts (order_id, received_on, received_by, note) values (p_order, d, me, nullif(btrim(coalesce(p_note, '')), ''))
  returning id into rid;
  for ln in select value from jsonb_array_elements(p_lines) loop
    select * into l from public.purchase_lines where id = nullif(ln->>'line_id', '')::uuid and request_id = p_order;
    if not found then raise exception 'Dòng hàng không thuộc đơn này'; end if;
    begin q := coalesce((ln->>'qty')::numeric, 0); exception when others then raise exception 'Món "%": số lượng không hợp lệ', l.item_name; end;
    bad := nullif(btrim(coalesce(ln->>'bad_note', '')), '');
    if q < 0 then raise exception 'Món "%": số lượng không được âm', l.item_name; end if;
    if q = 0 and bad is null then continue; end if;
    if bad is null then
      select coalesce(sum(x.qty), 0) into got from public.purchase_receipt_lines x where x.line_id = l.id and x.bad_note is null;
      if got + q > l.quantity then
        raise exception 'Món "%": nhận quá số lượng đặt (đặt %, đã nhận %)', l.item_name, trim(to_char(l.quantity, 'FM999G999D99')), trim(to_char(got, 'FM999G999D99'));
      end if;
      n_ok := n_ok + 1;
    else
      n_bad := n_bad + 1;
    end if;
    insert into public.purchase_receipt_lines (receipt_id, line_id, qty, bad_note) values (rid, l.id, q, left(bad, 300));
  end loop;
  if n_ok + n_bad = 0 then raise exception 'Nhập số lượng nhận cho ít nhất một món'; end if;
  done := not exists (select 1 from public.purchase_lines l2 where l2.request_id = p_order
            and l2.quantity > coalesce((select sum(x.qty) from public.purchase_receipt_lines x where x.line_id = l2.id and x.bad_note is null), 0));
  perform set_config('app.buy_rpc', 'on', true); perform set_config('app.step_flow', 'on', true);
  update public.requests set po_state = case when done then 'da_nhan' else 'dang_giao' end,
    po_received_on = case when done then d else po_received_on end where id = p_order;
  perform set_config('app.buy_rpc', 'off', true); perform set_config('app.step_flow', 'off', true);
  select full_name into who from public.profiles where id = me;
  for m in select o.requester_id id union select x.requester_id from public.purchase_order_requests pl join public.requests x on x.id = pl.request_id where pl.order_id = p_order loop
    continue when m.id = me;
    perform public.notify(m.id, 'khac',
      case when n_bad > 0 then 'Nhận hàng có món không đạt' when done then 'Đã nhận đủ hàng' else 'Đã nhận một phần hàng' end,
      'Đơn mua hàng ' || coalesce(o.doc_no, '') || ' · ' || public.po_place(o.id) || ' · ' || coalesce(who, '?')
      || ' nhận ' || n_ok || ' món' || case when n_bad > 0 then ', ' || n_bad || ' món không đạt' else '' end, 'request', o.id);
  end loop;
  return rid;
end $$;

-- Đóng đơn khi NCC không giao tiếp
create or replace function public.po_close(p_order uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare o public.requests;
begin
  select * into o from public.requests where id = p_order for update;
  if not found or o.kind <> 'don_mua_hang' then raise exception 'Không tìm thấy đơn mua hàng'; end if;
  if public.app_role() is null or not (o.requester_id = auth.uid() or public.is_manager()) then raise exception 'Chỉ người lập đơn hoặc Quản lý đóng đơn'; end if;
  if o.status <> 'da_duyet' or o.po_state not in ('cho_giao', 'dang_giao') then raise exception 'Chỉ đóng được đơn đã duyệt chưa nhận đủ'; end if;
  if char_length(btrim(coalesce(p_note, ''))) < 5 then raise exception 'Ghi lý do đóng đơn (ít nhất 5 ký tự)'; end if;
  perform set_config('app.buy_rpc', 'on', true); perform set_config('app.step_flow', 'on', true);
  update public.requests set po_state = 'da_dong', po_close_note = left(btrim(p_note), 500) where id = p_order;
  perform set_config('app.buy_rpc', 'off', true); perform set_config('app.step_flow', 'off', true);
  if o.po_receiver_id is not null and o.po_receiver_id <> auth.uid() then
    perform public.notify(o.po_receiver_id, 'khac', 'Đơn hàng đã đóng, không giao tiếp',
      'Đơn mua hàng ' || coalesce(o.doc_no, '') || ' · ' || left(btrim(p_note), 120), 'po_receive', o.id);
  end if;
end $$;

-- Nhắc đơn quá ngày hẹn giao mà chưa nhận đủ (chạy hằng ngày)
create or replace function public.po_overdue_notify() returns void
language plpgsql security definer set search_path = public as $$
declare o record; today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date; what text;
begin
  for o in select r.* from public.requests r where r.kind = 'don_mua_hang' and r.status = 'da_duyet'
             and r.po_state in ('cho_giao', 'dang_giao') and r.po_deliver_on < today loop
    what := 'Đơn mua hàng ' || coalesce(o.doc_no, '') || ' · ' || public.po_place(o.id) || ' · hẹn giao ' || to_char(o.po_deliver_on, 'DD/MM')
      || ', trễ ' || (today - o.po_deliver_on) || ' ngày';
    perform public.notify(o.requester_id, 'khac', 'Đơn mua hàng quá hạn giao', what, 'request', o.id, 'po-tre-' || o.id || '-' || today || '-mua');
    perform public.notify(o.po_receiver_id, 'khac', 'Đơn mua hàng quá hạn giao', what, 'po_receive', o.id, 'po-tre-' || o.id || '-' || today || '-nhan');
  end loop;
end $$;
revoke execute on function public.po_overdue_notify() from public, anon, authenticated;

do $$ begin
  perform cron.unschedule('nhac-don-mua-hang-tre') where exists (select 1 from cron.job where jobname = 'nhac-don-mua-hang-tre');
  perform cron.schedule('nhac-don-mua-hang-tre', '45 1 * * *', 'select public.po_overdue_notify()');   -- 8:45 giờ VN
end $$;

-- ========== Thanh toán tham chiếu đơn mua hàng ==========
create or replace function public.tg_requests_purchase_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.kind <> 'thanh_toan' then new.purchase_id := null; return new; end if;
  if new.purchase_id is not null and (tg_op = 'INSERT' or new.purchase_id is distinct from old.purchase_id) then
    if not exists (select 1 from public.requests p where p.id = new.purchase_id and p.kind in ('mua_hang', 'don_mua_hang') and p.status in ('da_duyet','hoan_tat')) then
      raise exception 'Chỉ tham chiếu được đơn mua hàng đã duyệt';
    end if;
    if auth.uid() is not null and not public.can_see_request(new.purchase_id) then
      raise exception 'Bạn không xem được đơn mua hàng này';
    end if;
  end if;
  return new;
end $$;

-- Giá trị đã nhận đạt của đơn (gồm VAT)
create or replace function public.po_received_value(p_order uuid) returns bigint
language sql stable security definer set search_path = public as $$
  select round(coalesce(sum(round(x.qty * l.unit_price)), 0) * (1 + coalesce(r.po_vat_rate, 0) / 100.0))::bigint
  from public.requests r left join public.purchase_lines l on l.request_id = r.id
  left join public.purchase_receipt_lines x on x.line_id = l.id and x.bad_note is null
  where r.id = p_order group by r.po_vat_rate
$$;

drop function if exists public.purchase_pickable();
create function public.purchase_pickable() returns table(
  id uuid, doc_no text, reason text, amount bigint, requester_name text, doc_date date, building_id uuid,
  project_id uuid, project_item_id uuid, payee text, bank_info text, tax_code text, vendor_name text, po_state text,
  received_value bigint, paid bigint, pending bigint, loa_id uuid)
language sql stable security definer set search_path = public as $$
  select p.id, p.doc_no, p.reason, p.amount, pr.full_name, p.doc_date, p.building_id, p.project_id, p.project_item_id, p.payee,
    p.bank_info, v.tax_code, v.name, p.po_state, public.po_received_value(p.id),
    coalesce((select sum(q.amount) from public.requests q where q.purchase_id = p.id and q.kind = 'thanh_toan' and q.status in ('da_duyet','hoan_tat')), 0)::bigint,
    coalesce((select sum(q.amount) from public.requests q where q.purchase_id = p.id and q.kind = 'thanh_toan' and q.status = 'cho_duyet'), 0)::bigint,
    null::uuid
  from public.requests p left join public.profiles pr on pr.id = p.requester_id left join public.purchase_vendors v on v.id = p.buy_vendor_id
  where p.kind = 'don_mua_hang' and p.status in ('da_duyet','hoan_tat') and public.can_see_request(p.id)
  order by p.doc_date desc nulls last, p.created_at desc
  limit 300
$$;

revoke execute on function public.po_save(uuid, uuid, uuid[], uuid, uuid, uuid, uuid, date, text, text, numeric, text, jsonb),
  public.po_set_receiver(uuid, uuid), public.po_receive(uuid, date, jsonb, text), public.po_close(uuid, text),
  public.po_receive_list(), public.po_receive_lines(uuid), public.po_receipts(uuid), public.po_candidates(uuid), public.po_links(uuid),
  public.po_can_create(), public.po_can_receive(uuid), public.po_received_value(uuid), public.purchase_pickable(), public.po_place(uuid) from public, anon;
grant execute on function public.po_save(uuid, uuid, uuid[], uuid, uuid, uuid, uuid, date, text, text, numeric, text, jsonb),
  public.po_set_receiver(uuid, uuid), public.po_receive(uuid, date, jsonb, text), public.po_close(uuid, text),
  public.po_receive_list(), public.po_receive_lines(uuid), public.po_receipts(uuid), public.po_candidates(uuid), public.po_links(uuid),
  public.po_can_create(), public.po_can_receive(uuid), public.po_received_value(uuid), public.purchase_pickable(), public.po_place(uuid) to authenticated;
