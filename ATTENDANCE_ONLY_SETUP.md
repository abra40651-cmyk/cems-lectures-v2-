# CEMS Attendance-only setup

Each doctor saves one personal report-recipient email in the doctor settings. All attendance reports for that doctor, across every subject and session, are sent to that saved address. The doctor can change it at any time; the latest saved address is used when a session report is sent, including a session that is already open. The recipient address is not entered when starting each session. `ATTENDANCE_FROM_EMAIL` remains the separate, fixed sender address verified with Resend.

Attendance data is held temporarily in Firestore only while the QR session is active and while its email is being delivered. After Resend confirms successful delivery, the function deletes the session document and all attendance records for that session. If delivery fails, the temporary data remains only so the doctor can retry sending; it is not exposed as an in-app history.

## Netlify environment variables

- `FIREBASE_SERVICE_ACCOUNT_JSON`: Firebase service-account JSON for project `cems-lectures`.
- `RESEND_API_KEY`: Resend API key.
- `ATTENDANCE_FROM_EMAIL`: sender address verified in Resend; this is not the doctor's recipient address.

New signups are students. Existing doctor accounts must have `role: "doctor"` in `cems_v2_users/{uid}`. The saved recipient is stored as `reportEmail` on each doctor's user document and can be updated through the authenticated attendance function. The owner account remains in Firebase and is not removed by the app.

## Release safety

Do not deploy until Firebase Auth, Firestore rules, QR scanning, Resend delivery, retry behavior, and deletion after successful delivery have been tested. Keep changes on `feature/attendance-only-rebuild` until release approval.
