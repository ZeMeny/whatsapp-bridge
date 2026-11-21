# PLAN: WhatsApp Bridge

Spec: `SPEC.md` | Branch: הריפו `ZeMeny/whatsapp-bridge` טרם נפתח; אחרי הפתיחה, כל שלב בענף `feat/0N-…` ו-PR נפרד | Status: ממתין לאישור Gate B

אין קוד לפני אישור Gate B. אחרי האישור, כתיבת הקוד תיעשה על ידי סוכני ענן של Cursor בריפו הפרטי, PR אחד לכל שלב, סקירה עצמאית לכל PR, ומני ממזג. אין למזג בלי אישור מני, ואין לדלג על שלב.

## Steps

### שלב 0 — שלד הריפו
ענף: `feat/00-repo-skeleton`

**היקף.** הקמת הפרויקט ב-Node 24 ו-TypeScript (ESM): `package.json`, `tsconfig`, eslint, prettier, vitest, ו-CI ב-GitHub Actions (lint, typecheck, vitest). `AGENTS.md` לפי התבנית ב-`meny-ai-skills`, ו-`.cursor/skills/` מועתק משם. מעתיקים לריפו את `SPEC.md` ואת `PLAN.md`. מוסיפים `config.example.yaml`, `secrets.example.json`, `.gitignore` (secrets, `*.db`, `accounts/`, `media/`, `logs/`, `shabbat-cache.json`), ו-README קצר. מבנה תיקיות ריק (או כמעט) לפי ה-SPEC: `src/{sessions,ingest,router,debounce,webhook,outbox,shabbat,media,api,cli}`, `test/`, `scripts/`. בדיקת עשן אחת כדי שה-CI יהיה ירוק.

**קבצים.** `package.json`, `package-lock.json`, `tsconfig.json`, קבצי eslint/prettier, `.github/workflows/ci.yml`, `AGENTS.md`, `.cursor/skills/**`, `SPEC.md`, `PLAN.md`, `config.example.yaml`, `secrets.example.json`, `.gitignore`, `README.md`, `src/` (נקודת כניסה מינימלית), `test/smoke.test.ts`.

**תלויות חדשות (dev).** `typescript`, `vitest`, `eslint`, `prettier`, `@types/node`. בלי Baileys בשלב הזה.

**בדיקות.** `npm test` (עשן), `npm run lint`, `npm run typecheck`. ה-workflow רץ על כל PR.

**קריטריוני קבלה.**
- [ ] 0.1 הריפו הפרטי נבנה מקומית (`npm ci && npm test && npm run lint && npm run typecheck`) וה-CI ירוק.
- [ ] 0.2 `AGENTS.md` ו-`.cursor/skills/` במקום, `SPEC.md` ו-`PLAN.md` בריפו, ו-`.gitignore` מונע commit של secrets ונתונים.

### שלב 1 — ממשק התעבורה ו-fake לבדיקות
ענף: `feat/01-transport-interface`

**היקף.** ממשק `WhatsAppClient` מבודד (connect/disconnect, שליחה, typing/presence, סימון נקרא, הורדת מדיה, ואירועים: הודעה נכנסת, עדכון חיבור, QR). מימוש `FakeWhatsAppClient` לבדיקות: הזרקת הודעות נכנסות, רישום שליחות, פליטת QR ומצבי חיבור, בלי רשת ובלי Baileys. זו שכבת ההחלפה ל-wwebjs בעתיד, כפי שסוכם ב-SPEC.

**קבצים.** `src/sessions/client.ts` (הממשק והטיפוסים), `src/sessions/fake.ts`, `test/sessions/fake-client.test.ts`.

**בדיקות.** ה-fake מקבל הודעה מוזרקת, רושם `send`, עובר בין `connecting` / `connected` / `needs_relink`, ופולט QR. אין קריאת רשת.

**קריטריוני קבלה.**
- [ ] 1.1 הממשק מתועד בטיפוסים, וה-fake מכסה את כל פעולות ה-v1 בבדיקות יחידה ירוקות.
- [ ] 1.2 אין תלות ב-Baileys בשלב הזה.

