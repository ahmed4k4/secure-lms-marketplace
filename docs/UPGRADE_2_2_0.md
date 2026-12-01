# Upgrade to 2.2.0 (do the steps in this order)

1. **Database:** open the Supabase SQL editor and run `supabase/migrations/0024_platform_features.sql` once.
   It is additive: existing courses keep working; the new switches are off by default.
2. **Transcoder:** rebuild and restart it (no video must be processing): `powershell -ExecutionPolicy Bypass -File scripts\transcoder-up.ps1`.
   New videos are now packaged with CENC (AES-CTR), the most widely supported Widevine/PlayReady scheme (Chrome, Edge, Firefox, Android).
   Set `DRM_PROTECTION_SCHEME=cbcs` only after you have a registered FairPlay certificate (Safari/iPhone need cbcs).
3. **Re-encode existing videos** so they use the new scheme and quality settings: `npm run video:reencode`. Each lesson answers "being converted" until its new encode finishes.
4. `npm run video:doctor` should report migration 0024 applied and no FAIL lines. Then `npm run dev`.

## What is new
- Subscription codes: Admin > Access codes (create single or batch codes, link courses, limits, expiry, duration, usage list with the accounts that redeemed them, CSV). Students redeem on the dashboard or on a course page. A course can be switched to "requires a subscription code" in the course editor.
- Chapters and moments per lesson video (instructor lesson editor), shown as markers on the seek bar and in a "Chapters" tab.
- Quiz-gated sequential unlock (course editor switch): a lesson opens only after the quizzes of all earlier lessons are passed. Enforced in the database (`can_access_lesson`), not just in the UI.
- Essay questions with manual grading, per-question points, instructor feedback and a notification to the student. Results stay "pending" until graded.
- Student results page (`/dashboard/results`), floating window (picture-in-picture, admin switch), password show/hide, page transitions, admin delete for unused unpublished courses.
