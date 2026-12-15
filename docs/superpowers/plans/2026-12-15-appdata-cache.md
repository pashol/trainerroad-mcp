# Appdata Cache Implementation Plan

**Goal:** Persistent, account-scoped read caching on the existing appdata bind mount.
**Architecture:** Node SQLite, compressed payloads, request-local refresh, bounded activity reads.

- [x] Test restart, isolation, expiry, eviction, invalidation, refresh, write safety and batch limits.
- [x] Add cache at JSON and decoded activity boundaries, with timeline revision checks.
- [x] Register cache controls, update survey limits, docs and release metadata.
- [ ] Verify tests, typecheck, build, tagged GHCR release and QNAP persistence across recreation.
