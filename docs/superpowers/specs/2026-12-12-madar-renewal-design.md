# Madar V2: Telegram renewal

Renew only paid, live retail V2 subscriptions on the existing node, with fresh carrier, health and applied-terms evidence. Add purchased bytes to the quota without modifying cumulative usage. Add purchased days to current expiry. Preserve the subscription ID, UUID and unexpired/nonrevoked links. An expired subscription requires a new purchase. Pending renewal payments stay in human review if the original service stops being eligible.

Reserve bytes, not a second customer slot. Confirm the price before handing out payment instructions, preserve the quoted terms, and require an accepted receipt. Apply all ledger, allocation and token changes atomically and exactly once; send success only after the serving node confirms both new quota and expiry. Renewal flag is off by default. Keep V1, live payments, Android and real subscribers out of this local change.

## Rollout and manual review

1. Deploy migration 0033 only to isolated V2 staging, with the shop disabled and the renewal checkout flag unset. Never use V1 D1.
2. Enroll a fresh isolated VPS with this runner revision (the runner ships the node-agent source). Current installed agents need separate authorized updates; the previous UUID-only ACK keeps working but cannot qualify a node for renewal.
3. Test purchase and renewal with the private test bot, synthetic payment instructions and receipt, then verify the original URL and both routes from the two mobile networks. Keep customer sales off. Only then consider enabling shop and renewal for retail separately.
4. An approved renewal may remain in review when expiry, usage exhaustion, health, or capacity changes. A renewal already written to the control ledger waits for matching signed node proof; investigate after the admin alert, and do not manually credit or refund blindly. The bot does not move money or declare a refund. Keep the paid receipts, order IDs and financial resolution together.
5. The byte limit conservatively counts total allotted bytes, not just remaining bytes. A renewal extends the existing allocation and does not reserve a second client slot.
