-- 179: Doanh thu theo số thực thu từng khoản, khoá hoá đơn qua ngày, trả phòng giữa tháng, chi "Công ty trả" chờ kế toán
--  (anh Trí chốt 17/12/2026, buổi hỏi đáp Q1–Q16)
--  1. Bỏ dòng "Điều chỉnh" chung: invoice_adjust không dùng nữa. Sửa số tiền = sửa thẳng từng khoản (invoice_set_lines /
--     invoice_fix_paid_lines), bắt buộc lý do; mỗi khoản lưu 'auto' (số app tính) và 'edited'. Khoản sửa về 0 vẫn giữ dòng để còn vết.
--  2. Khoá hoá đơn: chỉ sửa tự do trong ngày tạo (giờ VN). Qua ngày phải được mở (invoice_unlock: Leader sale trở lên, Kế toán,
--     Quản lý), mở 24 giờ rồi tự khoá. Người có quyền mở cũng phải mở rồi mới sửa. Khoá: sửa từng khoản, sửa phiếu thu, bỏ đánh dấu đã thu.
--     Sale xin mở: invoice_request_unlock → báo Leader sale của toà và Kế toán.
--     Sale phụ trách toà được sửa phiếu thu khi hoá đơn đang sửa được.
--  3. Chuyển các dòng "Điều chỉnh" cũ vào đúng khoản (bảng invoice_adj_migration giữ bản trước / sau để kế toán soát).
--  4. Trả phòng giữa tháng: checkout_save tính lại hoá đơn tháng trả phòng còn chưa thu (tiền phòng, dịch vụ, xe theo số ngày ở);
--     hoá đơn đã thu thì checkout_quote trả 'thu_du' (tiền đã thu dư) để sale xử lý khi cấn trừ cọc.
--  5. Chi phí: sale / sale admin ở toà mình chọn được "Chưa chi tiền" và "Công ty trả trực tiếp"; "Công ty trả" do sale ghi ở trạng thái
--     cho_xac_nhan đến khi Kế toán / Quản lý xác nhận (expense_confirm). Khoản chờ xác nhận chưa tính vào dòng tiền.

-- ============================================================ 2. khoá hoá đơn
alter table public.invoices add column if not exists unlock_until timestamptz;
alter table public.invoices add column if not exists unlock_by uuid references public.profiles(id);
alter table public.invoices add column if not exists unlock_req_by uuid references public.profiles(id);
alter table public.invoices add column if not exists unlock_req_at timestamptz;
alter table public.invoices add column if not exists unlock_req_note text;

create or replace function public.invoice_editable(i public.invoices) returns boolean
language sql stable set search_path = public as $$
  select (i.created_at at time zone 'Asia/Ho_Chi_Minh')::date = (now() at time zone 'Asia/Ho_Chi_Minh')::date
      or coalesce(i.unlock_until > now(), false)
$$;

