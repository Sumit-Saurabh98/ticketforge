import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE EXTENSION IF NOT EXISTS citext`.execute(db);

  await sql`CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
    BEGIN
       NEW.updated_at = now();
       RETURN NEW;
    END;
    $$ LANGUAGE plpgsql`.execute(db);

  await sql`
    CREATE TABLE users (
      id                 uuid PRIMARY KEY,
      email              citext NOT NULL UNIQUE,
      password_hash      text,
      name               text NOT NULL,
      phone              text,
      email_verified_at  timestamptz,
      status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
      created_at         timestamptz NOT NULL DEFAULT now(),
      updated_at         timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`
    CREATE TRIGGER users_set_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at()`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE users`.execute(db);
  await sql`DROP FUNCTION set_updated_at()`.execute(db);
}
