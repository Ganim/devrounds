-- The owner role (P6-T10): not a superuser, BYPASSRLS so the security definer functions read across tenants. It owns
-- the databases, so `devrounds-admin migrate` and the test suite never need the postgres superuser. Local development
-- password; a deployment sets its own through `devrounds-admin owner init`.
create role devrounds_owner login password 'devrounds_owner' nosuperuser bypassrls createrole createdb;
alter database devrounds owner to devrounds_owner;
create database devrounds_test owner devrounds_owner;