create or replace function public.invoice_assert_editable(p_invoice uuid) returns void
language plpgsql stable security definer set search_path = public as $$
declare i public.invoices;
begin
  select * into i from public.invoices where id = p_invoice;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not public.invoice_editable(i) then
    raise exception 'Hoá đơn đã khoá (tạo ngày %). Leader sale, Kế toán hoặc Quản lý bấm "Mở cho sửa" thì mới sửa được trong 24 giờ.',
      to_char(i.created_at at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY');
  end if;
end $$;

-- Người được mở hoá đơn: Quản lý, Kế toán, Leader sale trở lên (theo toà)
create or replace function public.invoice_can_unlock(p_building uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_payer() or (public.is_lead_up() and public.can_access_building(p_building))
$$;

create or replace function public.invoice_unlock(p_invoice uuid) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare i public.invoices; who text; rm text; bc text; t timestamptz := now() + interval '24 hours';
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not public.invoice_can_unlock(i.building_id) then raise exception 'Chỉ Leader sale trở lên, Kế toán hoặc Quản lý mở hoá đơn để sửa'; end if;
  if i.status = 'huy' then raise exception 'Hoá đơn đã huỷ'; end if;
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set unlock_until = t, unlock_by = auth.uid() where id = i.id;
  perform set_config('app.invoice_refresh', '', true);
  if i.unlock_req_by is not null and i.unlock_req_by <> auth.uid() then
    select full_name into who from public.profiles where id = auth.uid();
    select r2.code, b.code into rm, bc from public.contracts c join public.rooms r2 on r2.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
    perform public.notify(i.unlock_req_by, 'cap_nhat_viec', 'Hoá đơn đã mở để sửa · ' || bc || ' P.' || rm,
      coalesce(who, 'Quản lý') || ' đã mở hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') || '. Sửa trước ' || to_char(t at time zone 'Asia/Ho_Chi_Minh', 'HH24:MI DD/MM') || ', sau đó tự khoá.',
      'building', i.building_id, 'inv-unlock-' || i.id || '-' || extract(epoch from now())::bigint);
  end if;
  return t;
end $$;

create or replace function public.invoice_request_unlock(p_invoice uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare i public.invoices; rs text := btrim(coalesce(p_note, '')); who text; rm text; bc text; u uuid;
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.is_payer() or public.can_access_building(i.building_id)) then raise exception 'Bạn không phụ trách toà này'; end if;
  if public.invoice_editable(i) then raise exception 'Hoá đơn đang sửa được, không cần xin mở'; end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do cần sửa (ít nhất 5 ký tự)'; end if;
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set unlock_req_by = auth.uid(), unlock_req_at = now(), unlock_req_note = left(rs, 300) where id = i.id;
  perform set_config('app.invoice_refresh', '', true);
  select full_name into who from public.profiles where id = auth.uid();
  select r2.code, b.code into rm, bc from public.contracts c join public.rooms r2 on r2.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
  for u in select distinct x.uid from (
      select os.profile_id uid from public.report_building_sales() s join public.org_staff os on os.id::text = s.lead_key where s.building_id = i.building_id
      union select os.profile_id from public.org_staff os join public.profiles p on p.id = os.profile_id where os.duty = 'ke_toan' and p.is_active) x
    where x.uid is not null and x.uid <> auth.uid() loop
    perform public.notify(u, 'nhac_thu_tien', 'Xin mở hoá đơn để sửa · ' || bc || ' P.' || rm,
      coalesce(who, 'Nhân viên') || ' xin sửa hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') || ': ' || left(rs, 160) || '. Mở hoá đơn và bấm "Mở cho sửa".',
      'building', i.building_id, 'inv-req-' || i.id || '-' || u || '-' || extract(epoch from now())::bigint);
  end loop;
end $$;
revoke execute on function public.invoice_unlock(uuid), public.invoice_request_unlock(uuid, text), public.invoice_can_unlock(uuid),
  public.invoice_assert_editable(uuid) from public, anon;
grant execute on function public.invoice_unlock(uuid), public.invoice_request_unlock(uuid, text), public.invoice_can_unlock(uuid),
  public.invoice_assert_editable(uuid) to authenticated;

-- Bỏ đánh dấu đã thu (sửa thẳng bảng) cũng theo khoá; hệ thống (app.invoice_refresh, trả phòng) không bị chặn
create or replace function public.tg_invoices_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if auth.uid() is not null and coalesce(current_setting('app.invoice_refresh', true), '') <> '1'
     and coalesce(current_setting('app.checkout', true), '') <> '1'
     and old.status = 'da_thu' and new.status is distinct from 'da_thu' and not public.invoice_editable(old) then
    raise exception 'Hoá đơn đã khoá. Leader sale, Kế toán hoặc Quản lý bấm "Mở cho sửa" rồi mới bỏ đánh dấu đã thu được.';
  end if;
  return new;
end $$;
drop trigger if exists invoices_lock on public.invoices;
create trigger invoices_lock before update on public.invoices for each row execute function public.tg_invoices_lock();