### שלב 2 — מתאם Baileys וזרימת QR
ענף: `feat/02-baileys-adapter`

**היקף.** מתאם Baileys 7 מאחורי `WhatsAppClient`. נעיצת גרסה מדויקת, מינימום `7.0.0-rc12` (בזמן המימוש נועלים לגרסה העדכנית הבטוחה, למשל `7.0.0-rc14` אם עדיין האחרונה). `useMultiFileAuthState` תחת `/home/box/.whatsapp-bridge/accounts/eliezer/auth` (החלטה: מתחילים ב-auth רב-קבצים המובנה, לא ב-store על SQLite; נעבור רק אם יתברר שצריך). reconnect עם backoff. במצב `loggedOut` / חשבון חדש: כתיבת PNG של QR שמתחדש כל ~20 שניות, עצירה אחרי 5 דקות עד `relink`, ואירועי `account.qr_ready` / `account.connected` / `account.logged_out`. חלופת pairing code (8 תווים). הבדיקות מול mock של הסוקט של Baileys, לא מול וואטסאפ אמיתי. חיבור אמיתי וסריקת QR — רק אחרי שכל השלבים מוזגו, בידי מני.

**קבצים.** `src/sessions/baileys.ts`, `src/sessions/qr.ts`, `test/sessions/baileys-adapter.test.ts`, עדכון `package.json`.

**תלויות חדשות.** `baileys` (נעול), וספריית QR ל-PNG (למשל `qrcode`).

**בדיקות.** mock של Baileys: נוצר קובץ PNG, אחרי 5 דקות מפסיקים לייצר QR, `loggedOut` מעביר ל-`needs_relink`, reconnect עם backoff, אחרי "סריקה" מדומה המצב `connected` וה-PNG נמחק. אין חיבור לוואטסאפ ב-CI.

**קריטריוני קבלה (חלקי; ה-CLI `wab qr` יושלם בשלב 6).**
- [ ] 2.1 המתאם מממש את `WhatsAppClient`, והבדיקות מול ה-mock ירוקות.
- [ ] 2.2 זרימת ה-QR עומדת בתיאור שב-SPEC (קובץ, חידוש, פקיעה, אירועים) בלי סשן אמיתי.

### שלב 3 — אחסון SQLite, dedup ושמירה
ענף: `feat/03-sqlite-dedup-retention`

**היקף.** SQLite להודעות, צ'אטים, ומפתח dedup. UNIQUE על `(account, chat_id, msg_id)` (`account` תמיד `eliezer`). Ingest מנרמל הודעה אחידה (טקסט, quote, mentions, מטא-דאטה של מדיה) מתוך אירועי ה-fake/המתאם, ושומר רק `messages.upsert` מסוג `notify`. מתעלמים מ-`fromMe`, מ-status broadcast ומהודעות פרוטוקול; reactions/edits נשמרים ולא מעירים. טקסט נשמר לתמיד. מנגנון מחיקה לקבצי מדיה שהורדו אחרי 30 יום (ההורדה עצמה בשלב 6; כאן נכתבת מדיניות השמירה והניקוי). ספריית נתונים `700` תחת `/home/box/.whatsapp-bridge/`.

**קבצים.** `src/ingest/`, `src/storage/` (סכמה, גישה ל-DB), `test/ingest/`, `test/storage/`, אולי `scripts/migrate` אם נדרש.

**תלויות חדשות.** `better-sqlite3` (או שווה ערך סינכרוני ל-SQLite), כולל טיפוסים.

**בדיקות.** אותה הודעה שמוזרקת פעמיים לא נשמרת פעמיים ולא מייצרת רשומת seen שנייה. טקסט בן יותר מ-90 יום נשאר ב-DB. קובץ מדיה שגילו מעל 30 יום נמחק, וקובץ צעיר יותר נשאר.

**קריטריוני קבלה.**
- [ ] 3.1 "אותה הודעה שמוזרקת פעמיים לא מופיעה פעמיים ולא מייצרת wake שני" — בשלב הזה בלי wake; ייסגר סופית בשלב 4, כאן מכוסים השמירה וה-UNIQUE.
- [ ] 3.2 "טקסט לא נמחק אחרי 90 יום. קובץ מדיה שהורד נמחק אחרי 30 יום."

