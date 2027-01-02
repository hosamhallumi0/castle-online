# קסטיל אונליין ב-Vercel

אותה חנות, עם נתונים ותמונות במסד Turso במקום בקובץ. בלי חבילות חיצוניות.

- ב-Vercel: ‏Root Directory הוא `vercel`.
- משתני סביבה: `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` (סודי), ו-`NODEJS_HELPERS` עם הערך `0`.
- העברת נתונים למסד ריק: `node tools/transfer.mjs`. שחזור מגיבוי: `node tools/transfer.mjs file.backup`.
- הורדת גיבוי: בעמוד `/team`, בלשונית עובדים. הקובץ כולל פרטי לקוחות, אין להעלות אותו לכאן.
- הרצה במחשב: `node tools/local.mjs`. בדיקות: `node tools/test.mjs`.