-- Số app tính của một khoản (để lưu cạnh số sửa)
create or replace function public.invoice_auto_amount(p_contract uuid, p_period date, p_k text) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum((y->>'amount')::numeric), 0) from jsonb_array_elements(public.invoice_lines(p_contract, p_period)) y
  where jsonb_typeof(y) = 'object' and y->>'k' = p_k
$$;
revoke execute on function public.invoice_auto_amount(uuid, date, text) from public, anon;

-- ============================================================ 1. sửa từng khoản: khoá + lưu số app tính; bỏ điều chỉnh
do $$
declare f text; d text;
  a_found text := 'if not found then raise exception ''Không tìm thấy hoá đơn''; end if;';
  a_cont text := 'if a = 0 then continue; end if;';
  a_fix text := '''fix'', true,';
begin
  foreach f in array array['public.invoice_set_lines(uuid,jsonb,text)', 'public.invoice_fix_paid_lines(uuid,date,text,jsonb,text)',
                           'public.invoice_fix_paid(uuid,date,text,numeric,text,text)', 'public.invoice_edit_lines(uuid,jsonb,text,boolean)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position(a_found in d) = 0 then raise exception '179: không thấy đoạn tìm hoá đơn trong %', f; end if;
    d := regexp_replace(d, a_found, a_found || E'\n  perform public.invoice_assert_editable(i.id);');
    if f like '%set_lines%' or f like '%fix_paid_lines%' then
      if position(a_cont in d) = 0 or position(a_fix in d) = 0 then raise exception '179: không thấy đoạn dòng khoản trong %', f; end if;
      d := replace(d, a_cont, 'if a = 0 and public.invoice_auto_amount(i.contract_id, i.period, k) = 0 then continue; end if;');
      d := replace(d, a_fix, '''fix'', true, ''auto'', public.invoice_auto_amount(i.contract_id, i.period, k), ''edited'', a is distinct from public.invoice_auto_amount(i.contract_id, i.period, k),');
    end if;
    if f like '%fix_paid_lines%' then
      d := replace(d, 'if not (public.perm_level(''phong_tro'') >= 2 or public.can_manage_building(i.building_id)) then',
                      'if not (public.perm_level(''phong_tro'') >= 2 or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then');
    end if;
    execute d;
  end loop;
end $$;

create or replace function public.invoice_adjust(p_invoice uuid, p_total numeric, p_reason text, p_cat text default null, p_notify boolean default true)
returns numeric language plpgsql security definer set search_path = public as $$
begin
  raise exception 'Dòng điều chỉnh chung đã bỏ từ 17/12/2026. Dùng "Sửa chi tiết từng khoản" để sửa đúng khoản phải thu.';
end $$;

-- ============================================================ 3. chuyển dòng điều chỉnh cũ vào đúng khoản
create table if not exists public.invoice_adj_migration (
  invoice_id uuid primary key references public.invoices(id) on delete cascade,
  old_lines jsonb not null, new_lines jsonb not null, migrated_at timestamptz not null default now());
alter table public.invoice_adj_migration enable row level security;
drop policy if exists adj_mig_read on public.invoice_adj_migration;
create policy adj_mig_read on public.invoice_adj_migration for select using (public.is_payer());

create or replace function public.invoice_adj_target(p_label text, p_cat text) returns text
language sql immutable as $$
  select case
    when p_cat = 'so_dien' or p_label ilike '%điện%' then 'dien'
    when p_label ilike '%nước%' then 'nuoc'
    when p_label ilike '%xe%' then 'xe'
    when p_cat = 'bo_sung_phi' or p_label ilike '%dịch vụ%' then 'dich_vu'
    else 'phong' end
$$;

do $$
declare inv record; base jsonb[]; adj jsonb; x jsonb; tgt text; delta numeric; rem numeric; take numeric; kk text; j int;
  ord text[]; nl jsonb; touched boolean[]; orig numeric[]; amt numeric; rt numeric; pre numeric;
