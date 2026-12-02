-- 135 · Trả phòng (check-out) theo QT-NP-01. Chạy sau 135a_tra_phong_enum.sql.
--
-- Bảng "Trả phòng" 3 bước, mở khi đổi phòng "Đang cho thuê" sang trạng thái khác:
--   1. Hiện trạng: ≥ 3 ảnh hiện trạng phòng lúc trả + ảnh biên bản bàn giao quyết toán (2 bên ký) + số điện cuối kèm ảnh đồng hồ.
--   2. Quyết toán: các khoản phát sinh (hoá đơn chưa thu, điện, nước, hư hỏng, vệ sinh…) trừ vào tiền cọc; sale xác nhận số tiền hoàn.
--      Khách phải trả thêm thì lập phiếu thu "tra_phong" có mã QR, bắt buộc thu đủ.
--   3. Trả phòng: hợp đồng chuyển "Đã kết thúc" theo ngày trả phòng, phòng tự về "Trống" (trigger contracts_after).
-- Tiền phát sinh ghi vào hoá đơn (đã thu) lúc hoàn tất, nên phiếu "tra_phong" không cộng lần nữa vào báo cáo thu tiền (giống "nhan_phong").
-- Nhân viên, sale không còn tự kết thúc hợp đồng hoặc đổi phòng đang thuê sang trạng thái khác ngoài bảng này. Quản lý giữ quyền sửa tay.

