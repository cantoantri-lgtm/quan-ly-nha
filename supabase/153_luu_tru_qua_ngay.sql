-- 153: khách lưu trú qua ngày, đợt 1 (anh Trí chốt 11/12/2026).
-- ezCloud lo kênh bán và giá; app lo vận hành tại toà: đơn lưu trú, lịch phòng, nhận/trả phòng, thu tiền chuyển khoản.
--  * Chức năng phân quyền "Khách lưu trú qua ngày" (luu_tru): Xem (1) / Sửa (2), kèm quyền trên toà.
--  * Admin hỗ trợ sale: building_members.ho_tro = true. Làm được mọi việc như sale ở toà được gán
--    (can_edit_building), không tính doanh số (báo cáo theo Sale bỏ qua người hỗ trợ).
--  * Bảng giá đêm theo loại phòng: room_types.nightly_price, tên loại phòng bên OTA: room_types.ota_names.
--    Chỉ Leader sale trở lên sửa (room_type_set_night).
--  * Đơn lưu trú: stays. Nguồn truc_tiep (khách trực tiếp, trả trước khi nhận phòng), booking (trả khi nhận phòng),
--    agoda / trip (đã trả cho nền tảng, kế toán xác nhận ở đợt 2). Giá OTA lấy theo email; đơn trực tiếp lấy theo
--    bảng giá đêm; sale không sửa giá, Leader sale trở lên sửa (stay_set_amount).
--  * Thu tiền chỉ bằng chuyển khoản: mã LT + 10 ký tự trên QR; SePay khớp tự động (apply_bank_transfer) hoặc
--    sale bấm "Đã nhận chuyển khoản" (stay_mark_paid). Khi thu: ghi nightly_revenues (doanh thu theo ngày thu).
--  * Đơn OTA (ota_bookings, SQL 146) tự tạo đơn lưu trú "Chờ xếp phòng"; email huỷ / đổi tự cập nhật.
--  * Một phòng có thể nhận 2 đơn trùng đêm: chỉ cảnh báo, không chặn.

-- ---------- quyền ----------
insert into public.perm_features (code, name, note, max_level, sort) values
  ('luu_tru', 'Khách lưu trú qua ngày',
   'Xem: lịch phòng, đơn lưu trú. Sửa: tạo đơn, xếp phòng, nhận và trả phòng, ghi nhận chuyển khoản, khai báo lưu trú (ở toà được gán).', 2, 14)
on conflict (code) do nothing;
insert into public.perm_matrix (group_code, feature, level) values
  ('nhan_vien_kd', 'luu_tru', 2), ('leader_kd', 'luu_tru', 2), ('admin', 'luu_tru', 2), ('pho_giam_doc', 'luu_tru', 2), ('ke_toan', 'luu_tru', 1)
on conflict do nothing;

alter table public.building_members add column if not exists ho_tro boolean not null default false;
comment on column public.building_members.ho_tro is 'Admin hỗ trợ sale: thao tác như sale ở toà này, không tính doanh số';