begin
  perform set_config('app.invoice_refresh', '1', true);
  for inv in select i.* from public.invoices i
             where i.status <> 'huy' and exists (select 1 from jsonb_array_elements(i.lines) l where l->>'k' = 'dieu_chinh')
               and not exists (select 1 from public.invoice_adj_migration m where m.invoice_id = i.id) loop
    base := array(select l from jsonb_array_elements(inv.lines) l where l->>'k' is distinct from 'dieu_chinh');
    orig := array(select (l->>'amount')::numeric from unnest(base) l);
    touched := array(select false from unnest(base));
    for adj in select l from jsonb_array_elements(inv.lines) l where l->>'k' = 'dieu_chinh' loop
      delta := (adj->>'amount')::numeric;
      tgt := public.invoice_adj_target(coalesce(adj->>'label', ''), adj->>'cat');
      if delta > 0 then
        j := null;
        for idx in 1 .. coalesce(array_length(base, 1), 0) loop
          if base[idx]->>'k' = tgt then j := idx; exit; end if;
        end loop;
        if j is null then
          rt := case when tgt = 'phong' then 10 else 8 end;
          base := base || jsonb_build_object('k', tgt, 'label', case tgt when 'dien' then 'Tiền điện' when 'nuoc' then 'Tiền nước' when 'xe' then 'Tiền gửi xe'
                    when 'dich_vu' then 'Phí dịch vụ' else 'Tiền phòng' end || ' tháng ' || to_char(inv.period, 'MM/YYYY'), 'rate', rt, 'amount', 0, 'pre', 0, 'vat', 0);
          orig := orig || 0::numeric; touched := touched || false; j := array_length(base, 1);
        end if;
        base[j] := jsonb_set(base[j], '{amount}', to_jsonb((base[j]->>'amount')::numeric + delta));
        base[j] := base[j] || jsonb_build_object('mig_note', concat_ws(' · ', base[j]->>'mig_note', adj->>'label'), 'mig_by', adj->>'by', 'mig_at', adj->>'at');
        touched[j] := true;
      elsif delta < 0 then
        rem := -delta;
        ord := array[tgt] || array_remove(array['phong', 'dich_vu', 'xe', 'nuoc', 'dien', 'khac'], tgt);
        foreach kk in array ord loop
          exit when rem <= 0;
          for idx in 1 .. coalesce(array_length(base, 1), 0) loop
            exit when rem <= 0;
            if base[idx]->>'k' = kk and (base[idx]->>'amount')::numeric > 0 then
              take := least(rem, (base[idx]->>'amount')::numeric);
              base[idx] := jsonb_set(base[idx], '{amount}', to_jsonb((base[idx]->>'amount')::numeric - take));
              base[idx] := base[idx] || jsonb_build_object('mig_note', concat_ws(' · ', base[idx]->>'mig_note', adj->>'label'), 'mig_by', adj->>'by', 'mig_at', adj->>'at');
              touched[idx] := true; rem := rem - take;
            end if;
          end loop;
        end loop;
      end if;
    end loop;
    nl := '[]'::jsonb;
    for idx in 1 .. coalesce(array_length(base, 1), 0) loop
      x := base[idx];
      if touched[idx] then
        amt := (x->>'amount')::numeric; rt := coalesce((x->>'rate')::numeric, 0); pre := round(amt / (1 + rt / 100));
        x := (x - 'mig_note' - 'mig_by' - 'mig_at') || jsonb_build_object('pre', pre, 'vat', amt - pre, 'fix', true, 'auto', orig[idx], 'edited', true,
               'note', 'Chuyển từ dòng ' || coalesce(base[idx]->>'mig_note', 'điều chỉnh'), 'by', coalesce(base[idx]->>'mig_by', ''), 'at', coalesce(base[idx]->>'mig_at', ''));
      end if;
      nl := nl || jsonb_build_array(x);
    end loop;
    if public.invoice_lines_sum(nl, 'amount') <> inv.amount then
      raise exception '179: hoá đơn % chuyển không khớp tổng (% ≠ %)', inv.id, public.invoice_lines_sum(nl, 'amount'), inv.amount;
    end if;
    insert into public.invoice_adj_migration (invoice_id, old_lines, new_lines) values (inv.id, inv.lines, nl);
    update public.invoices set lines = nl, vat_amount = public.invoice_lines_sum(nl, 'vat') where id = inv.id;
  end loop;
  perform set_config('app.invoice_refresh', '', true);