### שלב 4 — טבלת ניתוב ו-webhook ל-routines, עם debounce
ענף: `feat/04-routing-webhooks`

**היקף.** קריאת `config.yaml`: ברירת מחדל כל הודעה מעירה את אליעזר; `"דלוין עד 120"` לדמא בלבד, `mode: all`, עם `addressed_to_bot` (mention או reply להודעה של החשבון). `ignore_chats` נשמרים ולא מעירים. Debounce לכל בוט יעד (`quiet_sec` 20, `max_wait_sec` 90), עם שעון מזויף בבדיקות. WebhookDispatcher: POST ל-URL שב-`secrets.json`, retry עם backoff עד שעה, אותו `batch_id` ב-retry. סכמת JSON ל-payload. חלון שבת עוד לא מחובר (שלב 5). סימון נקרא עוד לא מחובר (שלב 6).

**קבצים.** `src/router/`, `src/debounce/`, `src/webhook/`, `src/config/`, `test/router/`, `test/debounce/`, `test/webhook/`, `test/fixtures/payload.schema.json` (או Zod).

**תלויות חדשות.** `yaml`, `zod` (או `ajv`) לאימות config ו-payload.

**בדיקות.** הודעה פרטית → POST אחד לאליעזר, לא לדמא, תוך `quiet_sec + 5`. הודעה ב"דלוין עד 120" → POST לדמא בלבד, עם `routed_to: "dama"`; בלי mention עדיין מעירה, ו-`addressed_to_bot` לפי mention/reply. 10 הודעות ב-burst של 30 שניות → POST אחד. Webhook שמחזיר 500: retry עם אותו `batch_id`, ואחרי הצלחה אין כפילות. ה-payload עומד בסכמה. CI בלי רשת חיצונית (שרת HTTP מקומי / mock).

**קריטריוני קבלה.**
- [ ] 4.1 הודעה פרטית מעירה רק את אליעזר, עם payload תקין לפי הסכמה.
- [ ] 4.2 הודעה ב"דלוין עד 120" מעירה רק את דמא, כולל בלי פנייה, עם `addressed_to_bot` נכון.
- [ ] 4.3 burst → POST אחד (fake clock).
- [ ] 4.4 retry אחרי 500 עם אותו `batch_id`, בלי כפילות אחרי הצלחה.
- [ ] 4.5 סגירת dedup מול wake: הודעה כפולה לא מייצרת wake שני.

### שלב 5 — מודול שבת ויום טוב
ענף: `feat/05-shabbat-hebcal`

**היקף.** לקוח Hebcal לפי ה-SPEC: `/hebcal` כמקור עיקרי (`maj=on&c=on&M=on&i=on&geonameid=293788`), מטמון דיסק, רענון שבועי (ועלייה), `User-Agent` מזהה. חישוב חלון: שישי 12:00 עד `havdalah`; יום טוב מ-12:00 בערב החג (`yomtov: true`) עד הבדלה; מיזוג רצפים צמודים. אם המקור נכשל ויש מטמון עד 30 יום — ממשיכים איתו ומנסים שוב כל כמה שעות; בלי מטמון — חסימה שמרנית משישי 12:00 עד שבת 21:00. בתוך החלון: אין שליחה, אין typing/presence/read; הקבלה נשמרת ולא מעירה (`inbound_wake: hold`). אחרי הבדלה: `shabbat.digest` אחד לכל בוט שצבר הודעות, והודעות `held_shabbat` יוצאות עם פיזור. Outbox בסטטוסים שב-SPEC. `--no-hold` / `409` יחובר ל-API בשלב 6, אבל מדיניות ה-gate מיושמת כאן. הבדיקות על פיד קבוע מקובץ (כולל הדוגמאות שב-SPEC: שבת נובמבר 2026, פסח תשפ״ז).

**קבצים.** `src/shabbat/`, `src/outbox/`, `test/shabbat/`, `test/fixtures/hebcal/*.json`.

