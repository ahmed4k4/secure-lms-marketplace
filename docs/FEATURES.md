# Requirements coverage (status after 2.2.0)

| Area | Requirement | Status |
|---|---|---|
| Admin | Student/instructor accounts, add instructors, permissions | Done (Users, Instructors, Roles) |
| Admin | Create/edit/delete/publish/unpublish courses | Done (delete is allowed only for unpublished courses with no students) |
| Admin | Subscription codes: create, link courses, free vs code, see who used them | Done (2.2.0) |
| Instructor | Own dashboard, courses, lessons, video, PDFs/resources | Done. External video links are not supported (videos are hosted and DRM-protected on purpose) |
| Student | Free enrolment or code activation, progress, lesson navigation | Done |
| Student | Next lesson opens only after passing the previous quiz | Done (2.2.0, per-course switch, enforced in the database) |
| Student | Quiz results and performance | Done (`/dashboard/results`) |
| Player | Play/pause, volume, +-10 s, speed, quality, fullscreen, seek bar | Done |
| Player | Floating window | Done (admin switch; the floating window cannot carry the watermark) |
| Player | Chapters and moments | Done (2.2.0) |
| Exams | MCQ with automatic grading, essay questions with manual grading, gating | Done (2.2.0) |
| Security | Email verification, password reset, show/hide password, RLS | Done. Confirmation e-mails need the Supabase templates in `supabase/email-templates` |
| Tech | Responsive web UI, cloud database, scalable | Done and measured at 360/768/1366 px. Load capacity is NOT proven: run `tests/load` on staging |
| Safari/iPhone playback | FairPlay | Not available until a FairPlay certificate is configured and `DRM_PROTECTION_SCHEME=cbcs` |
