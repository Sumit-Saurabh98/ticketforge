# ADR-002: Kysely + raw SQL instead of a heavy ORM

- **Status:** Accepted
- **Date:** 2026-12-18

## Context
The core of TicketForge is concurrency-sensitive SQL: seat holds with
`SELECT … FOR UPDATE SKIP LOCKED`, a partial unique index to make double-booking
impossible, `INSERT … ON CONFLICT` for idempotency keys, advisory locks, and
`EXPLAIN ANALYZE`-driven query tuning. We need to see and control the exact SQL,
and we want type safety in TypeScript.

## Decision
Use **Kysely** (type-safe SQL query builder) for queries and its built-in Migrator for
schema migrations. Write migrations as raw SQL (`sql\`…\``). Use the `sql` tag for
anything the builder doesn't express. No ORM.

## Alternatives considered
- **Prisma:** great DX for CRUD and relations, but row locks, `SKIP LOCKED`, partial
  indexes and fine transaction control are awkward or need raw SQL anyway; adds a
  separate query engine and its own schema language.
- **TypeORM / Sequelize:** hide SQL behind entities; lazy loading makes N+1 queries easy;
  weaker TypeScript inference.
- **Raw `pg` only:** full control, but no compile-time checking of table/column names.
- **node-pg-migrate:** good migrations tool, but a second tool when Kysely already has one.

## Consequences
- ✅ The SQL we run is the SQL we wrote — easy to reason about locks and plans.
- ✅ Table/column typos are compile errors.
- ⚠️ More code than an ORM for simple CRUD; no automatic relation loading.
- ⚠️ Table types must be kept in sync with migrations (we'll generate them in Week 2).
- ⚠️ Kysely is pre-1.0; breaking changes happen (0.29 moved the migrator to
  `kysely/migration`).
