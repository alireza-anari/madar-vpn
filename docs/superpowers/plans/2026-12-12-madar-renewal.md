# Madar Renewal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans.

**Goal:** Add paid in-place Telegram renewals.
**Architecture:** Atomically quote/hold renewal capacity, atomically assign the new terms after human approval, fulfill only upon matching signed node evidence.
**Tech stack:** Telegram callbacks, Workers, D1/SQLite, Python node agent.
**Spec:** docs/superpowers/specs/2026-12-12-madar-renewal-design.md

## Constraints
Local V2 only, no charges or changes to V1/staging infrastructure. Default off.

## Work
- [x] Add failing retail integration tests for owner binding, byte-only holds, frozen paid terms, no action by retry or old node ACK, and expiry before application.
- [x] Implement D1 renewal migration and control-plane helpers in renewals.mjs. Share normal commercial readiness checks and receipt pipeline. Exercise storage through Telegram callbacks.
- [x] Report applied quota and expiry from the serving node ledger in runtime.py. Let node-control.mjs confirm only exact terms and queue a single notification. Keep old ACK format compatible.
- [x] Run Worker and Python tests, check migration and inspect release impact. Do not deploy.
