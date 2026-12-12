\set ON_ERROR_STOP on

CREATE ROLE :"schema_owner_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"creator_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

CREATE ROLE :"platform_capability_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"platform_browser_login" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'platform_browser_password';
CREATE ROLE :"platform_stale_admin_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"platform_stale_dependent_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"platform_unexpected_login_group" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT :"platform_capability_role" TO :"platform_stale_admin_role" WITH ADMIN OPTION;
GRANT :"platform_stale_admin_role" TO :"platform_stale_dependent_role";
GRANT pg_read_all_data TO :"platform_browser_login";
GRANT :"platform_unexpected_login_group" TO :"platform_browser_login";

CREATE ROLE :"ops_capability_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ops_browser_login" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'ops_browser_password';
CREATE ROLE :"ops_stale_admin_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ops_stale_dependent_role" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE :"ops_unexpected_login_group" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT :"ops_capability_role" TO :"ops_stale_admin_role" WITH ADMIN OPTION;
GRANT :"ops_stale_admin_role" TO :"ops_stale_dependent_role";
GRANT pg_read_all_data TO :"ops_browser_login";
GRANT :"ops_unexpected_login_group" TO :"ops_browser_login";

CREATE DATABASE :"platform_database";
CREATE DATABASE :"ops_database";

\connect :platform_database
\set fixture_target 'edutrack_production'
\set fixture_schema_owner :schema_owner_role
\set fixture_browser_role :platform_capability_role
\i :fixture_script_path

\connect :ops_database
\set fixture_target 'ops'
\set fixture_schema_owner :schema_owner_role
\set fixture_browser_role :ops_capability_role
\i :fixture_script_path
