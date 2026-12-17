# CEMS Roles and QR Attendance — preparation branch

This is a preparation branch only. It is not the production website and has not been deployed to Netlify. Do not merge to main until the required secret is configured and the production checklist is completed.

## Roles

- Owner: the existing owner email; full control and protected account.
- Admin: manages academic departments, years, semesters, subjects, lectures, and doctor assignments.
- Doctor: sees multiple assignments across departments and years, starts and ends QR attendance sessions, and views attendance reports for their own sessions.
- Student: sees their own specialty/year and scans the active QR code to register attendance.
- Legacy leader profiles are preserved. They are not deleted or silently converted; they see a notice explaining that the previous role is retired.

Only the owner can promote an account to admin or doctor. Admins can manage academic content and activate/deactivate non-owner accounts, but cannot change roles.

## Doctor assignment schema

Collection: `cems_v2_doctorAssignments`

Document ID: `{doctorUid}_{subjectId}`

Required fields:
- `doctorUid`: Firebase Auth UID whose profile role is `doctor`
- `departmentId`
- `year`: string `1` or `2`
- `semesterId`
- `subjectId`
- `active`: boolean
- `createdAt`
- `createdBy`: authenticated owner/admin UID

The backend and Firestore rules cross-check the doctor, department, semester, and subject. Each doctor may have multiple assignment documents across different specialties and years.

## QR attendance

Netlify function: `/.netlify/functions/attendance`

POST actions:
- `start`: doctor only; `{ "action":"start", "assignmentId":"...", "durationMinutes":90 }`
- `rotate`: owning doctor only; `{ "action":"rotate", "sessionId":"..." }`
- `end`: owning doctor only; `{ "action":"end", "sessionId":"..." }`
- `scan`: verified student only; `{ "action":"scan", "sessionId":"...", "token":"..." }`
- `report`: owner/admin or the doctor who owns the session; `{ "action":"report", "sessionId":"..." }`

The server verifies Firebase ID tokens (including revocation), checks account status and email verification, verifies active doctor assignments, creates random QR tokens with a 60-second lifetime, stores only token hashes, and records attendance server-side with a transaction. Duplicate attendance for the same student/session is rejected.

The report returns present and absent lists using the current student roster for the matching department/year. This is a cohort roster; if course-specific enrolment is introduced later, the roster source must be changed to that authoritative enrolment list.

## Required Netlify secret

Before deploying, add the environment variable:

`FIREBASE_SERVICE_ACCOUNT_JSON`

Value: the complete Firebase service-account JSON key for project `cems-lectures`. Generate it from Firebase Console → Project settings → Service accounts → Generate new private key. Store it only in Netlify environment variables; never paste it into chat, commit it to GitHub, or expose it in browser code.

The service account needs permission to read/write Firestore and verify Firebase Authentication ID tokens. Redeploy after adding the variable.

## Camera and APK

The student scanner uses the browser camera through `html5-qrcode`. It requires HTTPS and camera permission. Before converting the production site to APK, verify that AppCreator's WebView grants camera permission and that the phone prompts the student to allow camera access. If the WebView blocks camera APIs, configure the AppCreator camera permission/feature first.

## Deployment checklist

1. Configure `FIREBASE_SERVICE_ACCOUNT_JSON` in Netlify.
2. Apply the reviewed `firestore.rules` to Firebase.
3. Confirm the branch's GitHub syntax workflow passes.
4. Test owner/admin role assignment, multiple doctor assignments, student QR scan, duplicate scan rejection, session rotation/expiry, and present/absent report using test accounts.
5. Verify the camera inside the actual AppCreator APK/WebView.
6. Only then merge this branch to `main` and perform the single production deployment.

No production deployment has been initiated from this branch.
