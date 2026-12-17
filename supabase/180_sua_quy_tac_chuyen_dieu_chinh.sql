-- 180: Sửa quy tắc chuyển dòng "Điều chỉnh" cũ (SQL 179) cho trường hợp khách trả phòng / khách chỉ trả tiền điện:
--  giữ tiền điện, trừ tiền phòng → dịch vụ → xe → nước → khác trước (vd 339LEVANSI P.301: còn đúng 393.200 đ tiền điện 98,3 kWh).
--  Chạy lại từ bản gốc (invoice_adj_migration.old_lines) cho các hoá đơn có dòng điều chỉnh loại này.
do $$
begin
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices i set lines = m.old_lines, vat_amount = public.invoice_lines_sum(m.old_lines, 'vat')
    from public.invoice_adj_migration m
   where m.invoice_id = i.id and exists (select 1 from jsonb_array_elements(m.old_lines) l
          where l->>'k' = 'dieu_chinh' and (l->>'amount')::numeric < 0
            and (l->>'cat' = 'tra_phong' or coalesce(l->>'label', '') ~* '(trả phòng|trả điện|trả tiền điện)'));
  delete from public.invoice_adj_migration m
   where exists (select 1 from public.invoices i where i.id = m.invoice_id and i.lines @> '[{"k":"dieu_chinh"}]');
  perform set_config('app.invoice_refresh', '', true);
end $$;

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
        -- "Khách trả phòng" / "khách trả (tiền) điện": khách chỉ trả phần điện → giữ điện, trừ các khoản khác trước
        if adj->>'cat' = 'tra_phong' or coalesce(adj->>'label', '') ~* '(trả phòng|trả điện|trả tiền điện)' then
          ord := array['phong', 'dich_vu', 'xe', 'nuoc', 'khac', 'dien'];
        else
          ord := array[tgt] || array_remove(array['phong', 'dich_vu', 'xe', 'nuoc', 'dien', 'khac'], tgt);
        end if;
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
