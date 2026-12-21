import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE users ALTER COLUMN id SET DEFAULT uuidv7()`.execute(db);

  await sql`
    CREATE TABLE refresh_tokens (
        id uuid PRIMARY KEY DEFAULT uuidv7(),
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        family_id uuid NOT NULL,
        token_hash text NOT NULL UNIQUE,
        replaced_by uuid REFERENCES refresh_tokens(id),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        user_agent text,
        ip inet,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz
    )`.execute(db);

  await sql`
    CREATE INDEX refresh_tokens_active_user_idx
    ON refresh_tokens (user_id) WHERE revoked_at IS NULL
    `.execute(db);

  await sql`
    CREATE INDEX refresh_tokens_family_idx
    ON refresh_tokens (family_id)
    `.execute(db);

  await sql`
  CREATE TABLE email_tokens(
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose     text NOT NULL CHECK (purpose IN ('VERIFY_EMAIL', 'RESET_PASSWORD')),
    token_hash  text NOT NULL UNIQUE,
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
  )
  `.execute(db);

  await sql`CREATE INDEX email_tokens_user_idx ON email_tokens (user_id)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE email_tokens`.execute(db);
  await sql`DROP TABLE refresh_tokens`.execute(db);
  await sql`ALTER TABLE users ALTER COLUMN id DROP DEFAULT`.execute(db);
}
