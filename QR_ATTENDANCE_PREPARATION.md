# CEMS QR Attendance — preparation notes

This branch is preparation only. Nothing here is deployed to the live Netlify site or applied to Firebase.

## Required Netlify environment variable

Set `FIREBASE_SERVICE_ACCOUNT_JSON` to the complete JSON service-account key for the existing Firebase project `cems-lectures`. Keep it in Netlify environment variables only; never commit the JSON key to GitHub or put it in the browser.

The service account needs Firestore read/write access for the attendance collections and permission to verify Firebase Authentication ID tokens (including revoked-token checks). Do not deploy the attendance function until this variable is configured and tested.

## Doctor assignment document

Collection: `cems_v2_doctorAssignments`

Document ID is deterministic: `{doctorUid}_{subjectId}`. This guarantees one active assignment per doctor/subject.

Required fields:
- `doctorUid`: Firebase Authentication UID of a user whose profile role is `doctor`
- `departmentId`
- `year`: string `1` or `2`
- `semesterId`
- `subjectId`
- `active`: boolean
- `createdAt`
- `createdBy`: owner/admin UID

The backend cross-checks the department, semester and subject documents before creating an attendance session. A doctor can hold multiple assignment documents across departments and years.

## Attendance collections

- `cems_v2_attendanceSessions`: server-created sessions, rotating token hash, expiry and assignment scope.
- `cems_v2_attendanceRecords`: server-created attendance records. Deterministic record ID `{sessionId}_{studentUid}` prevents duplicate attendance for the same session.

Firestore client writes to both attendance collections are denied by the draft rules. Netlify uses Firebase Admin SDK and writes from the trusted server.

## Endpoint

POST `/.netlify/functions/attendance` with Firebase ID token in the Authorization Bearer header.

Actions:
- `start`: doctor only; body `{ "action":"start", "assignmentId":"...", "durationMinutes":90 }`
- `rotate`: owning doctor only; body `{ "action":"rotate", "sessionId":"..." }`
- `end`: owning doctor only; body `{ "action":"end", "sessionId":"..." }`
- `scan`: verified student only; body `{ "action":"scan", "sessionId":"...", "token":"..." }`

QR token lifetime is 60 seconds. Session duration is limited to 5–180 minutes. The browser must request a new token before expiry and render the returned `{sessionId, token}` payload as a QR code.

## Important incomplete work

The frontend role dashboards, owner/admin doctor-assignment UI, QR rendering/scanning UI, attendance reports and absence roster are not yet wired to these endpoints. The draft `firestore.rules` must be reviewed in the Firebase Rules Simulator before it replaces the live rules. Do not deploy this branch yet.