end $$;

-- ============================================================ 4. trả phòng giữa tháng
create or replace function public.invoice_prorate_checkout(p_contract uuid, p_date date) returns void
language plpgsql security definer set search_path = public as $$
declare inv public.invoices; dim int; days int; fac numeric; nl jsonb; x jsonb; full_amt numeric; amt numeric; rt numeric; pre numeric; ch boolean;
begin
  for inv in select * from public.invoices where contract_id = p_contract and status = 'chua_thu'
               and period >= date_trunc('month', p_date)::date for update loop
    dim := extract(day from (inv.period + interval '1 month' - interval '1 day'))::int;
    days := greatest(0, least(dim, (p_date - inv.period) + 1));
    fac := days::numeric / dim;
    nl := '[]'::jsonb; ch := false;
    for x in select * from jsonb_array_elements(inv.lines) loop
      if jsonb_typeof(x) = 'object' and x->>'k' in ('phong', 'dich_vu', 'xe') then
        full_amt := coalesce((x->>'full')::numeric, (x->>'amount')::numeric);
        amt := round(full_amt * fac); rt := coalesce((x->>'rate')::numeric, 0); pre := round(amt / (1 + rt / 100));
        x := x || jsonb_build_object('full', full_amt, 'amount', amt, 'pre', pre, 'vat', amt - pre, 'fix', true,
               'detail', days || '/' || dim || ' ngày, trả phòng ' || to_char(p_date, 'DD/MM'));
        ch := true;
      end if;
      nl := nl || jsonb_build_array(x);
    end loop;
    if ch then
      perform set_config('app.invoice_refresh', '1', true);
      update public.invoices set lines = nl, amount = public.invoice_lines_sum(nl, 'amount'), vat_amount = public.invoice_lines_sum(nl, 'vat'),
        note = left(concat_ws(E'\n', nullif(btrim(regexp_replace(coalesce(note, ''), E'\\[Tính lại theo ngày trả phòng[^\\]]*\\]', '', 'g')), ''),
               '[Tính lại theo ngày trả phòng ' || to_char(p_date, 'DD/MM/YYYY') || ': ' || days || '/' || dim || ' ngày]'), 2000)
       where id = inv.id;
      perform set_config('app.invoice_refresh', '', true);
    end if;
  end loop;
end $$;
revoke execute on function public.invoice_prorate_checkout(uuid, date) from public, anon, authenticated;

do $$
declare d text; a text := E'  returning * into k;\n  return to_jsonb(k);';
begin
  d := pg_get_functiondef('public.checkout_save(uuid,date,text,jsonb)'::regprocedure);
  if position(a in d) = 0 then raise exception '179: không thấy đoạn cuối checkout_save'; end if;
  execute replace(d, a, E'  returning * into k;\n  perform public.invoice_prorate_checkout(c.id, p_date);\n  return to_jsonb(k);');

  d := pg_get_functiondef('public.checkout_quote(uuid)'::regprocedure);
  a := '''check'', public.checkout_check(c));';
  if position(a in d) = 0 then raise exception '179: không thấy đoạn cuối checkout_quote'; end if;
  execute replace(d, a, '''check'', public.checkout_check(c),
    ''thu_du'', case when k.checkout_date is null then 0 else coalesce((
      select round(sum((l->>''amount'')::numeric * (1 - greatest(0, least(extract(day from (i.period + interval ''1 month'' - interval ''1 day''))::int, (k.checkout_date - i.period) + 1))::numeric
                                                     / extract(day from (i.period + interval ''1 month'' - interval ''1 day''))::numeric)))
        from public.invoices i cross join lateral jsonb_array_elements(i.lines) l
       where i.contract_id = c.id and i.status = ''da_thu'' and i.period >= date_trunc(''month'', k.checkout_date)::date
         and l->>''k'' in (''phong'', ''dich_vu'', ''xe'')), 0) end);');