**בדיקות.** fake clock + פיד קבוע: בשישי 12:01 `send` נחסם (`held_shabbat`) ולא מגיע לסוקט עד אחרי הבדלה, ואז נשלח פעם אחת. הודעה נכנסת בשבת/יום טוב נשמרת ולא מעירה; אחרי הבדלה — digest אחד לכל בוט. ב-12:00 ב-21/04/2027 (ערב פסח, לפי הדוגמה) החלון פעיל; בחול המועד לא. כישלון Hebcal בלי מטמון → שישי 12:00 עד שבת 21:00. חנוכה בלי `yomtov` לא חוסם.

**קריטריוני קבלה.**
- [ ] 5.1 `send` מחוץ לחלון עובר את השער; בשישי 12:01 מוחזק ויוצא פעם אחת אחרי הבדלה. (ה-CLI המלא בשלב 6; כאן דרך מודול ה-outbox וה-fake client.)
- [ ] 5.2 אין wake בשבת/יום טוב, ויש digest אחד אחרי הבדלה; ערב פסח חוסם, חול המועד לא.
- [ ] 5.3 נפילת Hebcal בלי מטמון → חסימה שמרנית שישי 12:00–שבת 21:00.

### שלב 6 — API מקומי, CLI, וי כחול, ומדיה באישור
ענף: `feat/06-api-cli-media`

**היקף.** HTTP API על `127.0.0.1:8787` בלבד, עם `Authorization: Bearer` של אליעזר. הנתיבים שב-SPEC (`/health` יכול להישאר חלקי עד שלב 7, אבל האימות והשאר מלאים): chats, history, send, outbox, cancel, read, media download, qr, relink. CLI `wab` כעטיפה, בלי `--account` חובה. אחרי webhook מוצלח מחוץ לחלון השבת — סימון נקרא (וי כחול); בתוך החלון הסימון נדחה עד אחרי ה-digest. מדיה: כברירת מחדל מטא-דאטה בלבד; `wab media download` / `POST .../media/download` שומרים קובץ ומחזירים נתיב; `auto_download` לפי צ'אט. rate limit ו-typing לפי ה-config. הרשאות `secrets.json` שונות מ-600: סירוב לעלות. `--chat` עמום מחזיר שגיאה ולא שולח. `--no-hold` מחזיר `409 shabbat`. לדמא אין טוקן שליחה.

**קבצים.** `src/api/`, `src/cli/`, `src/media/`, `test/api/`, `test/cli/`, `test/media/`.

**תלויות חדשות.** שרת HTTP (למשל הקבוע ב-Node, או Fastify), ו-parser ל-CLI (למשל `commander`). `pino` יכול להיכנס כאן או בשלב 7.

**בדיקות.** `wab send` ביום שני → `sent` (דרך ה-fake). בשישי 12:01 → `held_shabbat`, ואחרי הבדלה נשלח פעם אחת. מדיה נכנסת מעירה בלי קובץ; אחרי `media download` יש נתיב; צ'אט ב-`auto_download` מוריד לבד. אחרי webhook מוצלח מחוץ לחלון יש mark-read; בתוך החלון אין. בקשה בלי טוקן / עם טוקן זר → 401/403. ה-API לא נגיש מחוץ ל-`127.0.0.1`. 20 שליחות רצופות עומדות ב-`per_minute` ולא נאבדות. `--chat` עמום נכשל בלי שליחה. `secrets.json` עם הרשאות לא-600 → השירות לא עולה. grep על הלוגים לא מוצא URL של webhook, מפתח, או טקסט הודעה (אם הלוגים כבר פעילים; ייסגר סופית בשלב 7).

**קריטריוני קבלה.**
- [ ] 6.1 `wab send` בשני / בשישי 12:01 לפי ה-SPEC, כולל יציאה אחרי הבדלה.
- [ ] 6.2 וי כחול רק אחרי מסירה לבוט, ולא בתוך חלון השבת עד ה-digest.
- [ ] 6.3 מדיה: מטא-דאטה כברירת מחדל, הורדה באישור, ו-`auto_download`.
- [ ] 6.4 אימות 401/403, אין טוקן לדמא, האזנה רק ל-localhost, `--chat` עמום לא שולח, rate limit נשמר, secrets לא-600 מסרבים לעלות.
- [ ] 6.5 `wab qr` / `wab status` עובדים מול המתאם (עם fake ב-CI); הקריטריון "אחרי סריקה, state הופך ל-connected תוך 30 שניות" מודגן ב-fake, ובסריקה אמיתית — בפיילוט אחרי הפריסה.

