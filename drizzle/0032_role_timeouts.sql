-- Session limits by role (docs/deploy.md#database-timeouts). Only a superuser
-- or a CREATEROLE role may set another role's defaults, so the migrator sets
-- them where it can: on the database it owns, for every role without its own
-- (the runtime and backup roles), and on itself in this database. Statement
-- by statement, the engine raises them with SET LOCAL where its work needs
-- more (bulk deletes, a wait behind a credential renewal).
--
--   runtime (database default): a statement 30 s, a lock wait 5 s, a
--     transaction idle 60 s. A stuck request or worker gives way instead of
--     holding row locks and the queue.
--   backup: the same defaults; pg_dump turns all of them off for its own
--     session, so backups are not limited.
--   migrator: no statement limit (data migrations), a lock wait 5 s (a
--     migration queued behind traffic fails and rolls back, with every
--     migration of the run, instead of holding the traffic behind it), a
--     transaction idle 5 minutes.
--
-- A setting reaches sessions that start after it; idle_session_timeout stays
-- off (the engine lock holds an idle session for as long as the engine runs).
DO $$
DECLARE
  migrator_role text := nullif(current_setting('openagency.migrator_role', true), '');
  database_name text := current_database();
BEGIN
  IF migrator_role IS NULL THEN
    RAISE EXCEPTION 'database setting openagency.migrator_role is not set'
      USING HINT = 'As a superuser: ALTER DATABASE <database> SET openagency.migrator_role = ''<role>''; see docs/deploy.md';
  END IF;
  IF current_user::text <> migrator_role THEN
    RAISE EXCEPTION 'migrations run as % (openagency.migrator_role), not as %', migrator_role, current_user;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_database WHERE datname = database_name AND datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)) THEN
    RAISE EXCEPTION 'the migrator % must own the database to set its session limits', current_user
      USING HINT = 'As a superuser: ALTER DATABASE <database> OWNER TO <migrator role>; see docs/deploy.md';
  END IF;

  EXECUTE format('ALTER DATABASE %I SET statement_timeout = %L', database_name, '30s');
  EXECUTE format('ALTER DATABASE %I SET lock_timeout = %L', database_name, '5s');
  EXECUTE format('ALTER DATABASE %I SET idle_in_transaction_session_timeout = %L', database_name, '60s');

  EXECUTE format('ALTER ROLE CURRENT_USER IN DATABASE %I SET statement_timeout = 0', database_name);
  EXECUTE format('ALTER ROLE CURRENT_USER IN DATABASE %I SET lock_timeout = %L', database_name, '5s');
  EXECUTE format('ALTER ROLE CURRENT_USER IN DATABASE %I SET idle_in_transaction_session_timeout = %L', database_name, '5min');
END
$$;
