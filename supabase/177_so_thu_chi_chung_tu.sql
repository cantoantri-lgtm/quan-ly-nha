-- 177: Sổ thu chi toà trả thêm loại chứng từ và id (doc_kind, doc_id) để báo cáo bấm mở phiếu thu / chi gốc.
--  doc_kind: hoa_don | phieu_thu | thue_dem | thu_khac | khoan_chi | de_nghi | thue_toa
do $$
declare d text; pairs text[][] := array[
  ['RETURNS TABLE(d date, side text, category text, content text, amount numeric, source text, ref text, building_id uuid, building_code text, room_code text)',
   'RETURNS TABLE(d date, side text, category text, content text, amount numeric, source text, ref text, building_id uuid, building_code text, room_code text, doc_kind text, doc_id uuid)'],
  ['coalesce(i.txn_ref, i.pay_code) ref, i.building_id, r.code room_code', 'coalesce(i.txn_ref, i.pay_code) ref, i.building_id, r.code room_code, ''hoa_don''::text doc_kind, i.id doc_id'],
  ['''Khoản thu khách'', coalesce(cb.txn_ref, cb.pay_code), cb.building_id, r.code', '''Khoản thu khách'', coalesce(cb.txn_ref, cb.pay_code), cb.building_id, r.code, ''phieu_thu'', cb.id'],
  ['n.source, n.building_id, r.code', 'n.source, n.building_id, r.code, ''thue_dem'', n.id'],
  ['x.payer_name, x.building_id, null::text', 'x.payer_name, x.building_id, null::text, ''thu_khac'', x.id'],
  ['''Nhập chi'', null::text, e.building_id, null::text', '''Nhập chi'', null::text, e.building_id, null::text, ''khoan_chi'', e.id'],
  ['q.doc_no, q.building_id, null::text', 'q.doc_no, q.building_id, null::text, ''de_nghi'', q.id'],
  ['''Thuê toà'', null::text, bl.id, null::text', '''Thuê toà'', null::text, bl.id, null::text, ''thue_toa'', null::uuid'],
  ['select a.d, a.side, a.category, a.content, a.amount, a.source, a.ref, a.building_id, b.code, a.room_code', 'select a.d, a.side, a.category, a.content, a.amount, a.source, a.ref, a.building_id, b.code, a.room_code, a.doc_kind, a.doc_id']
]; i int;
begin
  d := pg_get_functiondef('public.building_ledger(uuid,date,date)'::regprocedure);
  for i in 1 .. array_length(pairs, 1) loop
    if position(pairs[i][1] in d) = 0 then raise exception '177: không thấy đoạn %', pairs[i][1]; end if;
    d := replace(d, pairs[i][1], pairs[i][2]);
  end loop;
  drop function public.building_ledger(uuid, date, date);
  execute d;
end $$;
revoke execute on function public.building_ledger(uuid, date, date) from public, anon;
grant execute on function public.building_ledger(uuid, date, date) to authenticated;