### שלב 7 — לולאת הרצה, `/health`, מסמך פריסה, ומפרט ה-watchdog
ענף: `feat/07-run-health-deploy`

**היקף.** `scripts/run.sh`: לולאת restart ב-`tmux` בשם `wab` (או `setsid nohup` כגיבוי), קובץ PID ו-lock נגד שני מופעים, backoff. `GET /health` כב-SPEC: state, חותמות זמן, outbox, כשלי webhook, גיל מטמון Hebcal, `uptime`, `version`; 200 כשהכול תקין, 503 ב-`needs_relink` או כש-webhook נכשל יותר משעה. לוגים ב-JSON (pino) עם rotation יומי ו-14 ימים, בלי טקסט הודעות ובלי secrets. מסמך פריסה ל-box (`docs/DEPLOY.md`): מיקום הקוד והנתונים, הרשאות 700/600, הרצת `run.sh`, עדכון גרסה, לוגים, relink. מפרט watchdog (`docs/WATCHDOG.md`) ל-routine אצל המהנדס: כל 30 דקות, `curl -sS --max-time 10 http://127.0.0.1:8787/health`; אם לא 200 או אין מענה — מפעיל את `scripts/run.sh` (ה-lock מונע מופע כפול אם השירות כבר חי). אחרי כשל חוזר מודיעים למני דרך אליעזר או המהנדס. את ה-routine עצמו יוצר המהנדס אחרי הפריסה, לא ב-PR.

**קבצים.** `scripts/run.sh`, `src/api/health.ts` (או השלמת הנתיב), `docs/DEPLOY.md`, `docs/WATCHDOG.md`, `test/health/`, בדיקת לוקים/לוגים.

**בדיקות.** `/health` מחזיר 200 כשהחשבון מחובר (fake), ו-503 ב-`needs_relink` או אחרי כשל webhook מתמשך. אחרי `kill` לתהליך, לולאת ה-restart מחזירה אותו בלי QR חדש (auth על הדיסק נשמר), והודעה שהגיעה בזמן ההשבתה יוצאת ב-batch אחד. grep על הלוגים לא מוצא webhook URL, מפתח או טקסט הודעה.

**קריטריוני קבלה.**
- [ ] 7.1 `wab status` מציג את חשבון אליעזר, ו-`/health` מחזיר 200 כשהוא מחובר (ו-503 במצבי הכשל).
- [ ] 7.2 לולאת ה-restart מחזירה את התהליך תוך 15 שניות אחרי `kill -9`, בלי QR חדש, ובלי כפילות wake.
- [ ] 7.3 `secrets.json` לא-600 מסרב לעלות; הלוגים נקיים מ-secrets ומטקסט הודעות.
- [ ] 7.4 `docs/DEPLOY.md` ו-`docs/WATCHDOG.md` מתארים את הפריסה ואת ה-routine שאושר (כל 30 דקות).

### אחרי המיזוג של כל השלבים (לא PR)
- [ ] פריסה על ה-box לפי `docs/DEPLOY.md`.
- [ ] המהנדס יוצר את ה-watchdog routine לפי `docs/WATCHDOG.md`.
- [ ] מני סורק את ה-QR ומדביק URL + מפתח של ה-routines (אליעזר ודמא) ל-`secrets.json`.
- [ ] בדיקות קבלה ידניות: הודעה פרטית מעירה את אליעזר; הודעה ב"דלוין עד 120" מעירה את דמא.
- [ ] פיילוט 72 שעות, כולל שבת אחת, בלי ניתוק ובלי wake כפול. רק אחרי שבוע יציב מנתקים את WhatsApp Web מהדפדפן של אליעזר.

## מיפוי קריטריוני הקבלה ב-SPEC לבדיקות