end $$;

-- ============================================================ 5. chi phí: sale chọn 3 hình thức, "Công ty trả" chờ kế toán
alter table public.building_expenses drop constraint if exists building_expenses_settle_status_check;
alter table public.building_expenses add constraint building_expenses_settle_status_check
  check (settle_status in ('chua_quyet_toan', 'cho_quyet_toan', 'da_quyet_toan', 'cho_xac_nhan'));

create or replace function public.expense_save(p_id uuid, p_building uuid, p_date date, p_category text, p_amount numeric,
                                               p_note text, p_source text default 'nhan_vien')
returns uuid language plpgsql security definer set search_path = public as $$
declare nid uuid; e public.building_expenses; me uuid := auth.uid(); payer boolean := public.is_payer();
  src text := coalesce(nullif(p_source, ''), 'nhan_vien'); st text; who text; bc text; u uuid;
begin
  if public.app_role() is null then raise exception 'Cần đăng nhập bằng tài khoản nhân sự'; end if;
  if p_building is null then raise exception 'Chọn toà nhà'; end if;
  if not (payer or public.can_access_building(p_building)) then raise exception 'Bạn không phụ trách toà này'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Số tiền chi phải lớn hơn 0'; end if;
  if src not in ('nhan_vien', 'cong_ty', 'chua_chi') then raise exception 'Hình thức chi không hợp lệ'; end if;
  -- "Công ty trả" do Quản lý / Kế toán ghi: đã quyết toán; người khác ghi: chờ kế toán xác nhận
  st := case when src = 'cong_ty' and payer then 'da_quyet_toan' when src = 'cong_ty' then 'cho_xac_nhan' else 'chua_quyet_toan' end;
  if p_id is null then
    insert into public.building_expenses (building_id, spent_on, category, amount, note, paid_by, pay_source, settle_status, settled_at, settle_note)
    values (p_building, coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date), coalesce(nullif(btrim(p_category),''), 'Khác'), p_amount,
            nullif(btrim(coalesce(p_note,'')),''), case when src = 'nhan_vien' then me end, src, st,
            case when st = 'da_quyet_toan' then now() end,
            case when st = 'da_quyet_toan' then 'Công ty thanh toán trực tiếp' when st = 'cho_xac_nhan' then 'Công ty trả – chờ kế toán xác nhận'
                 when src = 'chua_chi' then 'Chưa chi tiền, tạm ghi nhận chi phí' end)
    returning id into nid;
  else
    select * into e from public.building_expenses where id = p_id for update;
    if not found then raise exception 'Không tìm thấy khoản chi'; end if;
    if e.settle_status not in ('chua_quyet_toan', 'cho_xac_nhan') and not (payer and e.request_id is null) then
      raise exception 'Khoản chi đã gắn đề nghị hoặc đã quyết toán, không sửa được';
    end if;
    if not (payer or e.paid_by = me or (e.settle_status = 'cho_xac_nhan' and e.created_by = me)
            or (e.pay_source = 'chua_chi' and public.can_access_building(e.building_id))) then
      raise exception 'Chỉ người ghi khoản chi hoặc Kế toán sửa khoản chi này';
    end if;
    update public.building_expenses set building_id = p_building, spent_on = coalesce(p_date, spent_on),
      category = coalesce(nullif(btrim(p_category),''), 'Khác'), amount = p_amount, note = nullif(btrim(coalesce(p_note,'')),'')
    where id = p_id;
    if e.pay_source = 'chua_chi' and src <> 'chua_chi' then
      update public.building_expenses set pay_source = src, paid_by = case when src = 'nhan_vien' then me end, settle_status = st,
        settled_at = case when st = 'da_quyet_toan' then now() end,
        settle_note = case when st = 'da_quyet_toan' then 'Công ty thanh toán trực tiếp' when st = 'cho_xac_nhan' then 'Công ty trả – chờ kế toán xác nhận' end
      where id = p_id;
    end if;
    nid := p_id;
  end if;
  if st = 'cho_xac_nhan' and (p_id is null or e.settle_status is distinct from 'cho_xac_nhan') then
    select full_name into who from public.profiles where id = me;
    select code into bc from public.buildings where id = p_building;
    for u in select id from public.payer_ids() id where id <> me loop
      perform public.notify(u, 'nhac_thu_tien', 'Chờ xác nhận chi · ' || bc,
        coalesce(who, 'Nhân viên') || ' ghi khoản công ty trả ' || to_char(p_amount, 'FM999G999G999G999') || ' đ (' || coalesce(nullif(btrim(p_category), ''), 'Khác') || '). Mở Chi phí toà để xác nhận.',
        'building', p_building, 'exp-confirm-' || nid || '-' || u);
    end loop;
  end if;
  return nid;
