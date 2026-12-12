# Madar Telegram Release Implementation Plan

**Goal:** Finish Telegram V2 commerce without requiring a native Android release.

**Design:** Keep the existing staging Worker and its D1 isolated from production. Cloudflare owns the Telegram administrator allowlist; GitHub deployments must not replace it. Validate the existing allowlist before any staging write and compare it after each deployment without printing Telegram IDs.

- [ ] Regress the checked-in empty admin binding and test the deployment check with valid, empty, missing and changed bindings.
- [ ] Remove the admin binding from tracked Wrangler vars; keep dashboard variables. Make the staging workflow validate before any write and compare after deployment, using its existing rollback on failure.
- [ ] Run V2 control/schema/agent checks; publish an isolated review branch with no staging or production deployment.
- [ ] After review, verify the staged bot with a synthetic customer/order/receipt and approved test node; check issued access, connection, metering, cancellation, expiry, and retry safety. Never charge a real customer in staging. Collect field evidence on supported networks.
- [ ] Only after passing the staging checks and receiving release approval, select the V2 production rollout and rollback procedure; keep V1 and existing subscriptions intact.
