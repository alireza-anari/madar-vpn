# Madar V2 — guarded same-worker release authorization (2026-11-19)

Authorized release target only:
- Worker: `madar-v2-staging` (same existing Worker, no replacement service)
- V2 D1: `81e78af9-9740-45da-9e80-9b2d498f4f54`
- Branch: `rewrite/madar-v2-20261110`
- Source: merged PR #70, `8950eddfccbf85e7a600d2d790e90527af2622a7`
- New migration: `0030_admin_e2e_checkout_isolation.sql`, without touching customers or quota ledgers
- Previous known Worker version: `b23fa9fd-a847-424c-b3a3-60dc868d2f5b` (workflow reads the latest version at deployment time)

### Restrictions
- V1 Worker `madar-sales-bot` and V1 database are expressly out of scope.
- Keep storefront and provisioning disabled pending verified payment instructions; allow only explicit admin-issued subscriptions or already active customers.
- Preserve node-agent and Xray traffic counters, signed client ACK, per-port carrier checks, route/health freshness, anti-replay and quota limits.
- Do not fabricate client delivery or operator verification.
- Workflow logs contain no credentials; post-deploy failure rolls back V2 Worker code only.
- Existing staging name remains unchanged so the Telegram webhook, node master keys and D1 records are not disrupted.

This one-shot file change intentionally dispatches the existing guarded release workflow on the canonical branch; future pushes do not rerun this workflow unless this exact trigger path changes and the exact message guard matches.

## November 25 staging release

Publish merged PRs #73 and #75 from 0d8c316bbc37645c89c589ef31fa3ee421938b4a. Apply migration 0031 for cancelled internal test orders. The existing allocation remains reserved until the signed removal acknowledgement arrives.

## November 26 D1 write-amplification hotfix

Publish merged PR #77 (squash commit 67c7aa2f4194e99af1da4b3c71fc9c7564fd0adc) to the existing `madar-v2-staging` Worker and existing V2 D1 database. No migration or binding change is required. The exact commit message for this one-time trigger is `deploy V2 D1 quota hotfix 2026-11-26`. The current D1 free-tier daily write quota is already exhausted, so the Android login write smoke may return 503 until the UTC daily reset; the narrowly gated one-time workflow exception skips only that write smoke while retaining Worker liveness, webhook authentication, Telegram bot binding, and configuration verification. All ordinary future releases continue to require the full login smoke test.

## December 12 staging admin preservation

Publish merged PR #78 (`fc97eb1641719184ace27bb97fcdad3f4eb9a014`) only to the existing V2 staging Worker. The staging D1 has all source migrations already applied. Retain the dashboard allowlist, confirm its fingerprint after deployment, keep public sales disabled, and leave V1 untouched.

## December 12 Telegram checkout and enrollment

Publish merged PR #79 (`7bf37ca8219b838bca6028e17fe5482f1cfac2d7`) only to the existing V2 staging Worker and its isolated database. Keep protected admin settings, public sales, and production V1 unchanged. This release adds no migrations and does not issue subscriptions.

## December 12 V2 paid renewals

Deploy merged PR #80 (`a29e3aea9a12421d9989a587a73994ff2e2cc24f`) to the isolated `madar-v2-staging` Worker and apply migration 0033 only to its existing V2 staging database. Leave retail checkout and renewal checkout disabled, preserve the administrator allowlist, and do not touch V1 or any installed node.

## December 12 V2 launch isolation and installer pin

Deploy merged PR #81 (`af486c0f3c72a40438efafb9a34d914d67ac9617`) to the isolated `madar-v2-staging` Worker. No new D1 migration, no VPS job dispatch, and no V1 changes. Keep checkout closed and preserve the administrator allowlist. Verify that staging invocation URL logs are disabled.

## December 13 Telegram staging only

Release add7aca (control and native systemd checks 49148992645) to the existing
madar-v2-staging Worker. No pending D1 migration. Preserve administrator and
feature bindings. Keep public checkout disabled. No VPS actions. Previous
Worker version 0fb7c083-c258-4f5b-b4bb-fc88902d6cfc.

## December 13 signed exchange observations

Release 2fef352 only to madar-v2-staging. Apply the additive 0034_node_exchange
table to its isolated staging D1. The table stores only the latest authenticated
policy/health HTTP result by node, without credentials or client payloads.
It has no authorization or accounting role. Previous Worker d12807b4-22b9-46be-903e-8beddea5894f
can run unchanged with this table. Do not dispatch VPS actions or enable retail.

## December 13 staging-only owner diagnosis form

Release the node-specific Telegram inspection form to madar-v2-staging.
No schema changes, VPS dispatch or sales activation. The previous Worker
version is 7b297fcd-4464-46ef-b2f4-0b89d099bfa2.
