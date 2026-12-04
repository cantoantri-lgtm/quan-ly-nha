-- 140: báo cáo AI lấy hạn thu theo từng hợp đồng (billing_day, SQL 137), không mặc định ngày 3.
-- ai_revenue thêm:
--   receivables: từng hoá đơn chưa thu: toà, phòng, kỳ, hạn thu (due_date), ngày thu trên hợp đồng, còn phải thu, quá hạn / chưa đến hạn, số ngày, đã chốt hay tạm tính
--   billing_days: theo toà: số hợp đồng thu ngày 3 và danh sách phòng có ngày thu riêng
do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.ai_revenue(date, date, text)'::regprocedure) into d;
  d2 := replace(d, $q$    'overdue_total', (select$q$, $q$    'receivables', (select coalesce(jsonb_agg(x order by x->>'building', x->>'due_date', x->>'room'), '[]'::jsonb) from (
        select jsonb_build_object('building', b.code, 'room', r.code, 'period', to_char(i.period, 'YYYY-MM'), 'due_date', i.due_date,
          'billing_day', c.billing_day, 'amount_due', i.amount - coalesce(i.paid_amount, 0),
          'state', case when i.due_date < t then 'qua_han' else 'chua_den_han' end,
          'days', case when i.due_date < t then t - i.due_date else i.due_date - t end,
          'finalized', i.finalized_at is not null) x
          from public.invoices i join public.contracts c on c.id = i.contract_id
          join public.rooms r on r.id = c.room_id join public.buildings b on b.id = i.building_id
         where i.status = 'chua_thu' and i.building_id = any(ids)) s),
    'billing_days', (select coalesce(jsonb_agg(x order by x->>'building'), '[]'::jsonb) from (
        select jsonb_build_object('building', b.code, 'contracts', count(*), 'day_3', count(*) filter (where c.billing_day = 3),
          'custom', coalesce(jsonb_agg(jsonb_build_object('room', r.code, 'billing_day', c.billing_day) order by r.code) filter (where c.billing_day <> 3), '[]'::jsonb)) x
          from public.contracts c join public.rooms r on r.id = c.room_id join public.buildings b on b.id = c.building_id
         where c.status = 'hieu_luc' and c.building_id = any(ids)
         group by b.code) s),
    'overdue_total', (select$q$);
  d2 := replace(d2, 'Hạn thu ngày 3; chưa thu sau ngày 3 là công nợ quá hạn.',
    'Hạn thu theo từng hợp đồng (billing_day, mặc định ngày 3; một số hợp đồng ngày 5, 7, 10): xem billing_days và due_date trong receivables. Chưa thu sau hạn của phòng đó mới là công nợ quá hạn; trước hạn là chưa đến hạn. Khi báo cáo hạn thu, lấy đúng due_date từng phòng, KHÔNG ghi chung ngày 3 cho cả toà; bảng theo toà thì ghi "ngày 3" kèm các phòng có ngày riêng. finalized = false là số tạm tính, sale chưa chốt.');
  if position('receivables' in d2) = 0 or position('billing_days' in d2) = 0 or position('KHÔNG ghi chung ngày 3' in d2) = 0 then
    raise exception 'Không sửa được ai_revenue';
  end if;
  execute d2;
end $$;
