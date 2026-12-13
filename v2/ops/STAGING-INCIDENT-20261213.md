# Staging incident, 2026-12-13 (UTC)

At 18:40 D1 had nine installed jobs, eight nodes marked ready and no
signed health in the ten-minute eligibility window. Seven active subscriptions
passed allocation, expiry, usage and account checks. No node was retail-enabled.
Three AWS agents renewed manifest ACKs while Xray health was stale.
The last good health timestamps on those nodes were Dec 3 06:45,
Dec 10 06:40 and Dec 11 08:30. The recent temporary VPS reported health
until Dec 12 20:29. These are sample times, not proven outage times.
No causal link to temporary VPS expiry has been established.
Worker invocation logging was off. Absence of events cannot prove uptime.

## Read-only triage

Compare desired revision, accepted manifest ACK, health and last usage
separately. An agent can ACK before it fetches clients. Usage may be idle.
Do not reset, re-enrol, rotate credentials or clear a fence to recover health.
Preserve private systemd journal evidence, process generations, boot ID,
lease timestamps, restart counts and a consistent protected ledger snapshot
before any mutation. Never export raw connection logs into tickets.

| Failure | Detection and preservation | Recovery and escalation |
|---|---|---|
| Xray restart | Compare generation and last counters | Hold issuance, review unknown usage tail before accepting a new epoch |
| VPS reboot | Compare boot IDs and ledger checkpoint | Require fresh signed policy and validated generation |
| Agent restart | Check marker and persistent ledger | Resume matching generation only |
| Internet loss | Missing ACK and health | Keep accounting under valid lease, checkpoint before expiration |
| Cloudflare unavailable | Multiple stale ACKs | Back off, require newly signed policy for recovery |
| Worker error | Compare live, ready and authorized telemetry | Keep original local deadline, investigate repeated errors |
| Delayed heartbeat | Health older than ten minutes | Block new issues only, inspect control and runtime separately |
| Lease expired | Check stopped ticket and ledger | Recover only from matching checkpoint and fresh signature |
| Single listener loss | Check each port and client handshake | Shared process remains a risk, do not claim independent failover |
| Process death | Inactive unit or missing generation | Alert immediately, no blind restart |
| Partial install | Check ownership, installer state and current services | Keep allocations intact, retry only after state validation |
| SSH timeout | Verify endpoint ownership and host fingerprint | Expire one-time material, retry via secure enrollment |

This is a triage guide, not evidence that these cases passed on a VPS.
Do not approve sales until device concurrency, per-carrier traffic, quota
continuity, repeated provisioning, reboot, renewal and failure recovery
are demonstrated on authorized staging hardware.
