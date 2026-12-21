import type { ColumnType, Generated, Insertable, Selectable } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;

export type UserStatus = 'ACTIVE' | 'SUSPENDED';
export type EmailTokenPurpose = 'VERIFY_EMAIL' | 'RESET_PASSWORD';

export interface UsersTable {
  id: Generated<string>;
  email: string;
  password_hash: string | null;
  name: string;
  phone: string | null;
  email_verified_at: Timestamp | null;
  status: Generated<UserStatus>;
  created_at: CreatedAt;
  updated_at: Generated<Date>;
}

export interface RefreshTokensTable {
  id: Generated<string>;
  user_id: string;
  family_id: string;
  token_hash: string;
  replaced_by: string | null;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
  user_agent: string | null;
  ip: string | null;
  created_at: CreatedAt;
  last_used_at: Timestamp | null;
}

export interface EmailTokensTable {
  id: Generated<string>;
  user_id: string;
  purpose: EmailTokenPurpose;
  token_hash: string;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface Database {
  users: UsersTable;
  refresh_tokens: RefreshTokensTable;
  email_tokens: EmailTokensTable;
}

export type User = Selectable<UsersTable>;
export type NewUser = Insertable<UsersTable>;