-- ---------- Bảng biên bản trả phòng (1 hợp đồng 1 bản) ----------
create table if not exists public.contract_checkouts (
  contract_id uuid primary key references public.contracts(id) on delete cascade,
  building_id uuid not null references public.buildings(id),
  room_id uuid not null references public.rooms(id),
  checkout_date date not null,
  note text not null,
  elec_end numeric,
  elec_end_photo_path text,
  elec_end_photo_store text check (elec_end_photo_store in ('supabase', 'r2')),
  elec_end_photo_thumb boolean not null default false,
  elec_end_lat double precision, elec_end_lng double precision, elec_end_accuracy double precision,
  elec_end_taken_at timestamptz,
  lines jsonb not null default '[]'::jsonb,       -- [{k, label, amount, invoice_id?}] các khoản trừ cọc
  deposit numeric not null default 0,             -- tiền cọc đang giữ lúc quyết toán
  charges numeric not null default 0,             -- tổng khoản phát sinh
  refund numeric not null default 0,              -- tiền hoàn khách
  extra numeric not null default 0,               -- khách trả thêm (phiếu thu có QR)
  bill_id uuid references public.customer_bills(id),
  settled_by uuid references public.profiles(id), settled_at timestamptz,   -- sale xác nhận số tiền hoàn
  done_by uuid references public.profiles(id), done_at timestamptz,         -- đã trả phòng
  refunded_by uuid references public.profiles(id), refunded_at timestamptz, -- đã hoàn cọc (nút "Đã hoàn cọc")
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists contract_checkouts_building_idx on public.contract_checkouts (building_id, checkout_date);
alter table public.contract_checkouts enable row level security;
drop policy if exists checkouts_select on public.contract_checkouts;
create policy checkouts_select on public.contract_checkouts for select
  using (public.app_role() is not null and public.can_access_building(building_id));
revoke insert, update, delete on public.contract_checkouts from anon, authenticated;
grant select on public.contract_checkouts to authenticated;

-- ---------- Tệp "tra_phong": đường dẫn tra-phong/<hợp đồng>/<uuid>.<đuôi>, nhãn "bien_ban" = ảnh biên bản ----------
do $$
declare d text; n text;
begin
  select pg_get_constraintdef(oid) into d from pg_constraint where conrelid = 'public.files'::regclass and conname = 'files_path_kind';
  n := replace(d, 'WHEN ''hien_trang''::file_kind THEN ''hien-trang/''::text',
                  'WHEN ''hien_trang''::file_kind THEN ''hien-trang/''::text WHEN ''tra_phong''::file_kind THEN ''tra-phong/''::text');
  if n = d then raise exception 'files_path_kind: không thấy đoạn hien_trang'; end if;
  execute 'alter table public.files drop constraint files_path_kind, add constraint files_path_kind ' || n;

  select pg_get_constraintdef(oid) into d from pg_constraint where conrelid = 'public.files'::regclass and conname = 'files_shape';
  n := replace(d, 'WHEN ''hien_trang''::file_kind THEN (contract_id IS NOT NULL)',
                  'WHEN ''hien_trang''::file_kind THEN (contract_id IS NOT NULL) WHEN ''tra_phong''::file_kind THEN (contract_id IS NOT NULL)');
  if n = d then raise exception 'files_shape: không thấy đoạn hien_trang'; end if;
  execute 'alter table public.files drop constraint files_shape, add constraint files_shape ' || n;

  d := pg_get_functiondef('public.tg_files_before'::regproc);
  n := replace(d, 'elsif new.kind = ''hien_trang'' then',
                  'elsif new.kind in (''hien_trang'', ''tra_phong'') then');
  if n = d then raise exception 'tg_files_before: không thấy đoạn hien_trang'; end if;
  execute n;

  -- Xem: nhân sự có quyền xem toà, khách đứng tên / ở cùng hợp đồng. Tải lên, xoá: sale phụ trách toà, Giám sát, Quản lý;
  -- sau khi đã trả phòng thì chỉ Quản lý (giữ bằng chứng trừ cọc).
  d := pg_get_functiondef('public.storage_path_ok(text, boolean)'::regprocedure);
  n := replace(d, 'if parts[1] = ''hien-trang'' then',
    'if parts[1] = ''tra-phong'' then return public.is_active_user() and exists (select 1 from public.contracts c where c.id = o and ('
    || '(public.app_role() is not null and case when p_write then (public.can_manage_building(c.building_id) or public.can_edit_building(c.building_id))'
    || ' and (public.is_manager() or not exists (select 1 from public.contract_checkouts k where k.contract_id = c.id and k.done_at is not null))'
    || ' else public.can_access_building(c.building_id) end)'
    || ' or (not p_write and exists (select 1 from public.customer_profiles cp where cp.id = auth.uid() and cp.tenant_id is not null and (cp.tenant_id = c.tenant_id'
    || ' or exists (select 1 from public.contract_occupants oc where oc.contract_id = c.id and oc.tenant_id = cp.tenant_id)))))); end if; '
    || 'if parts[1] = ''hien-trang'' then');
  if n = d then raise exception 'storage_path_ok: không thấy đoạn hien-trang'; end if;
  execute n;
end $$;

-- ---------- Báo cáo thu tiền: phiếu "tra_phong" là phiếu cha, tiền đã nằm trong hoá đơn ----------
do $$
declare f text; d text; n text;
begin
  foreach f in array array['report_cashflow', 'report_cashflow_detail'] loop
    select pg_get_functiondef(p.oid) into d from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f;
    n := replace(d, 'c.kind <> ''nhan_phong''', 'c.kind not in (''nhan_phong'', ''tra_phong'')');
    if n = d then raise exception '%: không thấy đoạn nhan_phong', f; end if;
    execute n;
  end loop;
  d := pg_get_functiondef('public.building_ledger'::regproc);
  n := replace(d, 'cb.kind <> ''nhan_phong''', 'cb.kind not in (''nhan_phong'', ''tra_phong'')');
  if n = d then raise exception 'building_ledger: không thấy đoạn nhan_phong'; end if;
  execute n;
  d := pg_get_functiondef('public.cash_revenue(date, date, uuid[])'::regprocedure);
  n := replace(d, 'cb.kind not in (''tien_coc'', ''nhan_phong'')', 'cb.kind not in (''tien_coc'', ''nhan_phong'', ''tra_phong'')');
  if n = d then raise exception 'cash_revenue: không thấy đoạn nhan_phong'; end if;
  execute n;
end $$;

-- ---------- Kiểm tra chung ----------
create or replace function public.checkout_check(c public.contracts) returns text
language plpgsql stable security definer set search_path = public as $$
declare k public.contract_checkouts; rm public.rooms; n_photo int; n_bb int;
begin
  select * into rm from public.rooms where id = c.room_id;
  select * into k from public.contract_checkouts where contract_id = c.id;
  if not found then return 'Chưa lưu bước 1 (hiện trạng phòng lúc trả)'; end if;
  select count(*) filter (where coalesce(f.label, '') <> 'bien_ban'), count(*) filter (where f.label = 'bien_ban')
    into n_photo, n_bb from public.files f where f.kind = 'tra_phong' and f.contract_id = c.id;
  if n_photo < 3 then return 'Cần ít nhất 3 ảnh hiện trạng phòng lúc trả (đang có ' || n_photo || ')'; end if;
  if n_bb < 1 then return 'Cần ảnh biên bản bàn giao quyết toán có chữ ký 2 bên'; end if;
  if rm.rent_mode = 'thang' and (k.elec_end is null or k.elec_end_photo_path is null) then return 'Cần số điện lúc trả phòng và ảnh đồng hồ'; end if;
  if coalesce(btrim(k.note), '') = '' then return 'Ghi chú hiện trạng phòng lúc trả'; end if;
  return null;
end $$;

create or replace function public.checkout_contract(p_contract uuid) returns public.contracts
language plpgsql security definer set search_path = public as $$
declare c public.contracts;
begin
  select * into c from public.contracts where id = p_contract for update;
  if not found then raise exception 'Không tìm thấy hợp đồng'; end if;
  if public.app_role() is null or not (public.can_manage_building(c.building_id) or public.can_edit_building(c.building_id)) then
    raise exception 'Chỉ sale phụ trách toà, Giám sát hoặc Quản lý làm thủ tục trả phòng';
  end if;
  if c.status <> 'hieu_luc' then raise exception 'Hợp đồng không còn hiệu lực'; end if;
  return c;
end $$;
revoke execute on function public.checkout_check(public.contracts), public.checkout_contract(uuid) from public, anon, authenticated;

-- ---------- Số liệu gợi ý cho bảng Trả phòng ----------
create or replace function public.checkout_quote(p_contract uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.contracts; rm public.rooms; rd record; k public.contract_checkouts; b public.customer_bills;
begin
  c := public.checkout_contract(p_contract);
  select * into rm from public.rooms where id = c.room_id;
  -- Số điện đã tính tiền gần nhất: số cuối kỳ ghi điện mới nhất từ khi khách vào, chưa có thì số lúc nhận phòng
  select r.period, r.end_reading into rd from public.room_elec_readings r
   where r.room_id = c.room_id and r.end_reading is not null and r.period >= date_trunc('month', c.start_date)::date
   order by r.period desc limit 1;
  select * into k from public.contract_checkouts where contract_id = c.id;
  select * into b from public.customer_bills x where x.contract_id = c.id and x.kind = 'tra_phong' and x.status <> 'huy' order by x.created_at desc limit 1;
  return jsonb_build_object(
    'rent_mode', rm.rent_mode, 'room_code', rm.code, 'start_date', c.start_date, 'end_date', c.end_date,
    'deposit', case when c.deposit_status = 'da_thu' then coalesce(c.deposit_amount, 0) else 0 end,
    'deposit_amount', coalesce(c.deposit_amount, 0), 'deposit_status', c.deposit_status,
    'elec_start', c.elec_start,
    'elec_from', coalesce(rd.end_reading, c.elec_start), 'elec_from_period', rd.period,
    'elec_price', coalesce(c.elec_price, public.building_unit_price(c.building_id, 'dien')),
    'unpaid', coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'period', i.period, 'amount', i.amount - coalesce(i.paid_amount, 0)) order by i.period)
                          from public.invoices i where i.contract_id = c.id and i.status = 'chua_thu' and i.amount - coalesce(i.paid_amount, 0) > 0), '[]'::jsonb),
    'checkout', case when k.contract_id is null then null else to_jsonb(k) end,
    'bill', case when b.id is null then null else jsonb_build_object('id', b.id, 'pay_code', b.pay_code, 'amount', b.amount, 'status', b.status, 'note', b.note) end,
    'check', public.checkout_check(c));