create or replace function public.can_edit_building(b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_manage_building(b)
      or (public.app_role() is not null and exists (
            select 1 from public.building_members m
            left join public.org_staff o on o.profile_id = m.user_id
            left join public.departments d on d.id = o.department_id
            where m.building_id = b and m.user_id = auth.uid() and (m.ho_tro or d.code = 'KD')))
$$;

-- người hỗ trợ không phải sale phụ trách toà: báo cáo theo Sale bỏ qua
do $$
declare d text := pg_get_functiondef('public.report_building_sales()'::regprocedure);
  a text := 'where m.building_id = b.id' || E'\n  ) s on true';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong report_building_sales'; end if;
  execute replace(d, a, 'where m.building_id = b.id and not m.ho_tro' || E'\n  ) s on true');
end $$;

create or replace function public.luu_tru_can_op(b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.app_role() is not null and public.can_edit_building(b)
     and (public.perm_level('luu_tru') >= 2 or public.is_manager()
          or exists (select 1 from public.building_members m where m.building_id = b and m.user_id = auth.uid() and m.ho_tro))
$$;
create or replace function public.luu_tru_can_view(b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.app_role() is not null and (public.luu_tru_can_op(b)
     or (public.perm_level('luu_tru') >= 1 and (public.can_access_building(b) or public.is_payer() or public.is_lead_up())))
$$;

-- ---------- bảng giá đêm theo loại phòng ----------
alter table public.room_types add column if not exists nightly_price numeric check (nightly_price is null or nightly_price >= 0);
alter table public.room_types add column if not exists ota_names text[] not null default '{}';

create or replace function public.room_type_set_night(p_type uuid, p_price numeric, p_ota_names text[]) returns void
language plpgsql security definer set search_path = public as $$
declare t public.room_types;
begin
  select * into t from public.room_types where id = p_type;
  if not found then raise exception 'Không tìm thấy loại phòng'; end if;
  if not (public.is_lead_up() and public.luu_tru_can_view(t.building_id)) then
    raise exception 'Chỉ Leader sale trở lên sửa bảng giá đêm';
  end if;
  if p_price is not null and p_price < 0 then raise exception 'Giá không hợp lệ'; end if;
  update public.room_types set nightly_price = round(p_price),
    ota_names = coalesce((select array_agg(distinct btrim(x)) from unnest(coalesce(p_ota_names, '{}')) x where btrim(x) <> ''), '{}')
  where id = p_type;
end $$;

-- ---------- đơn lưu trú ----------
create table if not exists public.stays (
  id uuid primary key default gen_random_uuid(),
  building_id uuid not null references public.buildings(id),
  room_id uuid references public.rooms(id) on delete set null,
  room_type_id uuid references public.room_types(id) on delete set null,
  ota_room_type text,
  source text not null check (source in ('truc_tiep', 'booking', 'agoda', 'trip', 'khac')),
  ota_booking_id uuid unique references public.ota_bookings(id) on delete set null,
  ota_code text,
  guest_name text not null check (char_length(guest_name) between 1 and 120),
  guest_phone text,
  guests int not null default 1 check (guests between 1 and 20),
  checkin date not null,
  checkout date not null,
  nights int generated always as (checkout - checkin) stored,
  amount numeric not null check (amount >= 0),
  commission numeric not null default 0 check (commission >= 0),
  pay_mode text not null check (pay_mode in ('truoc', 'tai_quay', 'nen_tang')),
  status text not null default 'da_xep' check (status in ('cho_xep', 'da_xep', 'dang_o', 'da_tra', 'huy')),
  paid_status text not null default 'chua_thu' check (paid_status in ('chua_thu', 'da_thu')),
  paid_at timestamptz, paid_via text check (paid_via in ('chuyen_khoan', 'ck_tay', 'nen_tang')), paid_by uuid references public.profiles(id), txn_ref text,
  pay_code text not null unique default ('LT' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 10))),
  checked_in_at timestamptz, checked_in_by uuid references public.profiles(id),
  checked_out_at timestamptz, checked_out_by uuid references public.profiles(id),
  note text check (note is null or char_length(note) <= 1000),
  history jsonb not null default '[]',
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (checkout > checkin)
);
create index if not exists stays_building_dates on public.stays(building_id, checkin, checkout);
create index if not exists stays_room on public.stays(room_id);

create table if not exists public.stay_guests (
  stay_id uuid not null references public.stays(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  primary key (stay_id, tenant_id)
);

alter table public.bank_transactions add column if not exists stay_id uuid references public.stays(id) on delete set null;

alter table public.stays enable row level security;
alter table public.stay_guests enable row level security;
revoke all on public.stays, public.stay_guests from anon, authenticated;
grant select on public.stays, public.stay_guests to authenticated;
drop policy if exists stays_select on public.stays;
create policy stays_select on public.stays for select to authenticated using (public.luu_tru_can_view(building_id));
drop policy if exists stay_guests_select on public.stay_guests;
create policy stay_guests_select on public.stay_guests for select to authenticated
  using (exists (select 1 from public.stays s where s.id = stay_id and public.luu_tru_can_view(s.building_id)));

-- ghi lịch sử đơn
create or replace function public.stay_log(p_hist jsonb, p_what text) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(p_hist, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
    'at', to_char(now() at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI'),
    'by', coalesce((select full_name from public.profiles where id = auth.uid()), 'Hệ thống'), 'what', p_what))
$$;

-- số đơn khác trùng đêm trên cùng phòng (chỉ để cảnh báo)
create or replace function public.stay_overlaps(p_room uuid, p_in date, p_out date, p_except uuid default null) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from public.stays s
  where s.room_id = p_room and s.status in ('cho_xep', 'da_xep', 'dang_o') and s.id is distinct from p_except
    and s.checkin < p_out and s.checkout > p_in
$$;

create or replace function public.stay_room_ok(p_building uuid, p_room uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.rooms r where r.id = p_room and r.building_id = p_building and r.rent_mode = 'dem') then
    raise exception 'Phòng không thuộc toà hoặc chưa đặt Thuê theo đêm';
  end if;
end $$;

-- tạo đơn khách trực tiếp: giá = giá đêm của loại phòng × số đêm
create or replace function public.stay_create_direct(p_building uuid, p_room uuid, p_checkin date, p_checkout date,
  p_guest_name text, p_phone text, p_guests int, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.rooms; price numeric; s public.stays; ov int;
begin
  if not public.luu_tru_can_op(p_building) then raise exception 'Bạn không có quyền tạo đơn lưu trú ở toà này'; end if;
  perform public.stay_room_ok(p_building, p_room);
  if p_checkin is null or p_checkout is null or p_checkout <= p_checkin then raise exception 'Ngày trả phòng phải sau ngày nhận phòng'; end if;
  if p_checkout - p_checkin > 60 then raise exception 'Đơn lưu trú tối đa 60 đêm'; end if;
  if char_length(btrim(coalesce(p_guest_name, ''))) < 2 then raise exception 'Nhập tên khách'; end if;
  select * into r from public.rooms where id = p_room;
  select nightly_price into price from public.room_types where id = r.room_type_id;
  if price is null or price <= 0 then
    raise exception 'Loại phòng % chưa có giá đêm. Leader sale nhập ở mục Bảng giá đêm.', coalesce(r.room_type, r.code);
  end if;
  ov := public.stay_overlaps(p_room, p_checkin, p_checkout);
  insert into public.stays (building_id, room_id, room_type_id, source, guest_name, guest_phone, guests, checkin, checkout, amount, pay_mode, status, note, history)
  values (p_building, p_room, r.room_type_id, 'truc_tiep', btrim(p_guest_name), nullif(btrim(coalesce(p_phone, '')), ''), greatest(coalesce(p_guests, 1), 1),
    p_checkin, p_checkout, price * (p_checkout - p_checkin), 'truoc', 'da_xep', nullif(btrim(coalesce(p_note, '')), ''),
    public.stay_log('[]', 'Tạo đơn khách trực tiếp, phòng ' || r.code))
  returning * into s;
  return jsonb_build_object('id', s.id, 'overlaps', ov);
end $$;

create or replace function public.stay_assign_room(p_stay uuid, p_room uuid) returns int
language plpgsql security definer set search_path = public as $$
declare s public.stays; r public.rooms; oldc text; ov int;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền xếp phòng ở toà này'; end if;
  if s.status not in ('cho_xep', 'da_xep', 'dang_o') then raise exception 'Đơn đã trả phòng hoặc đã huỷ'; end if;
  perform public.stay_room_ok(s.building_id, p_room);
  if p_room = s.room_id then return 0; end if;
  select * into r from public.rooms where id = p_room;
  select code into oldc from public.rooms where id = s.room_id;
  ov := public.stay_overlaps(p_room, s.checkin, s.checkout, s.id);
  update public.stays set room_id = p_room, room_type_id = coalesce(s.room_type_id, r.room_type_id),
    status = case when s.status = 'cho_xep' then 'da_xep' else s.status end, updated_at = now(),
    history = public.stay_log(s.history, case when oldc is null then 'Xếp phòng ' || r.code else 'Đổi phòng ' || oldc || ' → ' || r.code end)
  where id = s.id;
  if s.status = 'dang_o' then
    update public.rooms set status = 'dang_o' where id = p_room;
    if s.room_id is not null and not exists (select 1 from public.stays x where x.room_id = s.room_id and x.status = 'dang_o' and x.id <> s.id) then
      update public.rooms set status = 'trong' where id = s.room_id and status = 'dang_o';
    end if;
  end if;
  return ov;
end $$;

-- sửa giá: Leader sale trở lên, khi đơn chưa thu
create or replace function public.stay_set_amount(p_stay uuid, p_amount numeric, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not (public.is_lead_up() and public.luu_tru_can_view(s.building_id)) then raise exception 'Chỉ Leader sale trở lên sửa giá đơn'; end if;
  if s.paid_status = 'da_thu' then raise exception 'Đơn đã thu tiền, không sửa giá được'; end if;
  if p_amount is null or p_amount < 0 then raise exception 'Số tiền không hợp lệ'; end if;
  if char_length(btrim(coalesce(p_reason, ''))) < 5 then raise exception 'Ghi lý do sửa giá (ít nhất 5 ký tự)'; end if;
  update public.stays set amount = round(p_amount), updated_at = now(),
    history = public.stay_log(s.history, 'Sửa giá ' || to_char(s.amount, 'FM999G999G999') || ' → ' || to_char(round(p_amount), 'FM999G999G999') || ': ' || btrim(p_reason))
  where id = s.id;
end $$;

-- ghi nhận đã thu (dùng chung cho SePay và bấm tay): doanh thu đêm theo ngày thu
create or replace function public.stay_record_paid(p_stay uuid, p_via text, p_at timestamptz, p_ref text, p_by uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays;
begin
  select * into s from public.stays where id = p_stay for update;
  update public.stays set paid_status = 'da_thu', paid_at = p_at, paid_via = p_via, paid_by = p_by, txn_ref = p_ref, updated_at = now(),
    history = public.stay_log(s.history, case p_via when 'chuyen_khoan' then 'Ngân hàng báo có ' else 'Xác nhận đã nhận chuyển khoản ' end || to_char(s.amount, 'FM999G999G999') || ' đ')
  where id = s.id;
  if s.amount > 0 then
    insert into public.nightly_revenues (building_id, room_id, revenue_date, nights, guests, source, amount, note, created_by)
    values (s.building_id, s.room_id, (p_at at time zone 'Asia/Ho_Chi_Minh')::date, greatest(s.nights, 1), greatest(s.guests, 1),
      case s.source when 'truc_tiep' then 'Khách trực tiếp' when 'booking' then 'Booking.com' when 'agoda' then 'Agoda' when 'trip' then 'Trip.com' else 'Khác' end,
      s.amount, 'Đơn lưu trú ' || s.pay_code || coalesce(' · ' || s.ota_code, ''), p_by);
  end if;
end $$;
revoke execute on function public.stay_record_paid(uuid, text, timestamptz, text, uuid) from public, anon, authenticated;

create or replace function public.stay_mark_paid(p_stay uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays;
begin
  select * into s from public.stays where id = p_stay;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền ghi nhận thu tiền ở toà này'; end if;
  if s.paid_status = 'da_thu' then raise exception 'Đơn đã thu tiền'; end if;
  if s.status = 'huy' then raise exception 'Đơn đã huỷ'; end if;
  if s.pay_mode = 'nen_tang' then raise exception 'Đơn Agoda / Trip.com: khách đã trả cho nền tảng, kế toán xác nhận khi tiền về'; end if;
  perform public.stay_record_paid(s.id, 'ck_tay', now(), null, auth.uid());
end $$;

-- nhận phòng: cần phòng, ít nhất 1 khách có giấy tờ; khách trực tiếp phải trả trước
create or replace function public.stay_checkin(p_stay uuid, p_tenants uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays; n int;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền nhận phòng ở toà này'; end if;
  if s.status not in ('cho_xep', 'da_xep') then raise exception 'Đơn không ở trạng thái chờ nhận phòng'; end if;
  if s.room_id is null then raise exception 'Xếp phòng trước khi nhận phòng'; end if;
  if s.pay_mode = 'truoc' and s.paid_status <> 'da_thu' then
    raise exception 'Khách trực tiếp phải chuyển khoản đủ % đ trước khi nhận phòng', to_char(s.amount, 'FM999G999G999');
  end if;
  select count(*) into n from public.tenants t where t.id = any(coalesce(p_tenants, '{}')) and t.building_id = s.building_id;
  if n = 0 or n <> coalesce(array_length(p_tenants, 1), 0) then raise exception 'Cần giấy tờ của từng khách lưu trú'; end if;
  insert into public.stay_guests (stay_id, tenant_id) select s.id, x from unnest(p_tenants) x on conflict do nothing;
  update public.stays set status = 'dang_o', checked_in_at = now(), checked_in_by = auth.uid(), guests = greatest(s.guests, n), updated_at = now(),
    history = public.stay_log(s.history, 'Nhận phòng, ' || n || ' khách')
  where id = s.id;
  update public.rooms set status = 'dang_o' where id = s.room_id;
end $$;

create or replace function public.stay_checkout(p_stay uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền trả phòng ở toà này'; end if;
  if s.status <> 'dang_o' then raise exception 'Đơn chưa nhận phòng'; end if;
  if s.pay_mode in ('truoc', 'tai_quay') and s.paid_status <> 'da_thu' then
    raise exception 'Đơn chưa thu tiền (% đ). Thu chuyển khoản trước khi trả phòng.', to_char(s.amount, 'FM999G999G999');
  end if;
  update public.stays set status = 'da_tra', checked_out_at = now(), checked_out_by = auth.uid(), updated_at = now(),
    history = public.stay_log(s.history, 'Trả phòng')
  where id = s.id;
  if not exists (select 1 from public.stays x where x.room_id = s.room_id and x.status = 'dang_o' and x.id <> s.id) then
    update public.rooms set status = 'trong' where id = s.room_id and status = 'dang_o';
  end if;
end $$;

-- danh sách khách đang lưu trú để khai báo với công an (có số giấy tờ đầy đủ)
create or replace function public.stay_guest_register(p_building uuid, p_date date)
returns table(room_code text, full_name text, id_type text, id_number text, nationality text, date_of_birth date,
  id_address text, checkin date, checkout date, source text, pay_code text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.luu_tru_can_op(p_building) then raise exception 'Bạn không có quyền xem danh sách khai báo lưu trú'; end if;
  return query
  select r.code, t.full_name, t.id_type, t.id_number, t.nationality, t.date_of_birth, t.id_address, s.checkin, s.checkout, s.source, s.pay_code
  from public.stays s join public.stay_guests g on g.stay_id = s.id join public.tenants t on t.id = g.tenant_id
  left join public.rooms r on r.id = s.room_id
  where s.building_id = p_building and s.status in ('dang_o', 'da_tra') and s.checkin <= p_date and s.checkout > p_date
  order by r.code, t.full_name;
end $$;

-- ---------- SePay: nội dung có mã LT… thì khớp đơn lưu trú ----------
create or replace function public.stay_apply_transfer(p_provider text, p_provider_id text, p_account text, p_amount numeric,
  p_content text, p_time timestamptz, p_raw jsonb, p_code text, p_ref text) returns text
language plpgsql security definer set search_path = public as $$
declare s public.stays; res text; txn bigint; u uuid; rm text;
begin
  select * into s from public.stays where pay_code = p_code;
  if s.id is null then res := 'khong_khop';
  elsif s.paid_status = 'da_thu' or s.status = 'huy' then res := 'da_thu_truoc';
  elsif p_amount < s.amount then res := 'lech_so_tien';
  else res := 'khop'; end if;
  insert into public.bank_transactions (provider, provider_id, account_no, amount, content, txn_time, stay_id, result, raw)
  values (p_provider, p_provider_id, p_account, p_amount, p_content, p_time, s.id, res, p_raw) returning id into txn;
  if s.id is not null and res = 'khop' then
    perform public.stay_record_paid(s.id, 'chuyen_khoan', coalesce(p_time, now()), p_ref, null);
  end if;
  if s.id is not null and res in ('khop', 'lech_so_tien') then
    select code into rm from public.rooms where id = s.room_id;
    for u in select m.user_id from public.building_members m where m.building_id = s.building_id loop
      perform public.notify(u, 'nhac_thu_tien',
        case res when 'khop' then 'Khách lưu trú đã chuyển khoản' else 'Khách lưu trú chuyển thiếu' end,
        coalesce('Phòng ' || rm || ' · ', '') || s.guest_name || ' · nhận ' || to_char(p_amount, 'FM999G999G999') || ' đ'
          || case res when 'lech_so_tien' then ' / cần ' || to_char(s.amount, 'FM999G999G999') || ' đ' else '' end,
        'building', s.building_id, 'cklt:' || txn || ':' || u);
    end loop;
  end if;
  return res;
end $$;
revoke execute on function public.stay_apply_transfer(text, text, text, numeric, text, timestamptz, jsonb, text, text) from public, anon, authenticated;

do $$
declare d text := pg_get_functiondef('public.apply_bank_transfer(text,text,text,numeric,text,timestamptz,jsonb)'::regprocedure);
  a1 text := 'kcode text;'; a2 text := $q$return 'trung_giao_dich';
  end if;$q$;
begin
  if position(a1 in d) = 0 or position(a2 in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong apply_bank_transfer'; end if;
  d := replace(d, a1, 'kcode text; lcode text;');
  d := replace(d, a2, a2 || $q$
  lcode := substring(norm from 'LT[0-9A-F]{10}');
  if code is null and kcode is null and lcode is not null then
    return public.stay_apply_transfer(p_provider, p_provider_id, p_account, p_amount, p_content, p_time, p_raw, lcode, v_ref);
  end if;$q$);
  execute d;
end $$;

-- ---------- đơn OTA → đơn lưu trú ----------
create or replace function public.tg_ota_bookings_stay() returns trigger
language plpgsql security definer set search_path = public as $$
declare s public.stays; src text; rt text; tid uuid; o text := lower(coalesce(new.ota, ''));
begin
  if new.building_id is null then return new; end if;
  src := case when o like '%booking%' then 'booking' when o like '%agoda%' then 'agoda' when o like '%trip%' then 'trip' else 'khac' end;
  rt := new.room_lines -> 0 ->> 'room_type';
  select t.id into tid from public.room_types t
   where t.building_id = new.building_id and exists (select 1 from unnest(t.ota_names) n where lower(n) = lower(coalesce(rt, ''))) limit 1;
  select * into s from public.stays where ota_booking_id = new.id;
  if s.id is null then
    if new.status = 'huy' or new.checkin is null or new.checkout is null or new.checkout <= new.checkin then return new; end if;
    insert into public.stays (building_id, room_type_id, ota_room_type, source, ota_booking_id, ota_code, guest_name, guests, checkin, checkout,
      amount, commission, pay_mode, status, created_by, history)
    values (new.building_id, tid, rt, src, new.id, new.code, coalesce(nullif(btrim(new.guest_name), ''), 'Khách OTA'), greatest(coalesce(new.guests, 1), 1),
      new.checkin, new.checkout, coalesce(new.total, 0), coalesce(new.commission, 0),
      case when src in ('agoda', 'trip') then 'nen_tang' else 'tai_quay' end, 'cho_xep', null,
      public.stay_log('[]', 'Đơn mới từ ' || coalesce(new.ota, 'OTA') || ' (' || new.code || ')'));
    return new;
  end if;
  if new.status = 'huy' then
    if s.status in ('cho_xep', 'da_xep') then
      update public.stays set status = 'huy', updated_at = now(), history = public.stay_log(s.history, 'OTA báo huỷ đơn') where id = s.id;
    else
      update public.stays set history = public.stay_log(s.history, 'OTA báo huỷ nhưng khách đã nhận phòng: kiểm tra') where id = s.id;
    end if;
  elsif s.status in ('cho_xep', 'da_xep') and (new.checkin, new.checkout) is distinct from (s.checkin, s.checkout)
        and new.checkin is not null and new.checkout > new.checkin then
    update public.stays set checkin = new.checkin, checkout = new.checkout,
      amount = case when s.paid_status = 'da_thu' then s.amount else coalesce(new.total, s.amount) end,
      commission = coalesce(new.commission, s.commission), guests = greatest(coalesce(new.guests, s.guests), 1), updated_at = now(),
      history = public.stay_log(s.history, 'OTA đổi ngày ' || to_char(s.checkin, 'DD/MM') || '-' || to_char(s.checkout, 'DD/MM')
        || ' → ' || to_char(new.checkin, 'DD/MM') || '-' || to_char(new.checkout, 'DD/MM'))
    where id = s.id;
  end if;
  return new;
end $$;
revoke execute on function public.tg_ota_bookings_stay() from public, anon, authenticated;
drop trigger if exists ota_bookings_stay on public.ota_bookings;
create trigger ota_bookings_stay after insert or update of status, checkin, checkout, total, building_id on public.ota_bookings
  for each row execute function public.tg_ota_bookings_stay();

-- quyền gọi RPC
do $$
declare f text;
begin
  foreach f in array array[
    'public.room_type_set_night(uuid,numeric,text[])', 'public.stay_create_direct(uuid,uuid,date,date,text,text,integer,text)',
    'public.stay_assign_room(uuid,uuid)', 'public.stay_set_amount(uuid,numeric,text)', 'public.stay_mark_paid(uuid)',
    'public.stay_checkin(uuid,uuid[])', 'public.stay_checkout(uuid)', 'public.stay_guest_register(uuid,date)',
    'public.stay_overlaps(uuid,date,date,uuid)', 'public.luu_tru_can_op(uuid)', 'public.luu_tru_can_view(uuid)'] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ---------- 89CMT8: 5 phòng trống chuyển sang thuê theo đêm ----------
update public.rooms r set rent_mode = 'dem'
  from public.buildings b
 where b.id = r.building_id and b.code = '89CMT8' and r.code in ('102', '201', '302', '601', 'G01') and r.status = 'trong';
