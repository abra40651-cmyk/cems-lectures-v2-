# CEMS Attendance-only release setup

This branch replaces the previous lecture portal with an attendance-only interface.

## Netlify environment variables

Already required:
- `FIREBASE_SERVICE_ACCOUNT_JSON`: complete Firebase service-account JSON for project `cems-lectures`.

Required to send automatic HTML attendance reports:
- `RESEND_API_KEY`: API key from Resend.
- `ATTENDANCE_FROM_EMAIL`: sender address verified in the Resend account, for example `CEMS Attendance <attendance@your-verified-domain>`.

The doctor sets a personal report destination address in the app. A report is sent when that doctor ends a session. If the email service variables are missing, attendance still closes and is saved, but no email is sent.

## Account roles

New signups are students. Existing doctor accounts must have `role: "doctor"` in their `cems_v2_users/{uid}` profile. The owner profile remains in Firebase and is not removed by this app.

## Data collections

- `cems_v2_doctorCourses`: courses created by each doctor.
- `cems_v2_attendanceSessions`: QR attendance sessions.
- `cems_v2_attendanceRecords`: one present record per student per session.

The Netlify function uses Firebase Admin and writes attendance records server-side. Firestore client writes to sessions and records are denied by rules.

## Release safety

Do not deploy until the frontend, Netlify function, Firestore rules, email variables, and existing doctor/student account flows have been reviewed and tested. Keep this work on `feature/attendance-only-rebuild` until the release is approved.
