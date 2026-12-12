-- Thu khác của toà (anh Trí chốt 12/12/2026): thêm khoản "Tiền phòng", "Tiền cọc"; mỗi khoản có trước thuế, thuế suất, tiền thuế.
--  * amount vẫn là số đã gồm thuế (số khách đưa). vat_rate 0 / 5 / 8 / 10; pre_amount = round(amount / (1 + rate)), vat_amount = amount − pre_amount.
--    Thuế suất mặc định: Tiền phòng 10%, Tiền cọc 0% (cọc không phải doanh thu), khoản khác 8%.
--  * Báo cáo thu chi: "Tiền phòng" cộng vào cột tiền phòng, "Tiền cọc" vào cột tiền cọc (không tính doanh thu), khoản khác vẫn là thu khác.
--    Doanh thu thực thu (cash_revenue) không cộng tiền cọc thu khác, đưa vào phần cọc.

alter table public.building_incomes add column if not exists vat_rate numeric check (vat_rate is null or vat_rate in (0, 5, 8, 10));
alter table public.building_incomes add column if not exists pre_amount numeric(14,0);
alter table public.building_incomes add column if not exists vat_amount numeric(14,0);

create or replace function public.income_default_rate(p_category text) returns numeric
language sql immutable set search_path = public as $$
  select case btrim(coalesce(p_category, '')) when 'Tiền phòng' then 10 when 'Tiền cọc' then 0 else 8 end::numeric
$$;

create or replace function public.tg_building_incomes_vat() returns trigger
language plpgsql set search_path = public as $$
begin
  new.vat_rate := coalesce(new.vat_rate, public.income_default_rate(new.category));
  new.pre_amount := round(new.amount / (1 + new.vat_rate / 100));
  new.vat_amount := new.amount - new.pre_amount;
  return new;
end $$;
drop trigger if exists building_incomes_vat on public.building_incomes;
create trigger building_incomes_vat before insert or update of amount, vat_rate, category on public.building_incomes
  for each row execute function public.tg_building_incomes_vat();
update public.building_incomes set vat_rate = null where vat_rate is null;

-- income_save: thêm thuế suất (để trống = theo khoản thu)
drop function if exists public.income_save(uuid, uuid, date, text, numeric, text, text, text);
create or replace function public.income_save(p_id uuid, p_building uuid, p_date date, p_category text, p_amount numeric,
                                              p_note text, p_method text default 'tien_mat', p_payer_name text default null,
                                              p_vat_rate numeric default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare nid uuid; x public.building_incomes; me uuid := auth.uid(); payer boolean := public.is_payer();
  m text := coalesce(nullif(p_method, ''), 'tien_mat'); b public.buildings; u record;
  cat text := coalesce(nullif(btrim(p_category), ''), 'Khác');
  rt numeric := coalesce(p_vat_rate, public.income_default_rate(p_category));
begin
  if public.app_role() is null then raise exception 'Cần đăng nhập bằng tài khoản nhân sự'; end if;
  if p_building is null then raise exception 'Chọn toà nhà'; end if;
  if not (payer or public.can_access_building(p_building)) then raise exception 'Bạn không phụ trách toà này'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Số tiền thu phải lớn hơn 0'; end if;
  if m not in ('tien_mat', 'chuyen_khoan') then raise exception 'Hình thức thu không hợp lệ'; end if;
  if rt not in (0, 5, 8, 10) then raise exception 'Thuế suất chỉ nhận 0, 5, 8 hoặc 10%%'; end if;
  if p_date is not null and p_date > (now() at time zone 'Asia/Ho_Chi_Minh')::date then raise exception 'Ngày thu không được sau hôm nay'; end if;
  if p_id is null then
    insert into public.building_incomes (building_id, received_on, category, amount, vat_rate, note, payer_name, method, received_by, handover_status, handed_at)
    values (p_building, coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date), cat,
            round(p_amount), rt, nullif(btrim(coalesce(p_note, '')), ''), nullif(btrim(coalesce(p_payer_name, '')), ''), m, me,
            case when m = 'chuyen_khoan' then 'da_nop' else 'chua_nop' end, case when m = 'chuyen_khoan' then now() end)
    returning id into nid;
    if m = 'tien_mat' then
      select * into b from public.buildings where id = p_building;
      for u in select id from public.payer_ids() id where id <> me loop
        perform public.notify(u.id, 'khac', 'Tiền mặt thu khác cần nộp',
          coalesce((select full_name from public.profiles where id = me), 'Nhân viên') || ' thu ' || to_char(round(p_amount), 'FM999G999G999G999') || ' đ · '
          || b.code || ' · ' || cat, 'building', p_building, 'thu-khac-' || nid || '-' || u.id);
      end loop;
    end if;
  else
    select * into x from public.building_incomes where id = p_id for update;
    if not found then raise exception 'Không tìm thấy khoản thu'; end if;
    if not payer and (x.received_by is distinct from me or x.handover_status <> 'chua_nop') then
      raise exception 'Chỉ người ghi (khi chưa nộp tiền) hoặc Kế toán sửa khoản thu này';
    end if;
    update public.building_incomes set building_id = p_building, received_on = coalesce(p_date, received_on),
      category = cat, amount = round(p_amount), vat_rate = rt,
      note = nullif(btrim(coalesce(p_note, '')), ''), payer_name = nullif(btrim(coalesce(p_payer_name, '')), ''),
      method = m,
      handover_status = case when m = 'chuyen_khoan' then 'da_nop' else handover_status end,
      handed_at = case when m = 'chuyen_khoan' then coalesce(handed_at, now()) else handed_at end,
      updated_at = now()
    where id = p_id returning id into nid;
  end if;
  return nid;
end $$;
revoke execute on function public.income_save(uuid, uuid, date, text, numeric, text, text, text, numeric) from public, anon;
grant execute on function public.income_save(uuid, uuid, date, text, numeric, text, text, text, numeric) to authenticated;

-- báo cáo: Tiền phòng → cột tiền phòng, Tiền cọc → cột cọc
do $$
declare fn text; d text;
begin
  foreach fn in array array['public.report_cashflow_detail(date,date)', 'public.report_cashflow(date,date,text)'] loop
    d := pg_get_functiondef(fn::regprocedure);
    if position('''pt'', x.amount from public.building_incomes x' in d) = 0 then raise exception 'Không thấy đoạn cần sửa trong %', fn; end if;
    execute replace(d, '''pt'', x.amount from public.building_incomes x',
      'case x.category when ''Tiền cọc'' then ''coc'' when ''Tiền phòng'' then ''tp'' else ''pt'' end, x.amount from public.building_incomes x');
  end loop;
  d := pg_get_functiondef('public.cash_revenue(date,date,uuid[])'::regprocedure);
  if position('oth as (select coalesce(sum(x.amount), 0) s from public.building_incomes x' in d) = 0 then raise exception 'Không thấy đoạn cần sửa trong cash_revenue'; end if;
  d := replace(d, 'oth as (select coalesce(sum(x.amount), 0) s from public.building_incomes x',
    'oth as (select coalesce(sum(x.amount) filter (where x.category <> ''Tiền cọc''), 0) s, coalesce(sum(x.amount) filter (where x.category = ''Tiền cọc''), 0) dep from public.building_incomes x');
  d := replace(d, '''deposit'', bil.dep)', '''deposit'', bil.dep + oth.dep)');
  execute d;
end $$;
