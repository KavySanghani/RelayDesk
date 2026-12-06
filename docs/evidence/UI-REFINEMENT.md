# Post-M21 UI refinement

The committed M01–M21 release candidate was the baseline. This refinement changes frontend routes, layout, styles, and browser verification on the local branch. It retains the existing investigation, local save, sync, recovery, and reviewer flows.

## Verified on the rebuilt UI

- Inspected the rendered baseline and updated desktop and mobile layouts in Chromium. [Updated screenshots](screenshots/ui-refinement)
- `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm --filter @relaydesk/web test` passed. The web test suite passed all 16 tests.
- `RELAYDESK_VISUAL_DIR=/private/tmp/relaydesk-ui-screens node scripts/verify-demo-browser.mjs` passed. It verified authentication, creation and reopening of a real demo workspace, chart changes, offline draft refresh, reconnection, and exact chart and note field readback in an independent profile.
- `node scripts/verify-release-browser.mjs` passed on Chromium 158.0.8127.108 at 1440×960 over loopback. It verified 100 exact IndexedDB reads, two coalesced durable intents, exact offline reload and cross-device restoration. Observed edit durability was 26.9 ms p50 and 40.9 ms p95, Studio LCP 124 ms, queue drain 796.5 ms, and second-profile readback 3,677.2 ms. All numeric browser thresholds passed.
- On the rebuilt stack at port 18121, `RELAYDESK_PORT=18121 node scripts/verify-resume-browser.mjs` passed independent-profile readback, offline-only previews, compatible and partial recovery, interruption, and responsive layout. `RELAYDESK_PORT=18121 node scripts/verify-visual-browser.mjs` passed 47 visual, layout and keyboard assertions and captured 22 screens, including conflict review, submission and reviewer access. The fixture honors observed throttling and uses the saved-resolution control when a retry is needed. No Firefox or WebKit executable was available.
- The scoped UI verification uses the baseline deployment, PostgreSQL, restore and k6 results for the unchanged services.
