# CEMS Attendance-only setup

## One Gmail account for verification and attendance reports

The application sends Firebase email-verification links through Gmail SMTP using the Firebase Admin SDK to generate secure verification links. Attendance reports are sent through the same Gmail SMTP account. Firebase's built-in verification email is replaced in the signup flow by this server-generated email; password-reset emails remain handled by Firebase's built-in email service.

## Netlify environment variables

- `FIREBASE_SERVICE_ACCOUNT_JSON`: Firebase service-account JSON for project `cems-lectures`.
- `SMTP_HOST`: `smtp.gmail.com`.
- `SMTP_PORT`: `465`.
- `SMTP_USER`: the dedicated Gmail address.
- `SMTP_PASS`: the 16-character Google App Password (store as a secret; remove spaces).
- `SMTP_FROM_EMAIL`: the same Gmail address.
- `SMTP_FROM_NAME`: `جامعة CEMS` (optional).

Do not commit SMTP credentials or paste them into chat. Use Netlify environment variables only.

Each doctor saves one personal report-recipient email in `reportEmail`. After successful delivery, the function deletes the session and attendance records. If delivery fails, data remains temporarily for retry.

New signups are students. Existing doctor accounts must have `role: "doctor"` in `cems_v2_users/{uid}`. The owner account remains in Firebase and is not removed by the app.

## Release safety

Changes remain on `feature/attendance-only-rebuild`. Do not deploy until Gmail SMTP, Firebase Auth verification, Firestore rules, QR scanning, report delivery, retry behavior, and deletion after successful delivery have been tested.
