-- 144: thuế GTGT phí gửi xe 8% (anh Trí 04/12/2026).
-- - invoice_lines: dòng gửi xe 10% → 8%.
-- - checkout_do_finish: dòng gửi xe của hoá đơn quyết toán khi trả phòng 8%.
-- - Hoá đơn từ kỳ 11/2026: tính lại tiền trước thuế, tiền thuế của dòng gửi xe theo 8%; số tiền khách trả giữ nguyên.

do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.invoice_lines(uuid, date)'::regprocedure) into d;
  d2 := replace(d, 'c.vehicles * xp, 10);', 'c.vehicles * xp, 8);');
  if d2 = d then raise exception 'invoice_lines đổi khác dự kiến'; end if;
  execute d2;

  select pg_get_functiondef(p.oid) into d from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname = 'checkout_do_finish';
  d2 := replace(d, 'when l->>''k'' in (''dien'', ''nuoc'', ''dich_vu'') then 8', 'when l->>''k'' in (''dien'', ''nuoc'', ''dich_vu'', ''xe'') then 8');
  if d2 = d then raise exception 'checkout_do_finish đổi khác dự kiến'; end if;
  execute d2;
end $$;

update public.invoices i
   set lines = n.lines,
       vat_amount = (select sum(coalesce((x->>'vat')::numeric, 0)) from jsonb_array_elements(n.lines) x)
  from (
    select i2.id,
           jsonb_agg(case when jsonb_typeof(x) = 'object' and x->>'k' = 'xe' and (x->>'rate')::numeric <> 8
                          then x || jsonb_build_object('rate', 8,
                                    'pre', round((x->>'amount')::numeric / 1.08),
                                    'vat', (x->>'amount')::numeric - round((x->>'amount')::numeric / 1.08))
                          else x end order by o) as lines
      from public.invoices i2, jsonb_array_elements(i2.lines) with ordinality as e(x, o)
     where i2.period >= date '2026-11-01'
       and exists (select 1 from jsonb_array_elements(i2.lines) y
                    where jsonb_typeof(y) = 'object' and y->>'k' = 'xe' and (y->>'rate')::numeric <> 8)
     group by i2.id
  ) n
 where n.id = i.id;
