-- 154: người quản lý tài khoản bật / tắt "Admin hỗ trợ sale" (building_members.ho_tro, SQL 153) cho từng người.
revoke update on public.building_members from authenticated;
grant update (ho_tro) on public.building_members to authenticated;
drop policy if exists members_update on public.building_members;
create policy members_update on public.building_members for update to authenticated
  using (public.can_admin_account(user_id)) with check (public.can_admin_account(user_id));
