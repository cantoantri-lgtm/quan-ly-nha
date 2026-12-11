-- Khách lưu trú qua ngày, đợt 2 (anh Trí chốt 11/12/2026):
--  * Kế toán xác nhận tiền Agoda / Trip.com về tài khoản: chọn các đơn, nhập số tiền nhận. Doanh thu ghi số gộp (giá khách trả) theo ngày tiền về.
--    Email có hoa hồng thì lấy theo email; email không có thì hoa hồng = tổng giá − số tiền nhận, chia theo tỉ lệ tiền từng đơn.
--  * Hoa hồng OTA ghi thành khoản chi "Hoa hồng OTA" (công ty trả, đã quyết toán) cùng ngày ghi doanh thu đơn.
--  * Báo cáo lưu trú: đêm phòng, đêm có khách, doanh thu chia theo đêm, hoa hồng, theo toà / phòng / kênh (report_stay_kpi).
--  * Hoá đơn GTGT: thêm đơn lưu trú đã thu vào vat_invoice_report, 1 dòng "Tiền phòng lưu trú phòng X toà Y từ ngày dd/mm đến ngày dd/mm".
--    Thuế suất 8% cho tiền thu đến hết 31/12/2026 (NQ 204/2025/QH15, NĐ 174/2025/NĐ-CP), 10% từ 01/01/2027. Kế toán xác nhận lại.

alter table public.stays add column if not exists payout_id uuid;
alter table public.stays add column if not exists commission_expense_id uuid references public.building_expenses(id) on delete set null;

