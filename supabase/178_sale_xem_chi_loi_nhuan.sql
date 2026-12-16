-- 178: Sale (có quyền Báo cáo) xem chi và lợi nhuận của các toà mình phụ trách; báo cáo thu chi mở tới từng chứng từ.
--  * report_cashflow, report_cashflow_detail: khoản chi (nhập tay, ĐNTT / tạm ứng) hiện cho người phụ trách toà, không chỉ Quản lý / Kế toán.
--  * building_ledger, report_profit_lines, report_profit: người có quyền Báo cáo xem được, chỉ các toà can_access_building.
--  * report_cashflow_docs: từng chứng từ thu / chi (hoá đơn, phiếu thu, thu khác, thuê đêm, khoản chi, đề nghị) cho báo cáo Thu chi.
do $$
declare d text; f text;
begin
  foreach f in array array['public.report_cashflow(date,date,text)', 'public.report_cashflow_detail(date,date)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('where fin and e.pay_source' in d) = 0 then raise exception '178: không thấy đoạn chi trong %', f; end if;
    d := replace(d, 'where fin and e.pay_source', 'where (fin or public.can_access_building(e.building_id)) and e.pay_source');
    d := replace(d, 'where fin and q.kind', 'where (fin or (q.building_id is not null and public.can_access_building(q.building_id))) and q.kind');
    execute d;
  end loop;

  d := pg_get_functiondef('public.building_ledger(uuid,date,date)'::regprocedure);
  if position('if not public.is_payer() then raise exception ''Chỉ Quản lý hoặc Kế toán xem sổ thu chi''; end if;' in d) = 0
     or position('select b.id, b.code from public.buildings b where p_building is null or b.id = p_building' in d) = 0 then
    raise exception '178: không thấy đoạn cần vá trong building_ledger';
  end if;
  d := replace(d, 'if not public.is_payer() then raise exception ''Chỉ Quản lý hoặc Kế toán xem sổ thu chi''; end if;',
                  'if not public.is_payer() and public.perm_level(''bao_cao'') < 1 then raise exception ''Bạn chưa được quyền xem báo cáo''; end if;');
  d := replace(d, 'select b.id, b.code from public.buildings b where p_building is null or b.id = p_building',
                  'select b.id, b.code from public.buildings b where (p_building is null or b.id = p_building) and (public.is_payer() or public.can_access_building(b.id))');
  execute d;

  foreach f in array array['public.report_profit_lines(date,date)', 'public.report_profit(date,date)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('if not public.is_payer() then raise exception' in d) = 0 then raise exception '178: không thấy kiểm tra quyền trong %', f; end if;
    d := replace(d, 'if not public.is_payer() then raise exception', 'if not public.is_payer() and public.perm_level(''bao_cao'') < 1 then raise exception');
    execute d;
  end loop;
end $$;

create or replace function public.report_cashflow_docs(p_from date, p_to date)
returns table(building_id uuid, building_name text, room_id uuid, room_code text, user_key text, user_name text,
              tien_phong numeric, phieu_thu numeric, doanh_thu_dem numeric, tien_coc numeric, chi numeric, thu numeric, rong numeric,
              d date, content text, doc_kind text, doc_id uuid)
language plpgsql stable security definer set search_path = public as $$
declare fin boolean := public.is_payer();
begin
  if public.perm_level('bao_cao') < 1 then raise exception 'Bạn chưa được quyền xem báo cáo'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  return query
  with f as (
    select i.building_id b, c.room_id r, i.collected_by u, 'tp'::text k, i.amount a, i.collected_at::date dd,
      'Hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') ct, 'hoa_don'::text dk, i.id di
      from public.invoices i left join public.contracts c on c.id = i.contract_id
      where i.status = 'da_thu' and i.collected_at between p_from and p_to
    union all
    select cb.building_id, coalesce(cb.room_id, cp.room_id), cb.confirmed_by, case when cb.kind = 'tien_coc' then 'coc' else 'pt' end, cb.amount,
      (cb.confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date,
      coalesce(nullif(cb.note, ''), case cb.kind::text when 'tien_coc' then 'Tiền cọc' when 'tien_phong' then 'Tiền phòng' when 'dien' then 'Tiền điện'
                                         when 'nuoc' then 'Tiền nước' when 'phi_dich_vu' then 'Phí dịch vụ' else 'Khoản thu khách' end), 'phieu_thu', cb.id
      from public.customer_bills cb left join public.customer_profiles cp on cp.id = cb.customer_id
      where cb.kind not in ('nhan_phong', 'tra_phong') and cb.status = 'da_thanh_toan'
        and (cb.confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date between p_from and p_to
    union all
    select x.building_id, null::uuid, x.received_by, case x.category when 'Tiền cọc' then 'coc' when 'Tiền phòng' then 'tp' else 'pt' end, x.amount,
      x.received_on, x.category || coalesce(' · ' || nullif(x.note, ''), ''), 'thu_khac', x.id
      from public.building_incomes x where x.received_on between p_from and p_to
    union all
    select n.building_id, n.room_id, n.created_by, 'dem', n.amount, n.revenue_date, coalesce(nullif(n.note, ''), n.nights || ' đêm'), 'thue_dem', n.id
      from public.nightly_revenues n where n.revenue_date between p_from and p_to
    union all
    select e.building_id, null::uuid, e.created_by, 'chi', e.amount, e.spent_on, e.category || coalesce(' · ' || nullif(e.note, ''), ''), 'khoan_chi', e.id
      from public.building_expenses e
      where (fin or public.can_access_building(e.building_id)) and e.pay_source <> 'chua_chi' and e.spent_on between p_from and p_to
    union all
    select q.building_id, null::uuid, q.requester_id, 'chi', q.amount - coalesce((select sum(x.amount) from public.building_expenses x where x.request_id = q.id), 0),
      coalesce((q.paid_at at time zone 'Asia/Ho_Chi_Minh')::date, q.doc_date, (q.created_at at time zone 'Asia/Ho_Chi_Minh')::date),
      coalesce(q.expense_category, 'Đề nghị') || coalesce(' · ' || nullif(q.reason, ''), ''), 'de_nghi', q.id
      from public.requests q
      where (fin or (q.building_id is not null and public.can_access_building(q.building_id)))
        and q.kind in ('thanh_toan', 'tam_ung') and q.status in ('da_duyet', 'hoan_tat') and q.building_id is not null and q.amount > 0
        and q.amount > coalesce((select sum(x.amount) from public.building_expenses x where x.request_id = q.id), 0)
        and coalesce((q.paid_at at time zone 'Asia/Ho_Chi_Minh')::date, q.doc_date, (q.created_at at time zone 'Asia/Ho_Chi_Minh')::date) between p_from and p_to
  ), v as (
    select * from f where fin or f.b is null or public.can_access_building(f.b)
  )
  select v.b, coalesce(bd.code || ' · ' || bd.name, 'Không gắn toà'), v.r, coalesce(rm.code, 'Không gắn phòng'),
    coalesce(v.u::text, 'none'), coalesce(pr.full_name, 'Chuyển khoản tự động / chưa rõ người'),
    case when v.k = 'tp' then v.a else 0 end, case when v.k = 'pt' then v.a else 0 end, case when v.k = 'dem' then v.a else 0 end,
    case when v.k = 'coc' then v.a else 0 end, case when v.k = 'chi' then v.a else 0 end,
    case when v.k in ('tp', 'pt', 'dem') then v.a else 0 end,
    case when v.k in ('tp', 'pt', 'dem') then v.a when v.k = 'chi' then -v.a else 0 end,
    v.dd, v.ct, v.dk, v.di
  from v left join public.buildings bd on bd.id = v.b left join public.rooms rm on rm.id = v.r left join public.profiles pr on pr.id = v.u
  where v.a <> 0;
end $$;
revoke execute on function public.report_cashflow_docs(date, date) from public, anon;
grant execute on function public.report_cashflow_docs(date, date) to authenticated;
