-- First-start setup for the docker-compose quickstart, run by the postgres
-- image's entrypoint as the superuser (docs/deploy.md#database).
-- Throwaway demo passwords, the same ones docker-compose.yml uses.

CREATE ROLE social_migrator LOGIN PASSWORD 'compose-migrator-pw';
CREATE ROLE social_runtime LOGIN PASSWORD 'compose-runtime-pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

CREATE DATABASE openagency_social OWNER social_migrator;

REVOKE ALL ON DATABASE openagency_social FROM PUBLIC;
GRANT CONNECT ON DATABASE openagency_social TO social_migrator, social_runtime;
ALTER DATABASE openagency_social SET openagency.migrator_role = 'social_migrator';
ALTER DATABASE openagency_social SET openagency.runtime_role = 'social_runtime';
