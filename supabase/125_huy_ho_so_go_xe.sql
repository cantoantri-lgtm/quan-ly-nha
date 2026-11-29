-- 125: Hồ sơ cho thuê chờ thanh toán bị huỷ thì gỡ xe đã đăng ký (để biển số dùng lại được ở phòng khác)
create or replace function public.tg_contracts_cancel_vehicles() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'da_huy' and old.status = 'cho_thanh_toan' then
    update public.contract_vehicles set removed_on = (now() at time zone 'Asia/Ho_Chi_Minh')::date
     where contract_id = new.id and removed_on is null;
  end if;
  return null;
end $$;
drop trigger if exists contracts_cancel_vehicles on public.contracts;
create trigger contracts_cancel_vehicles after update of status on public.contracts
  for each row execute function public.tg_contracts_cancel_vehicles();
