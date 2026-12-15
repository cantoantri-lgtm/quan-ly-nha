-- 173: Khoản chi toà "Chưa chi tiền, tạm ghi nhận chi phí" (pay_source = 'chua_chi')
--  * Ghi nhận chi phí vào sổ thu chi / lợi nhuận của tháng, nhưng chưa có tiền ra: không ai ứng, không vào đề nghị thanh toán,
--    không tính vào báo cáo dòng tiền (report_cashflow, report_cashflow_detail).
--  * Ai ghi: Quản lý, Kế toán (is_payer) hoặc người quản lý toà (can_manage_building).
--  * Khi trả tiền thật: sửa khoản đó, đổi hình thức sang "Công ty trả trực tiếp" (Quản lý / Kế toán → đã quyết toán)
--    hoặc "Nhân viên tự ứng tiền" (người sửa thành người ứng, chờ quyết toán như thường).
--  * Khoản chi "Tiền thuê nhà" thêm ở giao diện (src/lib/expense.ts), không cần đổi CSDL.

alter table public.building_expenses drop constraint if exists building_expenses_pay_source_check;
alter table public.building_expenses add constraint building_expenses_pay_source_check
  check (pay_source in ('nhan_vien', 'cong_ty', 'chua_chi'));

create or replace function public.expense_save(p_id uuid, p_building uuid, p_date date, p_category text, p_amount numeric,
                                               p_note text, p_source text default 'nhan_vien')
returns uuid language plpgsql security definer set search_path = public as $$
declare nid uuid; e public.building_expenses; me uuid := auth.uid(); payer boolean := public.is_payer();
  src text := coalesce(nullif(p_source, ''), 'nhan_vien');
begin
  if public.app_role() is null then raise exception 'Cần đăng nhập bằng tài khoản nhân sự'; end if;
  if p_building is null then raise exception 'Chọn toà nhà'; end if;
  if not (payer or public.can_access_building(p_building)) then raise exception 'Bạn không phụ trách toà này'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Số tiền chi phải lớn hơn 0'; end if;
  if src not in ('nhan_vien', 'cong_ty', 'chua_chi') then raise exception 'Hình thức chi không hợp lệ'; end if;
  if src = 'cong_ty' and not payer then raise exception 'Chỉ Quản lý hoặc Kế toán ghi khoản công ty trả trực tiếp'; end if;
  if src = 'chua_chi' and not (payer or public.can_manage_building(p_building)) then
    raise exception 'Chỉ Quản lý, Kế toán hoặc người quản lý toà ghi khoản chưa chi tiền';
  end if;
  if p_id is null then
    insert into public.building_expenses (building_id, spent_on, category, amount, note, paid_by, pay_source, settle_status, settled_at, settle_note)
    values (p_building, coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date), coalesce(nullif(btrim(p_category),''), 'Khác'), p_amount,
            nullif(btrim(coalesce(p_note,'')),''), case when src = 'nhan_vien' then me end, src,
            case when src = 'cong_ty' then 'da_quyet_toan' else 'chua_quyet_toan' end,
            case when src = 'cong_ty' then now() end,
            case src when 'cong_ty' then 'Công ty thanh toán trực tiếp' when 'chua_chi' then 'Chưa chi tiền, tạm ghi nhận chi phí' end)
    returning id into nid;
  else
    select * into e from public.building_expenses where id = p_id for update;
    if not found then raise exception 'Không tìm thấy khoản chi'; end if;
    if e.settle_status <> 'chua_quyet_toan' and not (payer and e.request_id is null) then
      raise exception 'Khoản chi đã gắn đề nghị hoặc đã quyết toán, không sửa được';
    end if;
    if e.pay_source = 'chua_chi' then
      if not (payer or public.can_manage_building(e.building_id)) then
        raise exception 'Chỉ Quản lý, Kế toán hoặc người quản lý toà sửa khoản chưa chi tiền';
      end if;
    elsif not (payer or e.paid_by = me) then
      raise exception 'Chỉ người ứng tiền hoặc Kế toán sửa khoản chi này';
    end if;
    update public.building_expenses set building_id = p_building, spent_on = coalesce(p_date, spent_on),
      category = coalesce(nullif(btrim(p_category),''), 'Khác'), amount = p_amount, note = nullif(btrim(coalesce(p_note,'')),'')
    where id = p_id;
    -- Khoản chưa chi tiền: đổi được hình thức khi đã trả tiền thật
    if e.pay_source = 'chua_chi' and src <> 'chua_chi' then
      update public.building_expenses set pay_source = src,
        paid_by = case when src = 'nhan_vien' then me end,
        settle_status = case when src = 'cong_ty' then 'da_quyet_toan' else 'chua_quyet_toan' end,
        settled_at = case when src = 'cong_ty' then now() end,
        settle_note = case when src = 'cong_ty' then 'Công ty thanh toán trực tiếp' end
      where id = p_id;
    end if;
    nid := p_id;
  end if;
  return nid;
end $$;
revoke execute on function public.expense_save(uuid, uuid, date, text, numeric, text, text) from public, anon;
grant execute on function public.expense_save(uuid, uuid, date, text, numeric, text, text) to authenticated;

create or replace function public.expense_delete(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e public.building_expenses;
begin
  select * into e from public.building_expenses where id = p_id for update;
  if not found then raise exception 'Không tìm thấy khoản chi'; end if;
  if e.request_id is not null or e.settle_status = 'cho_quyet_toan' then raise exception 'Khoản chi đang gắn đề nghị, gỡ khỏi đề nghị trước'; end if;
  if not (public.is_payer()
          or (e.paid_by = auth.uid() and e.settle_status = 'chua_quyet_toan')
          or (e.pay_source = 'chua_chi' and public.can_manage_building(e.building_id))) then
    raise exception 'Chỉ người ứng tiền (khi chưa quyết toán) hoặc Kế toán xoá khoản chi';
  end if;
  delete from public.building_expenses where id = p_id;
end $$;

-- Báo cáo dòng tiền: khoản chưa chi tiền không phải tiền ra
do $$
declare f text; d text; a text := 'from public.building_expenses e where fin and';
begin
  foreach f in array array['public.report_cashflow(date,date,text)', 'public.report_cashflow_detail(date,date)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position(a in d) = 0 then raise exception '173: không thấy đoạn cần vá trong %', f; end if;
    d := replace(d, a, a || ' e.pay_source <> ''chua_chi'' and');
    execute d;
  end loop;
end $$;