create table if not exists public.stay_payouts (
  id uuid primary key default gen_random_uuid(),
  building_id uuid not null references public.buildings(id),
  source text not null check (source in ('agoda', 'trip', 'booking', 'khac')),
  received_on date not null,
  amount numeric not null check (amount > 0),     -- số tiền thực nhận
  gross numeric not null,                         -- tổng giá khách trả của các đơn
  commission numeric not null,                    -- tổng hoa hồng ghi nhận
  diff numeric not null default 0,                -- số nhận − (gộp − hoa hồng email); khác 0 thì kế toán kiểm tra
  stays_count int not null,
  note text check (note is null or char_length(note) <= 300),
  created_by uuid references public.profiles(id) default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists stay_payouts_building on public.stay_payouts(building_id, received_on);
create index if not exists stays_payout on public.stays(payout_id);
create index if not exists stays_commission_exp on public.stays(commission_expense_id);
do $$ begin
  alter table public.stays add constraint stays_payout_fk foreign key (payout_id) references public.stay_payouts(id) on delete set null;
exception when duplicate_object then null; end $$;

alter table public.stay_payouts enable row level security;
revoke all on public.stay_payouts from anon, authenticated;
grant select on public.stay_payouts to authenticated;
drop policy if exists stay_payouts_select on public.stay_payouts;
create policy stay_payouts_select on public.stay_payouts for select to authenticated using (public.luu_tru_can_view(building_id));

-- ghi doanh thu + chi phí hoa hồng khi đơn được thu tiền (thay bản SQL 153)
create or replace function public.stay_record_paid(p_stay uuid, p_via text, p_at timestamptz, p_ref text, p_by uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays; d date := (p_at at time zone 'Asia/Ho_Chi_Minh')::date; ex uuid;
  src text;
begin
  select * into s from public.stays where id = p_stay for update;
  src := case s.source when 'truc_tiep' then 'Khách trực tiếp' when 'booking' then 'Booking.com' when 'agoda' then 'Agoda' when 'trip' then 'Trip.com' else 'Khác' end;
  update public.stays set paid_status = 'da_thu', paid_at = p_at, paid_via = p_via, paid_by = p_by, txn_ref = p_ref, updated_at = now(),
    history = public.stay_log(s.history, case p_via when 'chuyen_khoan' then 'Ngân hàng báo có '
      when 'nen_tang' then 'Kế toán xác nhận tiền ' || src || ' về, giá khách trả '
      else 'Xác nhận đã nhận chuyển khoản ' end || to_char(s.amount, 'FM999G999G999') || ' đ')
  where id = s.id;
  if s.amount > 0 then
    insert into public.nightly_revenues (building_id, room_id, revenue_date, nights, guests, source, amount, note, created_by)
    values (s.building_id, s.room_id, d, greatest(s.nights, 1), greatest(s.guests, 1), src,
      s.amount, 'Đơn lưu trú ' || s.pay_code || coalesce(' · ' || s.ota_code, ''), p_by);
  end if;
  if s.commission > 0 and s.commission_expense_id is null then
    insert into public.building_expenses (building_id, spent_on, category, amount, note, created_by, paid_by, pay_source, settle_status, settled_at, settle_note)
    values (s.building_id, d, 'Hoa hồng OTA', round(s.commission),
      'Hoa hồng ' || src || ' đơn ' || s.pay_code || coalesce(' · ' || s.ota_code, ''), p_by, null, 'cong_ty', 'da_quyet_toan', now(),
      'Nền tảng thu hoa hồng')
    returning id into ex;
    update public.stays set commission_expense_id = ex where id = s.id;
  end if;
end $$;
revoke execute on function public.stay_record_paid(uuid, text, timestamptz, text, uuid) from public, anon, authenticated;

-- kế toán xác nhận tiền nền tảng về (Agoda / Trip.com)
create or replace function public.stay_payout_confirm(p_stays uuid[], p_received_on date, p_amount numeric, p_note text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare n int; b uuid; src text; g numeric; c numeric; pid uuid; d numeric := 0; left_c numeric; k int := 0; x record; share numeric;
begin
  if not public.is_payer() then raise exception 'Chỉ Kế toán hoặc Quản lý xác nhận tiền nền tảng về'; end if;
  if coalesce(array_length(p_stays, 1), 0) = 0 then raise exception 'Chọn ít nhất 1 đơn'; end if;
  if p_received_on is null or p_received_on > (now() at time zone 'Asia/Ho_Chi_Minh')::date then raise exception 'Ngày tiền về không hợp lệ'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Nhập số tiền thực nhận'; end if;
  perform 1 from public.stays where id = any(p_stays) for update;
  select count(*), min(building_id::text)::uuid, min(source), sum(amount), sum(commission)
    into n, b, src, g, c from public.stays where id = any(p_stays);
  if n <> array_length(p_stays, 1) then raise exception 'Có đơn không tồn tại'; end if;
  if (select count(distinct building_id) from public.stays where id = any(p_stays)) > 1 then raise exception 'Chọn các đơn cùng một toà'; end if;
  if (select count(distinct source) from public.stays where id = any(p_stays)) > 1 then raise exception 'Chọn các đơn cùng một nền tảng'; end if;
  if exists (select 1 from public.stays where id = any(p_stays) and (pay_mode <> 'nen_tang' or paid_status = 'da_thu' or status = 'huy')) then
    raise exception 'Chỉ chọn đơn Agoda / Trip.com chưa xác nhận tiền và chưa huỷ';
  end if;
  if c = 0 then
    -- email không có hoa hồng: hoa hồng = gộp − thực nhận, chia theo tiền từng đơn
    if p_amount > g then raise exception 'Số tiền nhận (% đ) lớn hơn tổng giá các đơn (% đ)', to_char(p_amount, 'FM999G999G999'), to_char(g, 'FM999G999G999'); end if;
    left_c := g - p_amount;
    for x in select id, amount from public.stays where id = any(p_stays) order by amount, id loop
      k := k + 1;
      share := case when k = n then left_c else round((g - p_amount) * x.amount / nullif(g, 0)) end;
      share := least(greatest(share, 0), left_c);
      left_c := left_c - share;
      update public.stays set commission = share where id = x.id;
    end loop;
    c := g - p_amount;
  else
    d := p_amount - (g - c);
  end if;
  insert into public.stay_payouts (building_id, source, received_on, amount, gross, commission, diff, stays_count, note)
  values (b, src, p_received_on, p_amount, g, c, d, n, nullif(btrim(coalesce(p_note, '')), ''))
  returning id into pid;
  update public.stays set payout_id = pid where id = any(p_stays);
  for x in select id from public.stays where id = any(p_stays) order by checkin loop
    perform public.stay_record_paid(x.id, 'nen_tang', (p_received_on + time '12:00') at time zone 'Asia/Ho_Chi_Minh', 'Tiền về ' || to_char(p_received_on, 'DD/MM/YYYY'), auth.uid());
  end loop;
  return jsonb_build_object('id', pid, 'gross', g, 'commission', c, 'diff', d, 'count', n);
end $$;

-- báo cáo lưu trú: đêm phòng sẵn có (phòng thuê đêm × số đêm), đêm có khách, doanh thu và hoa hồng chia đều theo đêm trong kỳ
create or replace function public.report_stay_kpi(p_from date, p_to date)
returns table(building_id uuid, building_name text, room_id uuid, room_code text, source text, avail_nights int, sold_nights int, revenue numeric, commission numeric)
language plpgsql stable security definer set search_path = public as $$
declare fin boolean := public.is_payer(); days int;
begin
  if public.perm_level('bao_cao') < 1 and public.perm_level('luu_tru') < 1 then raise exception 'Bạn chưa được quyền xem báo cáo'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  if p_to - p_from > 366 then raise exception 'Chọn khoảng tối đa 1 năm'; end if;
  days := p_to - p_from + 1;
  return query
  with vis as (
    select b.id, b.code || ' · ' || b.name nm from public.buildings b
    where fin or public.can_access_building(b.id) or public.luu_tru_can_view(b.id)
  ), av as (
    select r.building_id b, r.id r, r.code rc, null::text src, days av, 0 sold, 0::numeric rev, 0::numeric com
    from public.rooms r join vis on vis.id = r.building_id where r.rent_mode = 'dem'
  ), st as (
    select s.building_id b, s.room_id r, rm.code rc, s.source src, 0 av,
      (least(s.checkout, p_to + 1) - greatest(s.checkin, p_from)) n, s.nights tot, s.amount, s.commission
    from public.stays s join vis on vis.id = s.building_id left join public.rooms rm on rm.id = s.room_id
    where s.status <> 'huy' and s.checkin <= p_to and s.checkout > p_from
  ), all_rows as (
    select * from av
    union all
    select st.b, st.r, st.rc, st.src, 0, st.n, round(st.amount * st.n / greatest(st.tot, 1)), round(st.commission * st.n / greatest(st.tot, 1)) from st
  )
  select a.b, vis.nm, a.r, coalesce(a.rc, 'Chưa xếp phòng'), a.src, sum(a.av)::int, sum(a.sold)::int, sum(a.rev), sum(a.com)
  from all_rows a join vis on vis.id = a.b
  group by a.b, vis.nm, a.r, a.rc, a.src;
end $$;
revoke execute on function public.report_stay_kpi(date, date) from public, anon;
grant execute on function public.report_stay_kpi(date, date) to authenticated;
revoke execute on function public.stay_payout_confirm(uuid[], date, numeric, text) from public, anon;
grant execute on function public.stay_payout_confirm(uuid[], date, numeric, text) to authenticated;

-- hoá đơn GTGT: thêm đơn lưu trú đã thu (ngày thu = ngày ghi doanh thu)
create or replace function public.vat_invoice_report(p_from date, p_to date)
 returns table(invoice_id uuid, collected_at date, building_id uuid, building_code text, building_address text, room_code text, tenant_name text, phone text, id_number text, id_type text, id_address text, amount numeric, content text, paid_via text, collected_by_name text, contract_code text, lines jsonb, vat_amount numeric, txn_ref text, period date, sale_id uuid, sale_name text)
 language plpgsql stable security definer set search_path to 'public'
as $function$
begin
  if public.perm_level('hd_gtgt') < 1 then
    raise exception 'Chỉ Quản lý hoặc Kế toán xem được danh sách xuất hoá đơn';
  end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  if p_to - p_from > 366 then raise exception 'Chọn khoảng tối đa 1 năm'; end if;
  return query
    with sale as (
      select distinct on (bm.building_id) bm.building_id, p.id, p.full_name
        from public.building_members bm
        join public.profiles p on p.id = bm.user_id and p.is_active
        join public.org_staff s on s.profile_id = p.id and s.team = 'KD tòa nhà' and not s.is_leader
       where not coalesce(bm.ho_tro, false)
       order by bm.building_id, p.full_name),
    stay as (
      select s.*, (s.paid_at at time zone 'Asia/Ho_Chi_Minh')::date pd,
        ('Tiền phòng lưu trú phòng ' || coalesce(r.code, '') || ' toà ' || b.code || ' từ ngày ' || to_char(s.checkin, 'DD/MM')
          || ' đến ngày ' || to_char(s.checkout, 'DD/MM'))::text ct,
        r.code rcode, b.code bcode, b.address baddr,
        (select t.id from public.stay_guests g join public.tenants t on t.id = g.tenant_id where g.stay_id = s.id order by t.created_at, t.id limit 1) tid
      from public.stays s join public.buildings b on b.id = s.building_id left join public.rooms r on r.id = s.room_id
      where s.paid_status = 'da_thu' and (s.paid_at at time zone 'Asia/Ho_Chi_Minh')::date between p_from and p_to)
    select i.id, i.collected_at, b.id, b.code, b.address, r.code,
           t.full_name, t.phone, t.id_number, t.id_type, t.id_address, i.amount,
           ('Tiền thuê phòng ' || r.code || ' tháng ' || to_char(i.period, 'MM/YYYY'))::text,
           i.paid_via, pr.full_name, c.code, i.lines, i.vat_amount, i.txn_ref,
           i.period, sale.id, sale.full_name
    from public.invoices i
    join public.contracts c on c.id = i.contract_id
    join public.rooms r on r.id = c.room_id
    join public.buildings b on b.id = i.building_id
    join public.tenants t on t.id = c.tenant_id
    left join public.profiles pr on pr.id = i.collected_by
    left join sale on sale.building_id = b.id
    where i.status = 'da_thu' and i.collected_at between p_from and p_to
    union all
    select st.id, st.pd, st.building_id, st.bcode, st.baddr, coalesce(st.rcode, ''),
           coalesce(t.full_name, st.guest_name), coalesce(t.phone, st.guest_phone), t.id_number, t.id_type, t.id_address, st.amount,
           st.ct, case when st.paid_via = 'nen_tang' then 'chuyen_khoan' else st.paid_via end, pr.full_name, st.pay_code,
           jsonb_build_array(jsonb_build_object('k', 'luu_tru', 'label', st.ct, 'amount', st.amount,
             'rate', case when st.pd < date '2027-01-01' then 8 else 10 end)),
           null::numeric, st.txn_ref, null::date, sale.id, sale.full_name
    from stay st
    left join public.tenants t on t.id = st.tid
    left join public.profiles pr on pr.id = st.paid_by
    left join sale on sale.building_id = st.building_id
    order by 2, 4, 6;
end $function$;