| קריטריון ב-SPEC | שלב | איך מוכיחים |
|---|---|---|
| `wab status` ו-`/health` 200 כשמחובר | 7 | בדיקת health מול fake מחובר; 503 במצבי כשל |
| `wab qr`, ואחרי סריקה `connected` תוך 30 שניות + אירוע | 2 + 6, פיילוט אמיתי | mock/fake ב-CI; סריקה אמיתית אחרי הפריסה |
| `kill -9`: חזרה תוך 15 שניות, בלי QR חדש, בלי כפילות | 7 | הרצת `run.sh` + kill בבדיקה, auth על דיסק |
| הודעה פרטית → webhook לאליעזר בלבד, לפי סכמה | 4 | vitest + שרת HTTP מקומי, שעון מזויף |
| "דלוין עד 120" → דמא, `addressed_to_bot`, גם בלי mention | 4 | vitest על ה-router |
| burst של 10 הודעות → POST אחד | 4 | fake clock |
| הודעה כפולה לא נשמרת ולא מעירה פעמיים | 3 + 4 | UNIQUE ב-DB, ואז אין wake שני |
| `wab send` בשני / `held_shabbat` בשישי 12:01 ואז יציאה אחת | 5 + 6 | outbox + שעון מזויף + CLI |
| אין wake בשבת/יום טוב; digest אחרי הבדלה; ערב פסח כן, חוה״מ לא | 5 | פיד Hebcal קבוע + שעון מזויף |
| Hebcal נכשל בלי מטמון → שישי 12:00–שבת 21:00 | 5 | mock כשל רשת |
| וי כחול אחרי מסירה, לא בתוך החלון | 6 | mark-read נרשם ב-fake רק אחרי webhook מוצלח מחוץ לחלון |
| מדיה: מטא-דאטה, הורדה באישור, `auto_download` | 6 | vitest + תיקיית media זמנית |
| טקסט לתמיד, מדיה נמחקת אחרי 30 יום | 3 | DB וקבצים עם חותמות זמן מזויפות |
| 401/403, אין טוקן לדמא | 6 | בדיקות API |
| rate limit של 20 שליחות | 6 | fake clock + תור |
| retry ל-webhook עם אותו `batch_id` | 4 | שרת שמחזיר 500 ואז 200 |
| secrets לא-600 מסרב לעלות; לוגים בלי secrets/טקסט | 6 + 7 | הרשאות זמניות + grep ללוגים |
| API רק על 127.0.0.1 | 6 | bind בסיס + ניסיון כתובת אחרת נכשל |
| `--chat` עמום לא שולח | 6 | CLI test |
| vitest ב-CI בלי וואטסאפ, עם fake ופיד Hebcal קבוע | 1–7, מתחיל ב-0 | CI |
| פיילוט 72 שעות כולל שבת | אחרי המיזוג | ידני, לא PR |

## תלויות (סיכום)
- **ריצה:** `baileys` (נעול, ≥`7.0.0-rc12`), `better-sqlite3`, `yaml`, `zod` (או `ajv`), `qrcode`, ספריית CLI, שרת HTTP, `pino` (+ rotation).
- **פיתוח:** `typescript`, `vitest`, `eslint`, `prettier`, `@types/node`.
- כל תלות חדשה תצוין בנימוק ב-PR, לפי `AGENTS.md`. אין התקנות גלובליות על ה-box.

