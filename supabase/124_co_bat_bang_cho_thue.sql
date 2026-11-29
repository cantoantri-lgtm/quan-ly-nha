-- 124: Cờ bật chốt "phải qua bảng Cho thuê phòng".
-- Khi giao diện mới chưa lên bản chính thức, sale vẫn lập hợp đồng hiệu lực theo cách cũ (cờ 'off').
-- Đưa giao diện mới lên chính thức thì chạy: update public.app_flags set value = 'on', updated_at = now() where key = 'lease_wizard_live';
create table if not exists public.app_flags (key text primary key, value text not null, updated_at timestamptz not null default now());
alter table public.app_flags enable row level security;
revoke all on public.app_flags from anon, authenticated;
insert into public.app_flags (key, value) values ('lease_wizard_live', 'off') on conflict (key) do nothing;

create or replace function public.tg_contracts_lease_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare rm public.rooms;
begin
  if auth.uid() is null or coalesce(current_setting('app.lease_activate', true), '') = '1' then return new; end if;
  select * into rm from public.rooms where id = new.room_id;
  if tg_op = 'INSERT' and new.status = 'hieu_luc' and rm.rent_mode = 'thang' and not public.is_manager()
     and coalesce((select value from public.app_flags where key = 'lease_wizard_live'), 'off') = 'on' then
    raise exception 'Phòng % cho thuê qua bảng "Cho thuê phòng": phòng chuyển Đang cho thuê khi đã thu đủ tiền cọc và tiền phòng', rm.code;
  end if;
  if tg_op = 'UPDATE' and old.status = 'cho_thanh_toan' and new.status = 'hieu_luc' then
    raise exception 'Hồ sơ chờ thanh toán tự chuyển hiệu lực khi phiếu nhận phòng đã thu đủ';
  end if;
  if tg_op = 'UPDATE' and old.status in ('da_huy', 'da_ket_thuc') and new.status = 'cho_thanh_toan' then
    raise exception 'Không mở lại hợp đồng đã kết thúc hoặc đã huỷ thành hồ sơ chờ thanh toán';
  end if;
  return new;
end $$;
