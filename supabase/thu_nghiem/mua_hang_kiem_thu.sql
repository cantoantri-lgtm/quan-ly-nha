-- Kiểm thử quy trình mua hàng (SQL 183). Chạy cả khối: luôn kết thúc bằng lỗi 'KQ …' để hoàn tác, không lưu gì.
-- Đọc dòng KQ: mỗi mục "ok" là đạt; gặp "HỎNG" là dừng ngay tại mục đó.
do $t$
declare
  r text := '';
  q uuid := '40f6018a-6a6e-48c9-b889-07370962bcaf';            -- Quản lý
  rq uuid := '93931ec0-6d27-4c4b-b113-eb1562384a8e';           -- người đề nghị (nhân viên)
  buyer uuid := (select profile_id from public.org_staff where duty = 'mua_hang' limit 1);
  ct uuid := gen_random_uuid();                                 -- nhà thầu phụ (tạo trong khối, hoàn tác cuối)
  b1 uuid := 'e2762012-0b36-4f68-96bd-19698954497a';
  b2 uuid := (select id from public.buildings where id <> 'e2762012-0b36-4f68-96bd-19698954497a' and code <> 'TEST' order by code limit 1);
  v uuid; m1 uuid; m2 uuid; po uuid; po2 uuid; l1 uuid; l2 uuid; pl1 uuid; pl2 uuid; who uuid; n int; e text; amt numeric; j jsonb;
