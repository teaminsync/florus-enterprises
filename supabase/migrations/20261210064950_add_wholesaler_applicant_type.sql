-- Allow the new 'wholesaler' (Wholesaler/Distributor) applicant/account type.

-- Constraint names are Postgres defaults (<table>_<column>_check).

alter table public.trade_applications
  drop constraint if exists trade_applications_applicant_type_check;

alter table public.trade_applications
  add constraint trade_applications_applicant_type_check
  check (applicant_type in ('doctor','pharmacy','retailer','hospital','wholesaler'));

alter table public.profiles
  drop constraint if exists profiles_account_type_check;

alter table public.profiles
  add constraint profiles_account_type_check
  check (account_type in ('doctor','pharmacy','retailer','hospital','wholesaler'));