end $$;
revoke execute on function public.expense_save(uuid, uuid, date, text, numeric, text, text) from public, anon;
grant execute on function public.expense_save(uuid, uuid, date, text, numeric, text, text) to authenticated;

create or replace function public.expense_confirm(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e public.building_expenses;
begin
  if not public.is_payer() then raise exception 'Chỉ Kế toán hoặc Quản lý xác nhận khoản công ty trả'; end if;
  select * into e from public.building_expenses where id = p_id for update;
  if not found then raise exception 'Không tìm thấy khoản chi'; end if;
  if e.settle_status <> 'cho_xac_nhan' then raise exception 'Khoản chi không ở trạng thái chờ xác nhận'; end if;
  update public.building_expenses set settle_status = 'da_quyet_toan', settled_at = now(),
    settle_note = 'Công ty thanh toán trực tiếp · Kế toán xác nhận' where id = p_id;
end $$;
revoke execute on function public.expense_confirm(uuid) from public, anon;
grant execute on function public.expense_confirm(uuid) to authenticated;

create or replace function public.expense_delete(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e public.building_expenses;
begin
  select * into e from public.building_expenses where id = p_id for update;
  if not found then raise exception 'Không tìm thấy khoản chi'; end if;
  if e.request_id is not null or e.settle_status = 'cho_quyet_toan' then raise exception 'Khoản chi đang gắn đề nghị, gỡ khỏi đề nghị trước'; end if;
  if not (public.is_payer()
          or (e.paid_by = auth.uid() and e.settle_status = 'chua_quyet_toan')
          or (e.created_by = auth.uid() and e.settle_status = 'cho_xac_nhan')
          or (e.pay_source = 'chua_chi' and public.can_access_building(e.building_id))) then
    raise exception 'Chỉ người ghi khoản chi (khi chưa quyết toán) hoặc Kế toán xoá khoản chi';
  end if;
  delete from public.building_expenses where id = p_id;
end $$;

-- Khoản "Công ty trả" chờ xác nhận chưa tính vào dòng tiền
do $$
declare d text; f text;
begin
  foreach f in array array['public.report_cashflow(date,date,text)', 'public.report_cashflow_detail(date,date)', 'public.report_cashflow_docs(date,date)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('e.pay_source <> ''chua_chi''' in d) = 0 then raise exception '179: không thấy đoạn chi trong %', f; end if;
    d := replace(d, 'e.pay_source <> ''chua_chi''', 'e.pay_source <> ''chua_chi'' and e.settle_status <> ''cho_xac_nhan''');
    execute d;
  end loop;
end $$;
