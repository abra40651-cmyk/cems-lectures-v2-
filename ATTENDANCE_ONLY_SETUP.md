# CEMS Attendance-only setup

The doctor enters the department, year, subject, lecture title, and destination email each time a new attendance session is opened. No course catalogue, session history, attendance history, or saved report address is maintained in the app.

Attendance data is held temporarily in Firestore only while the QR session is active and while its email is being delivered. After Resend confirms successful delivery, the function deletes the session document and all attendance records for that session. If delivery fails, the temporary data remains only so the doctor can retry sending; it is not exposed as an in-app history.

## Netlify environment variables

- `FIREBASE_SERVICE_ACCOUNT_JSON`: Firebase service-account JSON for project `cems-lectures`.
- `RESEND_API_KEY`: Resend API key.
- `ATTENDANCE_FROM_EMAIL`: sender address verified in Resend.

New signups are students. Existing doctor accounts must have `role: "doctor"` in `cems_v2_users/{uid}`. The owner account remains in Firebase and is not removed by the app.

## Release safety

Do not deploy until Firebase Auth, Firestore rules, QR scanning, Resend delivery, retry behavior, and deletion after successful delivery have been tested. Keep changes on `feature/attendance-only-rebuild` until release approval.