end $$;

-- ---------- Bước 1: ngày trả, ghi chú hiện trạng, số điện cuối ----------
create or replace function public.checkout_save(p_contract uuid, p_date date, p_note text, p_meter jsonb default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.contracts; rm public.rooms; k public.contract_checkouts; rdg numeric; today date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  paid boolean;
begin
  c := public.checkout_contract(p_contract);
  select * into rm from public.rooms where id = c.room_id;
  select * into k from public.contract_checkouts where contract_id = c.id;
  if k.done_at is not null then raise exception 'Phòng đã trả, không sửa được'; end if;
  if p_date is null or p_date < c.start_date or p_date > today then raise exception 'Ngày trả phòng phải từ ngày khách vào (%) đến hôm nay', to_char(c.start_date, 'DD/MM/YYYY'); end if;
  if coalesce(btrim(p_note), '') = '' then raise exception 'Ghi chú hiện trạng phòng lúc trả (vệ sinh, nội thất, chìa khoá / vân tay)'; end if;
  paid := exists (select 1 from public.customer_bills x where x.id = k.bill_id and x.status = 'da_thanh_toan');
  if p_meter is not null and jsonb_typeof(p_meter) = 'object' then
    rdg := (p_meter->>'reading')::numeric;
    if rdg is null or rdg < 0 then raise exception 'Nhập số điện lúc trả phòng'; end if;
    if c.elec_start is not null and rdg < c.elec_start then raise exception 'Số điện lúc trả (%) nhỏ hơn số lúc nhận phòng (%)', rdg, c.elec_start; end if;
    if coalesce(p_meter->>'path', '') not like 'dong-ho/' || c.building_id || '/%' then raise exception 'Ảnh đồng hồ điện không hợp lệ'; end if;
    if paid and rdg is distinct from k.elec_end then raise exception 'Đã thu tiền quyết toán, không sửa số điện được'; end if;
  elsif rm.rent_mode = 'thang' and k.elec_end is null then
    raise exception 'Chụp ảnh đồng hồ điện và nhập số điện lúc trả phòng';
  end if;
  insert into public.contract_checkouts as x (contract_id, building_id, room_id, checkout_date, note,
      elec_end, elec_end_photo_path, elec_end_photo_store, elec_end_photo_thumb, elec_end_lat, elec_end_lng, elec_end_accuracy, elec_end_taken_at)
  values (c.id, c.building_id, c.room_id, p_date, left(btrim(p_note), 4000),
      rdg, p_meter->>'path', p_meter->>'store', coalesce((p_meter->>'thumb')::boolean, false),
      (p_meter->>'lat')::double precision, (p_meter->>'lng')::double precision, (p_meter->>'accuracy')::double precision, (p_meter->>'taken_at')::timestamptz)
  on conflict (contract_id) do update set checkout_date = excluded.checkout_date, note = excluded.note,
      elec_end = coalesce(excluded.elec_end, x.elec_end),
      elec_end_photo_path = coalesce(excluded.elec_end_photo_path, x.elec_end_photo_path),
      elec_end_photo_store = coalesce(excluded.elec_end_photo_store, x.elec_end_photo_store),
      elec_end_photo_thumb = case when excluded.elec_end_photo_path is null then x.elec_end_photo_thumb else excluded.elec_end_photo_thumb end,
      elec_end_lat = coalesce(excluded.elec_end_lat, x.elec_end_lat), elec_end_lng = coalesce(excluded.elec_end_lng, x.elec_end_lng),
      elec_end_accuracy = coalesce(excluded.elec_end_accuracy, x.elec_end_accuracy), elec_end_taken_at = coalesce(excluded.elec_end_taken_at, x.elec_end_taken_at),
      -- đổi số điện thì sale xác nhận lại quyết toán
      settled_at = case when excluded.elec_end is not null and excluded.elec_end is distinct from x.elec_end then null else x.settled_at end
  returning * into k;
  return to_jsonb(k);
end $$;

-- ---------- Bước 2: quyết toán, sale xác nhận số tiền hoàn; thu thêm thì lập phiếu có QR ----------
create or replace function public.checkout_settle(p_contract uuid, p_lines jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.contracts; rm public.rooms; k public.contract_checkouts; b public.customer_bills; cust uuid; why text;
  l jsonb; v_lines jsonb := '[]'::jsonb; a numeric; kk text; inv public.invoices; ids uuid[] := '{}';
  dep numeric; chg numeric := 0; v_refund numeric; v_extra numeric; blines jsonb;
begin
  c := public.checkout_contract(p_contract);
  select * into rm from public.rooms where id = c.room_id;
  why := public.checkout_check(c);
  if why is not null then raise exception '%', why; end if;
  select * into k from public.contract_checkouts where contract_id = c.id for update;
  if k.done_at is not null then raise exception 'Phòng đã trả, không sửa được'; end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then p_lines := '[]'::jsonb; end if;
  if jsonb_array_length(p_lines) > 30 then raise exception 'Quyết toán tối đa 30 dòng'; end if;
  for l in select * from jsonb_array_elements(p_lines) loop
    kk := l->>'k';
    if kk not in ('hoa_don', 'dien', 'nuoc', 'phong', 'dich_vu', 'hu_hong', 've_sinh', 'khac') then raise exception 'Loại khoản không hợp lệ'; end if;
    if kk = 'hoa_don' then
      select * into inv from public.invoices where id = (l->>'invoice_id')::uuid and contract_id = c.id;
      if not found or inv.status <> 'chua_thu' then raise exception 'Hoá đơn không còn chờ thu, tải lại bảng'; end if;
      if inv.id = any(ids) then raise exception 'Một hoá đơn chỉ trừ một lần'; end if;
      ids := ids || inv.id;
      a := inv.amount - coalesce(inv.paid_amount, 0);
      v_lines := v_lines || jsonb_build_object('k', kk, 'invoice_id', inv.id, 'amount', a, 'label', 'Hoá đơn tháng ' || to_char(inv.period, 'MM/YYYY'));
    else
      a := round((l->>'amount')::numeric);
      if a is null or a <= 0 then raise exception 'Số tiền mỗi khoản phải lớn hơn 0'; end if;
      v_lines := v_lines || jsonb_build_object('k', kk, 'amount', a,
        'label', left(coalesce(nullif(btrim(l->>'label'), ''), case kk when 'dien' then 'Tiền điện' when 'nuoc' then 'Tiền nước' when 'phong' then 'Tiền phòng'
          when 'dich_vu' then 'Phí dịch vụ' when 'hu_hong' then 'Bồi thường hư hỏng' when 've_sinh' then 'Phí vệ sinh' else 'Khoản khác' end), 120));
    end if;
    chg := chg + a;
  end loop;
  dep := case when c.deposit_status = 'da_thu' then coalesce(c.deposit_amount, 0) else 0 end;
  v_refund := greatest(dep - chg, 0);
  v_extra := greatest(chg - dep, 0);

  select * into b from public.customer_bills x where x.contract_id = c.id and x.kind = 'tra_phong' and x.status <> 'huy' order by x.created_at desc limit 1 for update;
  if found and b.status = 'da_thanh_toan' then raise exception 'Khách đã trả tiền quyết toán, không sửa được'; end if;
  if found and b.status = 'cho_xac_nhan' and b.amount <> v_extra then raise exception 'Khách đã báo chuyển tiền, xác nhận hoặc trả về trước khi sửa quyết toán'; end if;
  if v_extra > 0 then
    blines := jsonb_build_array(jsonb_build_object('k', 'khac', 'label', 'Thu thêm khi trả phòng ' || rm.code || ' (đã trừ cọc ' || to_char(dep, 'FM999G999G999G999') || ' đ)', 'amount', v_extra));
    if b.id is not null then
      update public.customer_bills set amount = v_extra, lines = blines where id = b.id returning * into b;
    else
      select id into cust from public.customer_profiles where tenant_id = c.tenant_id limit 1;
      insert into public.customer_bills (customer_id, contract_id, building_id, room_id, kind, amount, lines, note, created_by, due_date)
      values (cust, c.id, c.building_id, c.room_id, 'tra_phong', v_extra, blines, 'Trả phòng ' || rm.code, auth.uid(), k.checkout_date)
      returning * into b;
      if cust is not null then
        perform public.notify(cust, 'khac', 'Khoản cần thanh toán: trả phòng ' || rm.code, to_char(v_extra, 'FM999G999G999G999') || ' đ', 'bill', b.id, 'bill-new-' || b.id);
      end if;
    end if;
  elsif b.id is not null then
    update public.customer_bills set status = 'huy' where id = b.id;
    b := null;
  end if;
  update public.contract_checkouts set lines = v_lines, deposit = dep, charges = chg, refund = v_refund, extra = v_extra,
         bill_id = b.id, settled_by = auth.uid(), settled_at = now()
   where contract_id = c.id returning * into k;
  return jsonb_build_object('checkout', to_jsonb(k),
    'bill', case when b.id is null then null else jsonb_build_object('id', b.id, 'pay_code', b.pay_code, 'amount', b.amount, 'status', b.status, 'note', b.note) end);
end $$;

-- ---------- Bước 3: hoàn tất trả phòng (gọi tay, hoặc tự chạy khi phiếu thu thêm đã thu đủ) ----------
create or replace function public.checkout_do_finish(p_contract uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.contracts; rm public.rooms; k public.contract_checkouts; b public.customer_bills; tname text; why text;
  l jsonb; inv public.invoices; skipped numeric := 0; other jsonb := '[]'::jsonb; other_amt numeric := 0; per date; vat numeric;
  v_refund numeric; u uuid; tag text;
begin
  select * into c from public.contracts where id = p_contract for update;
  if c.status <> 'hieu_luc' then raise exception 'Hợp đồng không còn hiệu lực'; end if;
  select * into rm from public.rooms where id = c.room_id;
  why := public.checkout_check(c);
  if why is not null then raise exception '%', why; end if;
  select * into k from public.contract_checkouts where contract_id = c.id for update;
  if k.done_at is not null then raise exception 'Phòng đã trả'; end if;
  if k.settled_at is null then raise exception 'Sale chưa xác nhận quyết toán (bước 2)'; end if;
  if k.extra > 0 then
    select * into b from public.customer_bills where id = k.bill_id;
    if b.id is null or b.status <> 'da_thanh_toan' then raise exception 'Khách chưa trả đủ % tiền quyết toán', to_char(k.extra, 'FM999G999G999G999') || ' đ'; end if;
  end if;
  tag := 'trả phòng ' || to_char(k.checkout_date, 'DD/MM/YYYY');
  -- Hoá đơn chưa thu được cấn trừ: ghi đã thu. Hoá đơn khách đã tự trả sau khi quyết toán thì bỏ qua và cộng vào tiền hoàn.
  for l in select * from jsonb_array_elements(k.lines) loop
    if l->>'k' = 'hoa_don' then
      select * into inv from public.invoices where id = (l->>'invoice_id')::uuid for update;
      if inv.status = 'chua_thu' then
        update public.invoices set status = 'da_thu', note = concat_ws(' · ', nullif(note, ''), 'Cấn trừ cọc / thu khi ' || tag) where id = inv.id;
      else
        skipped := skipped + (l->>'amount')::numeric;
      end if;
    else
      other := other || public.invoice_line(case l->>'k' when 'dien' then 'dien' when 'nuoc' then 'nuoc' when 'phong' then 'phong' when 'dich_vu' then 'dich_vu' else 'khac' end,
                                            l->>'label', null, (l->>'amount')::numeric, 10);
      other_amt := other_amt + (l->>'amount')::numeric;
    end if;
  end loop;
  -- Các khoản phát sinh khác: 1 hoá đơn quyết toán (đã thu), kỳ = tháng trả phòng hoặc tháng trống kế tiếp
  if other_amt > 0 then
    per := date_trunc('month', k.checkout_date)::date;
    while exists (select 1 from public.invoices where contract_id = c.id and period = per) loop per := (per + interval '1 month')::date; end loop;
    select sum((v->>'vat')::numeric) into vat from jsonb_array_elements(other) v;
    insert into public.invoices (contract_id, building_id, period, amount, due_date, lines, vat_amount, status, paid_via, paid_amount, txn_ref, txn_at, note)
    values (c.id, c.building_id, per, other_amt, k.checkout_date, other, vat, 'da_thu',
            case when b.txn_ref is not null then 'chuyen_khoan' else 'thu_cong' end, other_amt, b.txn_ref, b.confirmed_at,
            'Quyết toán ' || tag || coalesce(' · phiếu ' || b.pay_code, ''));
  end if;
  v_refund := k.deposit + k.extra - k.charges + skipped;
  perform set_config('app.checkout', '1', true);
  update public.contracts set status = 'da_ket_thuc', end_date = k.checkout_date where id = c.id;
  perform set_config('app.checkout', '', true);
  update public.contract_checkouts set done_at = now(), done_by = auth.uid(), refund = v_refund where contract_id = c.id;
  -- Báo Kế toán, Quản lý và người lập: hoàn cọc trong hạn hợp đồng
  select full_name into tname from public.tenants where id = c.tenant_id;
  if v_refund > 0 then
    for u in select distinct s.uid from (
        select k.settled_by as uid
        union select p.id from public.profiles p where p.role = 'quan_ly' and p.is_active
        union select os.profile_id from public.org_staff os join public.profiles p on p.id = os.profile_id where os.duty = 'ke_toan' and p.is_active) s
      where s.uid is not null loop
      perform public.notify(u, 'nhac_thu_tien', 'Hoàn cọc phòng ' || rm.code || ': ' || to_char(v_refund, 'FM999G999G999G999') || ' đ',
        coalesce(tname, 'Khách') || ' trả phòng ngày ' || to_char(k.checkout_date, 'DD/MM/YYYY') || '. Hoàn cọc trong hạn hợp đồng rồi bấm "Đã hoàn cọc".',
        'building', c.building_id, 'checkout-refund-' || c.id || '-' || u);
    end loop;
  end if;
  return jsonb_build_object('room_code', rm.code, 'refund', v_refund, 'skipped', skipped);
end $$;
revoke execute on function public.checkout_do_finish(uuid) from public, anon, authenticated;

create or replace function public.checkout_finish(p_contract uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform public.checkout_contract(p_contract);
  return public.checkout_do_finish(p_contract);
end $$;

-- Khách trả đủ phiếu thu thêm (QR tự ghi nhận hoặc sale xác nhận) → tự hoàn tất trả phòng
create or replace function public.tg_cbills_checkout_paid() returns trigger
language plpgsql security definer set search_path = public as $$
declare why text; rcode text; u uuid; by_uid uuid;
begin
  if new.kind <> 'tra_phong' or new.status <> 'da_thanh_toan' or old.status = 'da_thanh_toan' or new.contract_id is null then return null; end if;
  begin
    perform public.checkout_do_finish(new.contract_id);
    return null;
  exception when others then
    why := left(sqlerrm, 200);
  end;
  select r.code into rcode from public.rooms r where r.id = new.room_id;
  update public.customer_bills set note = concat_ws(' · ', nullif(note, ''), 'Đã nhận tiền nhưng chưa trả phòng: ' || why) where id = new.id;
  select settled_by into by_uid from public.contract_checkouts where contract_id = new.contract_id;
  for u in select distinct s.uid from (select coalesce(by_uid, new.created_by) as uid union select id from public.profiles where role = 'quan_ly' and is_active) s where s.uid is not null loop
    perform public.notify(u, 'nhac_thu_tien', 'Phòng ' || coalesce(rcode, '') || ': đã nhận tiền quyết toán, chưa trả phòng', why || ' · ' || new.pay_code,
      'building', new.building_id, 'checkout-fail-' || new.id || '-' || u);
  end loop;
  return null;
end $$;
drop trigger if exists cbills_checkout_paid on public.customer_bills;
create trigger cbills_checkout_paid after update of status on public.customer_bills
  for each row execute function public.tg_cbills_checkout_paid();

-- ---------- Chặn đường tắt: kết thúc hợp đồng / đổi phòng đang thuê ngoài bảng Trả phòng (trừ Quản lý) ----------
create or replace function public.tg_contracts_checkout_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.deposit_status = 'da_hoan' and old.deposit_status is distinct from 'da_hoan' then
    update public.contract_checkouts set refunded_at = now(), refunded_by = auth.uid() where contract_id = new.id and refunded_at is null;
  end if;
  if auth.uid() is null or public.is_manager() or coalesce(current_setting('app.checkout', true), '') = '1' then return new; end if;
  if old.status = 'hieu_luc' and new.status = 'da_ket_thuc' then
    raise exception 'Kết thúc hợp đồng qua bảng "Trả phòng": chụp hiện trạng, số điện, biên bản và quyết toán cọc';
  end if;
  return new;
end $$;
drop trigger if exists contracts_checkout_guard on public.contracts;
create trigger contracts_checkout_guard before update on public.contracts
  for each row execute function public.tg_contracts_checkout_guard();

create or replace function public.tg_rooms_status_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_manager() then return new; end if;
  if new.status = 'dang_o' and old.status is distinct from 'dang_o' and new.rent_mode = 'thang'
     and coalesce(new.note, '') !~* '^\s*home\M'
     and not exists (select 1 from public.contracts c where c.room_id = new.id and c.status = 'hieu_luc') then
    raise exception 'Phòng % chuyển Đang cho thuê khi đã thu đủ tiền qua bảng "Cho thuê phòng"', new.code;
  end if;
  if old.status = 'dang_o' and new.status is distinct from 'dang_o'
     and exists (select 1 from public.contracts c where c.room_id = new.id and c.status = 'hieu_luc') then
    raise exception 'Phòng % đang có hợp đồng hiệu lực: làm thủ tục qua bảng "Trả phòng" để chuyển phòng về Trống', new.code;
  end if;
  return new;
end $$;

grant execute on function public.checkout_quote(uuid), public.checkout_save(uuid, date, text, jsonb),
  public.checkout_settle(uuid, jsonb), public.checkout_finish(uuid) to authenticated;
revoke execute on function public.checkout_quote(uuid), public.checkout_save(uuid, date, text, jsonb),
  public.checkout_settle(uuid, jsonb), public.checkout_finish(uuid) from anon;
