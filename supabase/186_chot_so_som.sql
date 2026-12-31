-- 186: Chốt sổ, lập hoá đơn sớm từ ngày 30 (31/12/2026, anh Trí)
--  Trước: hoá đơn tháng mới tự lập lúc 7:10 ngày 1. Nay: tự lập từ ngày 30 của tháng trước
--  (tháng 2 và tháng ít hơn 30 ngày: ngày cuối tháng). Ngày 31 và ngày 1 chạy lại để cập nhật hoá đơn chưa thu.
--  * invoice_period(d): tháng tiền nhà đang làm. Từ ngày 30 (hoặc ngày cuối tháng) là tháng sau, trước đó là tháng này.
--  * generate_invoices_auto(): việc chạy hằng ngày 7:10, gọi generate_monthly_invoices đúng tháng; lần lập sớm đầu tiên
--    báo nhân viên, Giám sát của từng toà.
--  * month_close (bảng chốt tháng) mặc định theo invoice_period: từ ngày 30 hiện tháng sau.
--  * Nhắc ghi điện ngày 28: hạn ghi trước ngày lập hoá đơn. Ghi trễ thì hoá đơn chưa thu tự tính lại (SQL 094).

create or replace function public.invoice_period(p_date date default null) returns date
language sql stable set search_path = public as $$
  select case when extract(day from d) >= 30 or d = (date_trunc('month', d) + interval '1 month - 1 day')::date
              then (date_trunc('month', d) + interval '1 month')::date
              else date_trunc('month', d)::date end
  from (select coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date) d) x
$$;
grant execute on function public.invoice_period(date) to authenticated;

-- Ngày app tự lập hoá đơn tháng sau trong tháng chứa ngày d: ngày 30, tháng ngắn hơn thì ngày cuối tháng
create or replace function public.invoice_early_day(p_date date default null) returns date
language sql stable set search_path = public as $$
  select least(date_trunc('month', d)::date + 29, (date_trunc('month', d) + interval '1 month - 1 day')::date)
  from (select coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date) d) x
$$;
grant execute on function public.invoice_early_day(date) to authenticated;

create or replace function public.generate_invoices_auto(p_date date default null) returns integer
language plpgsql security definer set search_path = public as $$
declare
  d date := coalesce(p_date, (now() at time zone 'Asia/Ho_Chi_Minh')::date);
  per date := public.invoice_period(d);
  n int := 0; k int; b record; u uuid;
begin
  if auth.uid() is not null then raise exception 'Việc này chỉ chạy tự động'; end if;
  -- trước ngày 30 (trừ ngày 1) không có gì để lập
  if per = date_trunc('month', d)::date and extract(day from d) <> 1 then return 0; end if;
  n := public.generate_monthly_invoices(per);
  -- lập sớm (cuối tháng): báo nhân viên, Giám sát từng toà, mỗi tháng một lần
  if per > d then
    for b in select * from public.buildings where status <> 'ngung' loop
      select count(*) into k from public.invoices i where i.building_id = b.id and i.period = per and i.status = 'chua_thu';
      if k = 0 then continue; end if;
      for u in select distinct m.user_id from public.building_members m join public.profiles p on p.id = m.user_id
                where m.building_id = b.id and p.is_active and p.role in ('nhan_vien', 'giam_sat') loop
        perform public.notify(u, 'nhac_thu_tien'::public.notif_type, 'Đã lập hoá đơn tháng ' || to_char(per, 'MM/YYYY') || ' toà ' || b.code,
          'Toà ' || b.code || ' có ' || k || ' hoá đơn tháng ' || to_char(per, 'MM/YYYY') || ', gửi khách từ hôm nay. Phòng chưa ghi điện: ghi xong hoá đơn tự cập nhật.',
          'building', b.id, 'hd-som-' || b.id || '-' || to_char(per, 'YYYYMM') || '-' || u);
      end loop;
    end loop;
  end if;
  return n;
end $$;
revoke execute on function public.generate_invoices_auto(date) from public, anon, authenticated;

do $$ begin
  perform cron.unschedule('tao-hoa-don-hang-thang') where exists (select 1 from cron.job where jobname = 'tao-hoa-don-hang-thang');
  perform cron.schedule('tao-hoa-don-hang-thang', '10 0 * * *', 'select public.generate_invoices_auto()');   -- 7:10 giờ VN mỗi ngày
end $$;

-- Bảng chốt tháng: mặc định tháng tiền nhà theo invoice_period
do $$
declare d text := pg_get_functiondef('public.month_close(date, date)'::regprocedure);
  a text := $x$coalesce(date_trunc('month', p_rent)::date, date_trunc('month', (now() at time zone 'Asia/Ho_Chi_Minh'))::date) rp$x$;
begin
  if position(a in d) = 0 then raise exception 'month_close đã khác, cần xem lại'; end if;
  execute replace(d, a, $x$coalesce(date_trunc('month', p_rent)::date, public.invoice_period()) rp$x$);
end $$;

-- Nhắc ghi điện: hạn trước ngày lập hoá đơn
do $$
declare d text := pg_get_functiondef('public.notify_month_close()'::regprocedure);
  a text := $x$'. Ghi trước ngày 1 để kịp lập hoá đơn.'$x$;
begin
  if position(a in d) = 0 then raise exception 'notify_month_close đã khác, cần xem lại'; end if;
  execute replace(d, a, $x$'. Hoá đơn tháng sau tự lập ngày ' || to_char(public.invoice_early_day(d), 'DD/MM') || ', ghi trước ngày đó. Ghi trễ thì hoá đơn chưa thu tự cập nhật.'$x$);
end $$;
