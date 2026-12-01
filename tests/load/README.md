# Staging load smoke test (k6)

This is a measurement harness, not a capacity guarantee. Run against an isolated staging environment with realistic data; never direct load tests at production without an approved window and budget.

## Public catalog / health

```bash
k6 run \
  -e BASE_URL=https://staging.example.com \
  -e RAMP_VUS=10 \
  -e RAMP_DURATION=30s \
  -e HOLD_DURATION=2m \
  tests/load/k6-smoke.js
```

## Protected playback grants

Create separate active student accounts with valid entitlement to the selected video lesson. Export each account's complete Supabase auth Cookie header value and provide a JSON array. Use at least one distinct account per playback VU; each VU has a stable session id so it does not consume a new device slot on every iteration.

```bash
k6 run \
  -e BASE_URL=https://staging.example.com \
  -e LESSON_ID=00000000-0000-4000-8000-000000000000 \
  -e AUTH_COOKIES_JSON='["sb-...=...","sb-...=..."]' \
  -e PLAYBACK_VUS=2 \
  -e PLAYBACK_DURATION=2m \
  tests/load/k6-smoke.js
```

Do not commit cookies or tokens. Use disposable test accounts, rotate/revoke them after the run, and avoid storing secrets in shell history or CI logs.

Start with 10 VUs; then test step, spike, soak (30–60 minutes), and recovery profiles. Increase concurrency only while tracking p95/p99 latency, error rate, Postgres pool usage, R2 requests/egress, media-edge cache hit ratio, DRM license quota, CPU/RAM/temp-disk, transcoder queue age and cost. A 200 response for a playback grant does not replace actual browser DRM license acquisition and media segment playback tests.