## סיכונים
- **חסימת המספר.** הספרייה לא רשמית. מני קיבל את הסיכון (רק למספר הבוט). בשלב הראשון שולחים בקצב אנושי, בלי פניות יזומות לאנשי קשר חדשים, והטלפון הראשי נשאר מחובר. אם יש סימני חסימה — עוצרים שליחה וחוזרים ל-WhatsApp Web.
- **Baileys עדיין RC, ושינויי פרוטוקול.** המתאם מבודד מאחורי הממשק; הנעילה לגרסה ידועה; אם יישבר, אפשר להחליף ל-wwebjs בלי לשכתב את השאר.
- **LID מול מספר טלפון.** מזהי משתמש בוואטסאפ משתנים. נשמור גם LID וגם מספר כשיש, ולא נניח ש-JID יציב לתמיד.
- **שם ה-header של מפתח ה-routine.** ייוודע רק כשמני יעתיק מהפאנל. ה-config ישאיר את שם ה-header גמיש.
- **זיהוי הקבוצה "דלוין עד 120".** הרזולוציה ל-JID נעשית בהפעלה ונשמרת; אם השם ישתנה, הניתוב יישבר עד לעדכון config.
- **נפילת Hebcal.** יש מטמון וחלופה שמרנית; חג באמצע השבוע עלול להיות מפוספס אם אין מטמון כלל.
- **פקיעת מדיה.** הורדה מאוחרת אחרי אישור עלולה להיכשל אם וואטסאפ כבר לא מספק את הקובץ; במקרה כזה מחזירים שגיאה ברורה, בלי קריסה.
- **ה-box בלי systemd.** התלות ב-tmux + watchdog אושרה; אם ה-watchdog עצמו לא רץ, השירות עלול להישאר למטה אחרי restart של ה-box.
- **סשן כפול עם WhatsApp Web.** עד ארבעה מכשירים מקושרים; משאירים את הדפדפן עד שהגשר יציב, ומנתקים רק אחרי שבוע. relink עלול לנתק סשן ישן.
- **סוכני הענן כותבים בריפו, לא על ה-box.** הפריסה, ה-watchdog החי, והחיבור לחשבון הם אחרי המיזוג, לא בתוך ה-PR.

## נתיב נסיגה
כל שלב הוא PR קטן; נסיגה = revert של ה-PR האחרון. עד שהגשר לא מחובר לחשבון, אין השפעה על העבודה השוטפת של אליעזר ודמא (הודעות הסבב כבר עוברות בין הסוכנים, בלי הגשר). אחרי חיבור: לא מנתקים את WhatsApp Web לפני שבוע יציב; אם הגשר נכשל, חוזרים לדפדפן ומבטלים את ה-PR או עוצרים את `run.sh`. קבצי ה-auth לא נמחקים ב-revert, כדי לא לכפות QR מחדש בלי צורך. מחיקת `accounts/eliezer/auth` נעשית רק ב-`wab relink --confirm`.

## מה שמני עושה בעצמו
1. **אישור Gate B** לתוכנית הזו, לפני כל קוד.
2. **פתיחת הריפו הפרטי** `ZeMeny/whatsapp-bridge` והוספת `meny-bot` כ-collaborator, כדי שסוכני הענן יוכלו לפתוח PRs.
3. **מיזוג כל PR** אחרי סקירה עצמאית (אין מיזוג בלי אישורו).
4. **סריקת ה-QR** מהטלפון של החשבון (`+972 55-259-7578`) בזמן החיבור, אחרי הפריסה על ה-box.
5. **העתקת ה-URL ומפתח השולח** של כל routine (אליעזר, ודמא ל"דלוין עד 120") מהפאנל אל `secrets.json` על ה-box. את ה-routines עצמם יוצרים אליעזר ודמא; מני רק מדביק את הערכים.

## Decisions
- 21/11/2026, 20:54 (שעון ישראל) — מני אישר את ה-SPEC (Gate A), כולל watchdog כל 30 דקות אצל המהנדס.
- 21/11/2026 — auth state: `useMultiFileAuthState` על דיסק, לא store ב-SQLite, אלא אם יתברר שצריך (אז מעדכנים את ה-SPEC ואת התוכנית).
- 21/11/2026 — כל שלב הוא PR נפרד בריפו הפרטי, נכתב בידי סוכן ענן, עם סקירה עצמאית, ומני ממזג. אין קוד לפני Gate B.

## Notes / next session
- מחכים לאישור Gate B. אחריו: מני פותח את הריפו ומוסיף את `meny-bot`, ואז מתחילים בשלב 0.
- לא לחבר חשבון וואטסאפ, לא לפרוס, ולא ליצור את ה-watchdog routine לפני ששלבים 0–7 מוזגו.
- הפיילוט של 72 שעות וניתוק WhatsApp Web הם אחרי הפריסה, לא חלק מ-PR.