begin
  -- ===== chuẩn bị (quyền postgres) =====
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at, confirmation_token, recovery_token, email_change_token_new, email_change)
  values ('00000000-0000-0000-0000-000000000000', ct, 'authenticated', 'authenticated', '0900009999@neonestly.app', '', now(),
    '{"role":"nha_thau"}', '{"full_name":"Nhà thầu thử"}', now(), now(), '', '', '', '');
  insert into public.profiles (id, full_name, phone, role, is_active) values (ct, 'Nhà thầu thử', '0900009999', 'nha_thau', true)
  on conflict (id) do update set role = 'nha_thau', is_active = true;
  insert into public.purchase_vendors (name, bank_name, bank_account, bank_holder, tax_code, is_active)
  values ('NCC thử', 'VCB', '0011', 'NCC THU', '0312345678', true) returning id into v;

  -- ===== 1. đề nghị mua hàng: duyệt xong là chờ đặt hàng, báo nhân viên mua hàng =====
  perform set_config('request.jwt.claims', json_build_object('sub', rq, 'role', 'authenticated')::text, true);
  set local role authenticated;
  insert into public.requests (kind, reason, amount, building_id, start_date) values ('mua_hang', 'Bóng đèn thử', 300000, b1, current_date) returning id into m1;
  insert into public.purchase_lines (request_id, line_no, item_name, unit, quantity, unit_price) values (m1, 1, 'Bóng đèn 9W', 'cái', 10, 20000) returning id into l1;
  insert into public.purchase_lines (request_id, line_no, item_name, unit, quantity, unit_price) values (m1, 2, 'Ổ cắm', 'cái', 5, 20000) returning id into l2;
  insert into public.requests (kind, reason, amount, building_id, start_date) values ('mua_hang', 'Sơn thử toà khác', 100000, b2, current_date) returning id into m2;
  insert into public.purchase_lines (request_id, line_no, item_name, unit, quantity, unit_price) values (m2, 1, 'Sơn', 'thùng', 1, 100000);
  reset role;
  for n in 1..6 loop   -- duyệt hết các bước của m1, m2
    for who in select coalesce(s.approver_id, q) from public.requests x join lateral (select * from public.request_steps s where s.request_id = x.id and s.status = 'cho' order by step_no limit 1) s on true
               where x.id in (m1, m2) and x.status = 'cho_duyet' loop
      perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true);
      set local role authenticated;
      perform public.decide_step(x2.id, true, null) from public.requests x2
        where x2.id in (m1, m2) and x2.status = 'cho_duyet'
          and coalesce((select s.approver_id from public.request_steps s where s.request_id = x2.id and s.status = 'cho' order by step_no limit 1), q) = who;
      reset role;
    end loop;
  end loop;
  if (select buy_stage from public.requests where id = m1) is distinct from 'da_chot' or (select status from public.requests where id = m1) <> 'da_duyet' then
    raise exception 'KQ HỎNG 1: đề nghị duyệt xong phải ở da_chot (đang %, %)', (select buy_stage from public.requests where id = m1), (select status from public.requests where id = m1);
  end if;
  if not exists (select 1 from public.notifications where user_id = buyer and entity_id = m1 and title ilike '%đặt hàng%') then
    raise exception 'KQ HỎNG 1b: chưa báo nhân viên mua hàng lập đơn';
  end if;
  r := r || '1 ok';

  -- ===== 2. lập đơn mua hàng =====
  perform set_config('request.jwt.claims', json_build_object('sub', buyer, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform public.po_save(null, v, array[m1, m2], b1, null, null, ct, (now() at time zone 'Asia/Ho_Chi_Minh')::date + 3, 'Kho tầng trệt', '30 ngày', 8, 'Đơn thử',
      jsonb_build_array(jsonb_build_object('item_name', 'Bóng đèn 9W', 'unit', 'cái', 'quantity', 10, 'unit_price', 18000, 'src_line_id', l1)));
    raise exception 'KQ HỎNG 2a: gom đề nghị khác nơi giao mà không báo lỗi';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if; end;
  begin
    perform public.po_save(null, v, array[m1], b1, null, null, buyer, (now() at time zone 'Asia/Ho_Chi_Minh')::date + 3, null, null, 8, 'Đơn thử',
      jsonb_build_array(jsonb_build_object('item_name', 'Bóng đèn 9W', 'unit', 'cái', 'quantity', 10, 'unit_price', 18000, 'src_line_id', l1)));
    raise exception 'KQ HỎNG 2b: người lập đơn tự làm người nhận mà không báo lỗi';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if; end;
  po := public.po_save(null, v, array[m1], b1, null, null, ct, (now() at time zone 'Asia/Ho_Chi_Minh')::date + 3, 'Kho tầng trệt', '30 ngày', 8, 'Đơn thử',
    jsonb_build_array(
      jsonb_build_object('item_name', 'Bóng đèn 9W', 'unit', 'cái', 'quantity', 12, 'unit_price', 18000, 'src_line_id', l1),
      jsonb_build_object('item_name', 'Băng keo điện', 'unit', 'cuộn', 'quantity', 2, 'unit_price', 10000)));
  reset role;
  if (select kind::text || status::text || coalesce(left(doc_no, 2), '') from public.requests where id = po) <> 'don_mua_hangcho_duyetDH' then
    raise exception 'KQ HỎNG 2c: đơn phải là don_mua_hang, chờ duyệt, số DH… (đang %)', (select kind::text || status::text || coalesce(doc_no, '') from public.requests where id = po);
  end if;
  if (select amount from public.requests where id = po) <> round((12 * 18000 + 2 * 10000) * 1.08) then
    raise exception 'KQ HỎNG 2d: tổng đơn phải gồm VAT 8%% (đang %)', (select amount from public.requests where id = po);
  end if;
  if (select payee from public.requests where id = po) is distinct from 'NCC thử' then raise exception 'KQ HỎNG 2e: chưa điền đơn vị nhận tiền từ NCC'; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', buyer, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform public.po_save(null, v, array[m1], b1, null, null, ct, null, null, null, 8, 'Trùng',
      jsonb_build_array(jsonb_build_object('item_name', 'X', 'quantity', 1, 'unit_price', 1)));
    raise exception 'KQ HỎNG 2f: một đề nghị vào hai đơn mà không báo lỗi';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if; end;
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', rq, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform public.po_save(null, v, array[m2], b2, null, null, ct, null, null, null, 8, 'Người không phải mua hàng',
      jsonb_build_array(jsonb_build_object('item_name', 'X', 'quantity', 1, 'unit_price', 1)));
    raise exception 'KQ HỎNG 2g: nhân viên thường lập đơn được trong khi đã có người mua hàng';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if; end;
  reset role;
  r := r || ' · 2 ok';

  -- ===== 3. duyệt đơn: chờ giao, báo người nhận =====
  for n in 1..4 loop
    select coalesce((select s.approver_id from public.request_steps s where s.request_id = po and s.status = 'cho' order by step_no limit 1), q) into who;
    exit when (select status from public.requests where id = po) <> 'cho_duyet';
    perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform public.decide_step(po, true, null);
    reset role;
  end loop;
  if (select status::text || coalesce(po_state, '') from public.requests where id = po) <> 'da_duyetcho_giao' then
    raise exception 'KQ HỎNG 3: đơn duyệt xong phải chờ giao (đang %)', (select status::text || coalesce(po_state, '') from public.requests where id = po);
  end if;
  if not exists (select 1 from public.notifications where user_id = ct and entity_type = 'po_receive' and entity_id = po) then
    raise exception 'KQ HỎNG 3b: chưa báo người nhận';
  end if;
  r := r || ' · 3 ok';

  -- ===== 4. nhà thầu phụ: không thấy giá, nhận hàng =====
  perform set_config('request.jwt.claims', json_build_object('sub', ct, 'role', 'authenticated')::text, true);
  set local role authenticated;
  if exists (select 1 from public.requests where id = po) or exists (select 1 from public.purchase_lines where request_id = po) then
    raise exception 'KQ HỎNG 4a: nhà thầu phụ đọc được đơn / dòng hàng có giá';
  end if;
  if not exists (select 1 from public.po_receive_list() x where x.id = po) then raise exception 'KQ HỎNG 4b: nhà thầu phụ không thấy đơn của mình'; end if;
  select jsonb_agg(to_jsonb(x)) into j from public.po_receive_lines(po) x;
  if j::text ilike '%price%' or j::text ilike '%amount%' or j::text ilike '%NCC thử%' or jsonb_array_length(j) <> 2 then
    raise exception 'KQ HỎNG 4c: dòng nhận hàng lộ giá / NCC hoặc sai số dòng: %', j;
  end if;
  select (j -> 0 ->> 'line_id')::uuid, (j -> 1 ->> 'line_id')::uuid into pl1, pl2;
  perform public.po_receive(po, null, jsonb_build_array(
    jsonb_build_object('line_id', pl1, 'qty', 6),
    jsonb_build_object('line_id', pl2, 'qty', 2, 'bad_note', 'Ướt hết')), 'Đợt 1');
  reset role;
  if (select po_state from public.requests where id = po) <> 'dang_giao' then raise exception 'KQ HỎNG 4d: nhận một phần phải là dang_giao'; end if;
  if not exists (select 1 from public.notifications where user_id = buyer and entity_id = po and title ilike '%không đạt%') then
    raise exception 'KQ HỎNG 4e: chưa báo nhân viên mua hàng có hàng không đạt';
  end if;
  perform set_config('request.jwt.claims', json_build_object('sub', rq, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform public.po_receive(po, null, jsonb_build_array(jsonb_build_object('line_id', pl1, 'qty', 1)), null);
    raise exception 'KQ HỎNG 4f: người không phải người nhận lại nhận hàng được';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if; end;
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', ct, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform public.po_receive(po, null, jsonb_build_array(jsonb_build_object('line_id', pl1, 'qty', 7)), null);
    raise exception 'KQ HỎNG 4g: nhận quá số lượng đặt mà không báo lỗi';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if; end;
  perform public.po_receive(po, null, jsonb_build_array(jsonb_build_object('line_id', pl1, 'qty', 6), jsonb_build_object('line_id', pl2, 'qty', 2)), 'Đợt 2');
  reset role;
  if (select po_state from public.requests where id = po) <> 'da_nhan' or (select po_received_on from public.requests where id = po) is null then
    raise exception 'KQ HỎNG 4h: nhận đủ phải là da_nhan có ngày nhận';
  end if;
  r := r || ' · 4 ok';

  -- ===== 5. thanh toán theo đơn =====
  perform set_config('request.jwt.claims', json_build_object('sub', rq, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select pk.received_value into amt from public.purchase_pickable() pk where pk.id = po;
  if amt is distinct from round((12 * 18000 + 2 * 10000) * 1.08) then raise exception 'KQ HỎNG 5a: giá trị đã nhận đạt sai (đang %)', amt; end if;
  insert into public.requests (kind, reason, amount, pay_method, pay_type, purchase_id, building_id, start_date, payee, bank_info)
  values ('thanh_toan', 'Trả NCC thử', 100000, 'chuyen_khoan', 'nha_cung_cap', po, b1, current_date, 'NCC thử', '0011 · VCB · NCC THU');
  reset role;
  r := r || ' · 5 ok';

  -- ===== 6. đóng đơn và nhắc quá hạn =====
  perform set_config('request.jwt.claims', json_build_object('sub', buyer, 'role', 'authenticated')::text, true);
  set local role authenticated;
  po2 := public.po_save(null, v, array[m2], b2, null, null, ct, (now() at time zone 'Asia/Ho_Chi_Minh')::date - 1, null, null, null, 'Đơn 2',
    jsonb_build_array(jsonb_build_object('item_name', 'Sơn', 'quantity', 1, 'unit_price', 100000)));
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', rq, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    insert into public.requests (kind, reason, amount, pay_method, pay_type, purchase_id, start_date, payee, bank_info) values ('thanh_toan', 'Trả trước', 1000, 'chuyen_khoan', 'nha_cung_cap', po2, current_date, 'NCC thử', '0011 · VCB · NCC THU');
    raise exception 'KQ HỎNG 6a: thanh toán tham chiếu được đơn chưa duyệt';
  exception when others then e := sqlerrm; if e like 'KQ%' then raise; end if;
    if e not like '%đã duyệt%' then raise exception 'KQ HỎNG 6a2: chặn sai lý do: %', e; end if;
  end;
  reset role;
  for n in 1..4 loop
    select coalesce((select s.approver_id from public.request_steps s where s.request_id = po2 and s.status = 'cho' order by step_no limit 1), q) into who;
    exit when (select status from public.requests where id = po2) <> 'cho_duyet';
    perform set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform public.decide_step(po2, true, null);
    reset role;
  end loop;
  perform public.po_overdue_notify();
  if not exists (select 1 from public.notifications where user_id = buyer and entity_id = po2 and title ilike '%quá hạn%') then
    raise exception 'KQ HỎNG 6b: chưa nhắc đơn quá ngày hẹn giao';
  end if;
  perform set_config('request.jwt.claims', json_build_object('sub', buyer, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform public.po_close(po2, 'NCC hết hàng');
  reset role;
  if (select po_state from public.requests where id = po2) <> 'da_dong' then raise exception 'KQ HỎNG 6c: đóng đơn chưa được'; end if;
  r := r || ' · 6 ok';

  raise exception 'KQ %', r;
end $t$;
