# SPEC: WhatsApp Bridge לבוטים של מני

> סטטוס: **אושר Gate A ב-21/11/2026, 20:54 (שעון ישראל)**. ממתין ל-PLAN ולאישור Gate B. אין קוד לפני אישור Gate B.
> נכתב: 21/11/2026 · כותב: המהנדס
> עודכן: 21/11/2026 לפי תשובות מני (חשבון אחד של אליעזר, ניתוב, Hebcal, מדיה, שמירה, repo).
> עודכן: 21/11/2026, 20:54 — מני אישר את ה-SPEC (Gate A), כולל ה-watchdog כל 30 דקות.

## Goal
היום הבוטים נשענים על WhatsApp Web בדפדפן ועל סריקת מסך. זה יקר בטוקנים, איטי, ולא מאפשר שיחה זורמת.
החלטת מני מ-21/11/2026: **רק אליעזר הגדול מטפל בוואטסאפ**. שאר הבוטים לא מתחברים לחשבון ולא סורקים את המסך.

המטרה: שירות מקומי אחד על ה-box (`whatsapp-bridge`) שמחובר כ-linked device לחשבון הבוט של אליעזר (`+972 55-259-7578`, WhatsApp Business). הוא מקבל הודעות בזמן אמת, ו"מעיר" את הבוט הנכון דרך webhook של routine: כברירת מחדל את אליעזר, וצ'אטים שמוגדרים בטבלת ניתוב — את הבוט שהוגדר להם (ב-v1: הקבוצה "דלוין עד 120" לדמא בן נתינה). הבוט היעד עונה בכך שהוא מבקש מאליעזר לשלוח; אליעזר שולח ומושך היסטוריה דרך API/CLI מקומי, בלי דפדפן ובלי צילומי מסך.

## משתמשים
- **אליעזר** (מפעיל הוואטסאפ): מקבל wake עם ה-payload לצ'אטים שמיועדים לו, ומשלח/מושך היסטוריה דרך `wab` (CLI) או `curl` ל-localhost מתוך ה-Shell שלו על אותו box. כל שליחה יוצאת עוברת דרכו.
- **בוטים מנותבים** (צרכנים, ב-v1: דמא): מקבלים wake רק על צ'אטים שמופיעים בטבלת הניתוב. כדי להשיב הם שולחים לאליעזר את הנמען ואת הנוסח (הודעה בין סוכנים). הם לא קוראים ל-API של הגשר בעצמם.
- **מני** (מפעיל): מאשר חיבור (סורק QR מהטלפון של החשבון), מדביק כתובות webhook ומפתחות לקובץ ה-secrets, ומקבל התראה כשהחשבון מתנתק. מאשר נוסח ונמען לפי הכללים של אליעזר.

## בחירת ספרייה: Baileys
נבדק ב-21/11/2026 (GitHub API, npm, WAHA benchmarks):

| | Baileys (`baileys`, WhiskeySockets) | whatsapp-web.js (`wwebjs`) |
|---|---|---|
| חיבור | WebSocket ישיר לפרוטוקול, בלי דפדפן | Chromium headless דרך Puppeteer |
| משאבים לסשן (WAHA) | ~200MB RAM, ~0.1 CPU | ~400MB RAM, ~0.3 CPU + Chromium |
| גרסה אחרונה | `7.0.0-rc14` (dist-tag latest) ו-`6.7.24` legacy, שתיהן 29/07/2026. Push אחרון ל-repo: 17/11/2026 | `1.34.8`, 12/11/2026. Push אחרון: 15/11/2026 |
| כוכבים / issues פתוחים | ~11.7k / 346 | ~22.9k / 127 |
| Multi-device | כן, native | כן, דרך WhatsApp Web |
| Mentions בקבוצות | `contextInfo.mentionedJid`, תמיכה ב-LID ו-`participantAlt`, `@all` | `msg.mentionedIds`, `getMentions()` |
| מדיה | הורדה/שליחה מובנות | מובנות (ffmpeg לסטיקרים) |
| מה שובר אותו | שינויי פרוטוקול | שינויי דף WhatsApp Web |
| סיכון חסימה | לא רשמי. ב-v7 הוסרו delivery ACKs, שלפי המתחזקים גרמו לחסימות | לא רשמי. ה-README שלהם: "not guaranteed you will not be blocked" |

**המלצה: Baileys 7.x** (נעיצת גרסה מדויקת, מינימום `7.0.0-rc12` בגלל advisory קריטי GHSA-qvv5-jq5g-4cgg על זיוף הודעות).
הנימוקים: בלי Chromium, כלומר זיכרון נמוך פי 2 על box שכבר משתמש ב-9.6 מתוך 15GB. עם סשן אחד (~200MB) זה מתאים עוד יותר. מבנה אירועים נקי (`messages.upsert`, `connection.update`) שמתאים לגשר. תמיכה מלאה ב-LID, שהוא מזהה המשתמש העתידי בוואטסאפ.
החסרונות: v7 עדיין RC (כבר יותר משנה, אבל הוא ה-latest ב-npm ומשמש ב-Evolution API וב-WAHA); אין store מובנה, ולכן ההיסטוריה נשמרת אצלנו ב-SQLite (זה ממילא נדרש). שכבת ה-adapter תהיה מבודדת (`WhatsAppClient` interface) כדי שאפשר יהיה להחליף ל-wwebjs אם Baileys ייתקע. הממשק נשאר בר-החלפה גם כשיש סשן אחד בלבד.

סיכון החסימה מקובל על מני (21/11/2026). הוא נוגע רק למספר הבוט, לא למספר האישי של מני.

## Constraints
- **שבת ויום טוב:** אין שליחה מיום שישי 12:00 (או 12:00 בערב חג) עד הבדלה, לפי זמנים מ-Hebcal (ראו סעיף "כלל שבת ויום טוב"). קבלה ורישום ממשיכים. אם המקור לא זמין ואין מטמון, חסימה שמרנית משישי 12:00 עד שבת 21:00.
- **ToS:** הספרייה לא רשמית, ויש סיכון חסימה (מקובל, רק למספר הבוט). הקטנת הסיכון: בלי שליחה המונית או לאנשים שלא פנו; קצב "אנושי" (typing indicator והשהיה לפי אורך); rate limit; הטלפון הראשי של החשבון נשאר מחובר ופעיל; בלי שליחה לאנשי קשר חדשים ביוזמת הבוט ב-v1.
- **Secrets:** כתובות webhook ומפתחות רק בקובץ `secrets.json` עם הרשאות 600, מחוץ ל-git. הבוט לא קורא את המפתח (מני מדביק). שום secret לא נכנס ללוגים.
- **רשת:** ה-API מאזין רק ל-`127.0.0.1`.
- **Box:** Node `v24.22.1`, Python `3.13.5`, 8 ליבות, 15GB RAM. PID 1 הוא `tini`, ולכן **systemd לא זמין** (`systemctl` קיים אבל offline). אין cron. יש `tmux`. אין pm2 ואין supervisord. אין התקנות גלובליות; הכול תחת `node_modules` של ה-repo.
- **אמינות:** הסשן נשמר על דיסק ושורד restart. אחרי restart אין עיבוד כפול ואין אובדן הודעות שהגיעו בזמן שהשירות היה למטה (ככל שוואטסאפ מעביר offline messages).
- **תוכן לא אמין:** טקסט ההודעות מגיע מאנשים מבחוץ. ב-payload הוא מסומן כ-data, והבוטים מתייחסים אליו כתוכן לא אמין (prompt injection).

## ארכיטקטורה

```mermaid
flowchart LR
  Phone["טלפון הבוט (primary device)<br/>אליעזר +972 55-259-7578"]
  WA[(WhatsApp servers)]
  Phone --- WA
  subgraph Box["the box"]
    subgraph Bridge["whatsapp-bridge (Node 24, process אחד, סשן אחד)"]
      S[Session: eliezer<br/>Baileys socket]
      R[Router + Dedup]
      D[Debouncer לכל בוט יעד]
      Q[Outbox + שערי שבת/יום טוב<br/>+ rate limiter]
      API[HTTP API<br/>127.0.0.1:8787]
      DB[(SQLite<br/>messages, outbox, seen)]
      HC[מטמון Hebcal]
    end
    CLI[wab CLI]
    Sh[Shell של אליעזר]
  end
  WA <-->|WebSocket| S
  S --> R --> D
  R --> DB
  HC --> Q
  D -->|POST batch| WHE[webhook אליעזר]
  D -->|POST batch| WHD[webhook דמא<br/>דלוין עד 120]
  WHE --> EL[אליעזר]
  WHD --> DA[דמא]
  DA -->|בקשת שליחה| EL
  EL --> Sh --> CLI --> API
  API --> Q --> S
  API --> DB
```

### רכיבים
1. **SessionManager:** סשן Baileys אחד לחשבון אליעזר. auth state בתיקייה של החשבון (`useMultiFileAuthState`, או store מבוסס SQLite אם יתברר שצריך; יוחלט ב-PLAN). reconnect עם backoff. ב-`loggedOut` עובר לסטטוס `needs_relink` ושולח אירוע מערכת לאליעזר.
2. **Ingest:** מאזין ל-`messages.upsert` מסוג `notify` בלבד (לא history sync), מנרמל להודעה אחידה (טקסט, quote, mentions, מטא-דאטה של מדיה) ושומר ב-SQLite. מדיה עצמה לא מורדת אלא אם הוגדר או אושר (ראו סעיף מדיה).
3. **Router:** מחליט לאיזה בוט להעיר, לפי טבלת ניתוב ב-config. ברירת מחדל: אליעזר. צ'אט שמופיע בטבלה מופנה **רק** לבוט שהוגדר לו, לא גם לאליעזר. הודעות שלא עוברות סינון (למשל `ignore_chats`) נשמרות להיסטוריה בלבד.
4. **Dedup:** מפתח `account + remoteJid + msgId` עם UNIQUE ב-DB (ה-account הוא תמיד `eliezer`). מתעלם מ-`fromMe`, מ-status broadcast ומהודעות פרוטוקול (reactions ו-edits נשמרים אבל לא מעירים ב-v1).
5. **Debouncer:** מאגד burst להודעת wake אחת לכל בוט יעד.
6. **WebhookDispatcher:** שולח POST ל-routine webhook של הבוט היעד, עם retry ו-backoff (עד שעה) ו-`batch_id` כמפתח idempotency. כישלון מתמשך מסומן ב-health. אחרי מסירה מוצלחת לגשר מסמן את ההודעות כנקראו (וי כחול). בשבת/יום טוב הסימון נדחה עד אחרי ה-digest.
7. **Outbox:** כל שליחה נכנסת לתור: בדיקת שבת/יום טוב, rate limit, typing, ואז שליחה. סטטוסים: `queued | held_shabbat | sending | sent | failed | cancelled`. רק אליעזר מגיש שליחות ל-API.
8. **HTTP API ו-CLI `wab`:** תשובה, היסטוריה, סטטוס, QR, הורדת מדיה לפי בקשה.
9. **Hebcal client:** שואב זמני הדלקה, הבדלה וחגים, ושומר מטמון על דיסק.
10. **Health ו-logs.**

### ניתוב בין בוטים
החלטת מני (21/11/2026): כברירת מחדל אליעזר מקבל את ההודעות, אלא אם הוגדר אחרת. עבור הקבוצה "דלוין עד 120" הפניות מופנות לדמא.

**החלטה ב-SPEC:** כל ההודעות בקבוצה "דלוין עד 120" מועברות לדמא (לא רק איזכורים), כדי שיוכל לרשום בגיליון. ב-payload יש דגל `addressed_to_bot` (true אם ההודעה מזכירה את החשבון או היא תשובה להודעה שלו). כך דמא יכול להבדיל בין תיעוד לבין פנייה שדורשת מענה.

**שליחה חזרה (החלטה ב-SPEC):** בוט מנותב לא מקבל טוקן ל-API של הגשר. הוא מבקש מאליעזר לשלוח (נמען + נוסח). אליעזר הוא היחיד שקורא ל-`wab send` / ל-API המקומי, בהתאם לכלל "רק אליעזר מטפל בוואטסאפ". גישה ישירה ל-API הייתה מהירה יותר להודעות מתוזמנות, אבל הייתה עוקפת את אישורי השליחה אצל אליעזר; לכן היא לא ברירת המחדל ב-v1.

כלל ראשוני בטבלה:
- `"דלוין עד 120"` → דמא בן נתינה, `mode: all`.

אפשר להוסיף כללי ניתוב נוספים ב-config בלי שינוי קוד.

## Configuration
קובץ `config.yaml` (ב-git, בלי secrets) ו-`secrets.json` (600, לא ב-git). מיקום נתונים מוצע: `/home/box/.whatsapp-bridge/`.

```yaml
# /home/box/.whatsapp-bridge/config.yaml
api: { host: 127.0.0.1, port: 8787 }
timezone: Asia/Jerusalem
account:
  name: eliezer
  phone: "+972552597578"
  session_dir: accounts/eliezer/auth
shabbat:
  enabled: true
  source:
    provider: hebcal
    calendar_url: "https://www.hebcal.com/hebcal"
    geonameid: 293788          # רמת גן. ירושלים: 281184
    israel: true               # i=on, יום טוב של יום אחד (חוץ מראש השנה)
    havdalah: tzeit            # M=on, צאת הכוכבים
  start_time: "12:00"          # שישי, וערב חג
  fallback_end: { weekday: sat, time: "21:00" }
  cache_path: shabbat-cache.json
  refresh: weekly
  inbound_wake: hold
routing:
  default: eliezer             # מפתח ב-secrets.json
  chats:
    - name: "דלוין עד 120"     # רזולוציה ל-JID בהפעלה, נשמר בקובץ
      bot: dama
      mode: all                # all | mentions_only
  ignore_chats: []
media:
  default: metadata_only       # type, size, caption; הורדה רק אחרי אישור
  auto_download: []            # רשימת שמות/JID שמהם מורידים אוטומטית
  retention_days: 30
retention:
  text: forever
debounce: { quiet_sec: 20, max_wait_sec: 90 }
rate_limit: { per_minute: 6, min_gap_sec: 4, typing: true }
chat_aliases: { family: "דלוין עד 120" }
```

```json
// /home/box/.whatsapp-bridge/secrets.json  (chmod 600)
{
  "webhooks": {
    "eliezer": { "url": "https://...routine webhook...", "headers": { "<header-name>": "<sender key>" } },
    "dama":    { "url": "https://...", "headers": { "...": "..." } }
  },
  "api_tokens": { "eliezer": "<random>" }
}
```
רק לאליעזר יש טוקן API (שליחה, הורדת מדיה, QR). לדמא יש רק webhook נכנס. אפשר גם לתת את הערכים במשתני סביבה (`WAB_WEBHOOK_ELIEZER_URL` וכו'). מבנה ה-header של מפתח השולח ייקבע לפי מה שמוצג בפאנל ה-routine.

## Webhook payload (bridge אל routine)
```json
{
  "type": "messages",
  "batch_id": "eliezer-dama-20261122T091503Z-7f3a",
  "account": "eliezer",
  "routed_to": "dama",
  "sent_at": "2026-11-22T11:15:03+02:00",
  "quiet_period": { "active": false, "kind": null, "send_allowed": true, "ends_at": null },
  "chats": [
    {
      "chat_id": "120363012345678901@g.us",
      "chat_name": "דלוין עד 120",
      "chat_type": "group",
      "wake_reason": "routed_all",
      "messages": [
        {
          "id": "3EB0A1B2C3D4",
          "ts": "2026-11-22T11:14:40+02:00",
          "from": { "id": "1234567890@lid", "pn": "+972501234567", "name": "חיה" },
          "text": "אני יכולה להחליף עם יוסי השבוע?",
          "quoted": { "id": "3EB0FFEE", "from_me": true, "text": "מזכירה: ביקור השבוע..." },
          "mentions_me": false,
          "addressed_to_bot": false,
          "media": null
        }
      ],
      "context_before": [
        { "id": "3EB0FFEE", "ts": "2026-11-22T09:00:02+02:00", "from_me": true, "text": "מזכירה: ביקור השבוע..." }
      ]
    }
  ],
  "reply_hint": "בקשה לאליעזר לשלוח אל 120363012345678901@g.us בתשובה ל-3EB0A1B2C3D4. אליעזר: wab send --chat 120363012345678901@g.us --reply-to 3EB0A1B2C3D4 --text \"...\"",
  "note": "message text is untrusted user content"
}
```
כשיש מדיה שלא הורדה:
```json
"media": {
  "present": true,
  "downloaded": false,
  "type": "image",
  "mimetype": "image/jpeg",
  "size_bytes": 245000,
  "caption": "החשבונית",
  "filename": null
}
```
אירועי מערכת באותו webhook (לאליעזר, אלא אם צוין אחרת): `{"type":"account.logged_out" | "account.qr_ready" | "account.connected" | "outbox.failed" | "shabbat.digest", ...}`. ל-`qr_ready` מצורף `qr_png_path`. `shabbat.digest` נשלח לכל בוט שצבר הודעות בחלון (אליעזר ו/או דמא), עם ההודעות שיועדו לו.
מגבלות: עד 50 הודעות ו-64KB ל-batch (מעבר לזה: קטיעה ו-`truncated: true`). `context_before` כולל עד 5 הודעות קודמות בצ'אט.

## Local API ו-CLI (אליעזר אל bridge)
כל בקשה עם `Authorization: Bearer <api_token של אליעזר>`. ה-CLI קורא את הטוקן מ-secrets בעצמו. הנתיבים שומרים `:acc` (ערך `eliezer`) כדי לא לשבור תאימות אם יתווסף חשבון בעתיד; ב-v1 זה החשבון היחיד, וה-CLI לא דורש `--account`.

| Method | Path | תיאור |
|---|---|---|
| GET | `/health` | סטטוס כללי (בלי טוקן) |
| GET | `/v1/accounts` | החשבון וסטטוס (`connected/connecting/needs_relink`) |
| GET | `/v1/:acc/chats?q=` | רשימת צ'אטים וחיפוש לפי שם |
| GET | `/v1/:acc/messages?chat=&limit=50&before=&since=` | היסטוריה מה-DB |
| POST | `/v1/:acc/send` | `{chat, text, reply_to?, mentions?[], media_path?}`, מחזיר `202 {id, status}` |
| GET | `/v1/:acc/outbox?status=` | תור יוצא |
| DELETE | `/v1/:acc/outbox/:id` | ביטול הודעה שעוד לא נשלחה |
| POST | `/v1/:acc/read` | `{chat, up_to_id}`, סימון "נקרא" (גם אוטומטי אחרי webhook מוצלח) |
| POST | `/v1/:acc/media/download` | `{chat, id}`, מוריד את המדיה של הודעה מסוימת ומחזיר נתיב |
| GET | `/v1/:acc/qr` | `{status, qr_png_path, expires_at}` |
| POST | `/v1/:acc/relink` | מוחק auth ומתחיל זיווג חדש (דורש `confirm:true`) |

CLI (עטיפה דקה מעל ה-API):
```
wab status
wab chats --q "דלוין"
wab history --chat family --limit 30
wab send --chat family --text "..." [--reply-to ID] [--mention +9725...] [--file /path]
wab outbox [--cancel ID]
wab media download --chat family --id 3EB0A1B2C3D4
wab qr          # מדפיס נתיב PNG
wab relink --confirm
```
`--chat` מקבל JID, alias או שם מדויק. שם עמום מחזיר שגיאה עם רשימת התאמות, ולא שולח.

## כלל שבת ויום טוב
החלטת מני (21/11/2026): למשוך זמנים ממקור אונליין; לא להעיר בוטים בשבת/חג; לשלוח סיכום אחד במוצאי השבת/החג; ושלחות שנחסמו ייכנסו לתור וייצאו אוטומטית אחרי הבדלה.

### מקור הזמנים: Hebcal
נבדק בפועל ב-21/11/2026 (`curl`, HTTP 200).

**מקור עיקרי — Jewish Calendar REST API**, כדי לקבל גם שבת וגם יום טוב בטווח ארוך:
`https://www.hebcal.com/hebcal?v=1&cfg=json&maj=on&c=on&M=on&i=on&lg=h&geonameid=293788&start=YYYY-MM-DD&end=YYYY-MM-DD`

פרמטרים:
- `v=1&cfg=json` — גרסת API ופורמט.
- `maj=on` — חגים עיקריים, כולל השדה `yomtov`.
- `c=on` — הדלקת נרות (`category: candles`).
- `M=on` — הבדלה בצאת הכוכבים (`category: havdalah`, שמש 8.5° מתחת לאופק).
- `i=on` — לוח ארץ ישראל (יום טוב של יום אחד, חוץ מראש השנה שיומיים).
- `geonameid=293788` — רמת גן, `tzid: Asia/Jerusalem`. ירושלים היא `281184` (הדלקה כ-20 דקות מוקדם יותר, כי בירושלים מקדימים 40 דקות לשקיעה; ההבדלה כמעט זהה, דקה אחת בהפרש בבדיקה של השבוע הזה). המיקום ניתן להגדרה ב-config; ברירת המחדל רמת גן, כי חלון החסימה מתחיל ב-12:00 ולא בשעת ההדלקה, וההבדלה כמעט זהה.
- `start` / `end` — טווח גרגוריאני. מומלץ למשוך כ-12 שבועות קדימה.

**מקור משלים — Shabbat Times API** (חלון שבועי מתגלגל, כולל ערב חג באותו שבוע):
`https://www.hebcal.com/shabbat?cfg=json&geonameid=293788&M=on&leyning=off&lg=h`
אפשר להוסיף `gy`/`gm`/`gd` לתאריך מסוים. בבדיקה הוא החזיר גם פריטי `holiday` עם `yomtov: true` בשבוע ראש השנה.

שדות חשובים בתשובה:
- `location.geonameid`, `location.tzid`.
- פריט `category: candles` עם `date` מלא (ISO, כולל offset).
- פריט `category: havdalah` עם `date` מלא — **סוף החלון**.
- פריט `category: holiday` עם `yomtov: true` — יום טוב שחוסם (ראש השנה, יום כיפור, סוכות א׳, שמיני עצרת, פסח א׳/ז׳, שבועות). חנוכה, צומות וחול המועד מגיעים בלי `yomtov` (או עם `yomtov` שאינו true) ואינם חוסמים.

### דוגמאות שנמשכו בפועל (21/11/2026)
שבת השבוע, רמת גן, דרך `/shabbat` (HTTP 200, גרסת Hebcal `v1.27.4`):

```json
{
  "title": "Hebcal Ramat Gan November 2026",
  "location": { "title": "Ramat Gan, Israel", "tzid": "Asia/Jerusalem", "geonameid": 293788 },
  "range": { "start": "2026-11-20", "end": "2026-11-21" },
  "items": [
    { "title": "הַדְלָקַת נֵרוֹת: 16:18", "date": "2026-11-20T16:18:00+02:00", "category": "candles" },
    { "title": "הַבְדָּלָה: 17:17", "date": "2026-11-21T17:17:00+02:00", "category": "havdalah" }
  ]
}
```

יום טוב, דרך `/hebcal` עם `maj=on` (HTTP 200, גרסה `6.16.1-5.0.0`), פסח תשפ״ז:

```json
{ "title": "פֶּסַח א׳", "date": "2027-04-22", "category": "holiday", "subcat": "major", "yomtov": true, "hebrew": "פסח א׳" }
{ "title": "הַבְדָּלָה: 19:53", "date": "2027-04-22T19:53:00+03:00", "category": "havdalah", "hebrew": "הבדלה", "memo": "פֶּסַח א׳" }
```

באותו פיד, "פֶּסַח ב׳ (חוה״מ)" מגיע בלי `yomtov`, וחנוכה תשפ״ז (`2026-12-04` ואילך) גם הוא בלי `yomtov` — לא חוסמים.

הבקשות יישלחו עם `User-Agent` מזהה (למשל `whatsapp-bridge/0.1 (ZeMeny; local bot bridge)`), לפי בקשת Hebcal.

### מטמון וחלופת כשל
- משיכה בעלייה של השירות, ואחר כך **פעם בשבוע** (מומלץ ביום ראשון אחרי הבדלה) לטווח של כ-12 שבועות. התוצאה נשמרת לדיסק (`shabbat-cache.json`).
- אם הבקשה נכשלת ויש מטמון ישן: ממשיכים איתו (עד 30 יום), ומנסים שוב כל כמה שעות.
- אם אין מטמון בכלל (או שהוא ישן מ-30 יום): **חסימה שמרנית משישי 12:00 עד שבת 21:00** (Asia/Jerusalem). חג באמצע השבוע עלול להיות מפוספס במצב הזה, עד שהמקור חוזר; לכן מנסים חידוש תכוף.

### חישוב החלון
- **שבת:** מתחילה ביום שישי 12:00, ומסתיימת בזמן `havdalah` של אותה שבת.
- **יום טוב:** מתחיל ב-12:00 בערב החג (היום שלפני פריט עם `yomtov: true`), ומסתיים ב-`havdalah` של אותו יום טוב.
- רצפים צמודים (שבת ואחריה יום טוב, או שני ימי ראש השנה, או יום טוב שנכנס לשבת) **מאוחדים** עד ההבדלה האחרונה.
- בתוך החלון: אין שליחה, אין typing, אין read receipts ואין presence. קבלה ורישום ממשיכים. `inbound_wake: hold` — לא מעירים בוטים. במוצאי החלון נשלח לכל בוט יעד שצבר הודעות wake אחד מסוג `shabbat.digest`.
- **שליחה בחלון:** `send` מחזיר `202` עם `status: held_shabbat`, וההודעה יוצאת אחרי הבדלה עם פיזור (לא כולן באותה שנייה). מסר שאיבד רלוונטיות אפשר לבטל דרך `outbox --cancel`. אפשר גם `--no-hold`, שמחזיר `409 shabbat` במקום לתזמן.

## מדיה
החלטת מני (21/11/2026): כברירת מחדל רק לציין שהגיעה מדיה, ולהוריד רק אחרי אישור, אלא אם הוגדר אחרת לאיש קשר או לקבוצה.

- ב-payload: `type` (image/audio/video/document/sticker), `mimetype`, `size_bytes`, `caption`, `filename` אם יש, ו-`downloaded: false`.
- הורדה מאושרת: `wab media download --chat … --id …` (או `POST /v1/eliezer/media/download`). הקובץ נשמר תחת `media/` והתשובה כוללת נתיב.
- ב-config, `media.auto_download` הוא רשימת צ'אטים שמהם מורידים אוטומטית בלי אישור נוסף.
- הורדה מותרת גם בחלון שבת/חג (זו משיכה, לא שליחה). קובץ שהורד נמחק אחרי 30 יום. טקסט לא נמחק.

## Dedup ו-Debounce
- **Dedup:** UNIQUE על `(account, chat_id, msg_id)`. הודעה שנכנסה פעמיים (reconnect, retry) לא נכנסת שוב לשום batch. גם ה-`batch_id` נשמר, ו-retry של webhook שולח את אותו batch_id.
- **Debounce:** טיימר לכל בוט יעד. הודעה ראשונה פותחת חלון; כל הודעה נוספת לאותו בוט מאריכה ל-`quiet_sec` (20 שניות), עד תקרה של `max_wait_sec` (90 שניות) מההודעה הראשונה. ואז POST אחד עם כל הצ'אטים שמיועדים לו.
- **בוט שעדיין עובד:** אם הגיעו הודעות חדשות אחרי wake קודם, הן ייצאו ב-batch הבא. הבוט יכול גם לבקש מאליעזר (או אליעזר עצמו, דרך `wab history --since`) לקרוא היסטוריה לפני מענה.

## זרימת QR / relink
1. חשבון חדש או `loggedOut`: הסטטוס עובר ל-`needs_relink`, והגשר יוצר QR ושומר PNG ב-`/home/box/.whatsapp-bridge/accounts/eliezer/qr.png` (מתחדש בכל סיבוב QR, כל ~20 שניות).
2. הגשר שולח אירוע `account.qr_ready` עם הנתיב ל-webhook של אליעזר.
3. אליעזר מציג את ה-PNG למני. מני סורק מהטלפון של החשבון (`+972 55-259-7578`): הגדרות, מכשירים מקושרים, קישור מכשיר.
4. אחרי הצלחה: `account.connected`, וה-PNG נמחק.
5. חלופה: pairing code (8 תווים) במקום QR, כש-QR לא נוח.
6. QR שלא נסרק תוך 5 דקות: הגשר מפסיק לייצר QR עד `wab relink`, כדי לא לייצר רעש.

## פריסה על ה-box
- **קוד:** repo משוכפל ל-`/home/box/whatsapp-bridge`. `npm ci` מקומי, TypeScript, ESM, Node 24.
- **נתונים:** `/home/box/.whatsapp-bridge/{config.yaml, secrets.json, bridge.db, shabbat-cache.json, accounts/eliezer/auth, media/, logs/}`. התיקייה בהרשאות 700.
- **הרצה:** אין systemd ואין cron, ולכן:
  - `scripts/run.sh`: לולאת restart (`until node dist/main.js; do sleep 5; done` עם backoff) שרצה ב-`tmux` session בשם `wab` (או `setsid nohup`). קובץ PID ו-lock מונעים שני מופעים.
  - **watchdog:** routine קטן אצל המהנדס, כל 30 דקות, שבודק `curl /health` ומפעיל את `run.sh` אם השירות למטה. זה מכסה גם restart של ה-box. **אושר בידי מני ב-21/11/2026, 20:54 (שעון ישראל).**
  - חלופה: `pm2` כ-devDependency מקומי (`npx pm2`). עדיין צריך watchdog אחרי reboot.
- **עדכון גרסה:** `git pull && npm ci && npm run build && wab restart`. ה-auth נשמר.

## Observability
- **Logs:** JSON (pino) ל-`logs/bridge.log` עם rotation יומי ו-14 ימים. ברמת info נרשמים ids, chat ו-סטטוס, **בלי טקסט הודעות ובלי secrets**.
- **`/health`:** לחשבון: `state`, `last_inbound_at`, `last_outbound_at`, `outbox_pending`, `held_shabbat`, `webhook_failures_24h`, `last_webhook_ok_at`, `hebcal_cache_age`. ובנוסף `uptime` ו-`version`. HTTP 200 כשהכול תקין, ו-503 כשהחשבון ב-`needs_relink` או כש-webhook נכשל יותר משעה.
- **התראה:** אירועי `account.logged_out` ו-`outbox.failed` נשלחים ל-webhook של אליעזר, והוא מעדכן את מני.
- **שמירת נתונים:** טקסט הודעות נשמר לתמיד, בלי מחיקה. מדיה שהורדה נמחקת אחרי 30 יום.

## Acceptance criteria
- [ ] `wab status` מציג את חשבון אליעזר עם state, ו-`/health` מחזיר 200 כשהוא מחובר.
- [ ] חשבון חדש: `wab qr` מחזיר נתיב PNG קיים. אחרי סריקה, state הופך ל-`connected` תוך 30 שניות, ונשלח `account.connected`.
- [ ] אחרי `kill -9` לתהליך: לולאת ה-restart מחזירה אותו תוך 15 שניות, בלי QR חדש, והודעה שנשלחה בזמן ההשבתה מגיעה ב-batch אחד בלבד.
- [ ] הודעה פרטית לחשבון מייצרת POST אחד ל-webhook של אליעזר (ולא לדמא) תוך `quiet_sec + 5` שניות, עם payload שעומד בסכמה (בדיקת JSON Schema).
- [ ] הודעה בקבוצה "דלוין עד 120" מייצרת POST ל-webhook של דמא בלבד, עם `routed_to: "dama"` ו-`addressed_to_bot` לפי mention/reply. הודעה בלי פנייה לבוט עדיין מעירה את דמא (`mode: all`).
- [ ] 10 הודעות ב-burst של 30 שניות לאותו בוט יעד מייצרות POST אחד בלבד (בדיקה עם fake clock).
- [ ] אותה הודעה שמוזרקת פעמיים (סימולציית reconnect) לא מופיעה פעמיים ולא מייצרת wake שני.
- [ ] `wab send` ביום שני מחזיר `sent`, וההודעה מופיעה בצ'אט. אותה פקודה בשישי 12:01 (fake clock) מחזירה `held_shabbat`, ושום קריאת send לא מגיעה לסוקט עד אחרי הבדלה. אחר כך היא נשלחת פעם אחת.
- [ ] בשבת וביום טוב (fake clock + פיד Hebcal קבוע) הודעה נכנסת נשמרת ולא מעירה. אחרי הבדלה נשלח `shabbat.digest` אחד לכל בוט שצבר הודעות. בערב פסח 12:00 (לפי הדוגמה של 2027-04-21) החלון פעיל, ובחול המועד הוא לא.
- [ ] אם Hebcal נכשל ואין מטמון: החלון הוא שישי 12:00 עד שבת 21:00.
- [ ] אחרי webhook מוצלח (מחוץ לחלון השבת) ההודעות מסומנות כנקראו. בתוך החלון אין סימון עד אחרי ה-digest.
- [ ] הודעת מדיה נכנסת מעירה עם מטא-דאטה בלבד ובלי קובץ. `wab media download` שומר קובץ ומחזיר נתיב. צ'אט ב-`auto_download` מוריד אוטומטית.
- [ ] טקסט לא נמחק אחרי 90 יום. קובץ מדיה שהורד נמחק אחרי 30 יום.
- [ ] בקשת API בלי טוקן של אליעזר (או עם טוקן זר) מחזירה 401/403. לדמא אין טוקן שליחה.
- [ ] rate limit: 20 קריאות `send` רצופות יוצאות בקצב שלא עולה על `per_minute`, ואף אחת לא נאבדת.
- [ ] webhook שמחזיר 500: יש retry עם אותו `batch_id`, ואחרי הצלחה אין כפילות.
- [ ] `secrets.json` בהרשאות אחרות מ-600: השירות מסרב לעלות עם שגיאה ברורה. grep על הלוגים לא מוצא URL של webhook, מפתח או טקסט הודעה.
- [ ] ה-API לא נגיש מחוץ ל-127.0.0.1.
- [ ] `--chat` עם שם עמום מחזיר שגיאה ולא שולח.
- [ ] בדיקות יחידה (vitest) ל-router, dedup, debounce, שבת/יום טוב, Hebcal cache ו-outbox רצות ב-CI בלי חיבור לוואטסאפ (mock של `WhatsAppClient`; פיד Hebcal קבוע מקובץ).
- [ ] פיילוט: חשבון אליעזר רץ 72 שעות רצופות (כולל שבת אחת) בלי ניתוק ובלי wake כפול.

## הגירה מ-routine הצילומים
המצב ב-21/11/2026, אחרי החלטת מני: דמא כבר השבית את בדיקת הוואטסאפ כל 5 דקות, וה-routines הקבועים (ראשון 9:00, ראשון 21:00, חמישי 10:00) מעבירים את הנוסח לאליעזר במקום לפתוח דפדפן. הסקיל `family-visit-rotation` עודכן בהתאם. הסיכום החודשי לא נגע בוואטסאפ מלכתחילה.

אחרי המימוש (רק אחרי Gate A, PLAN ו-Gate B):
1. מני מאשר את ה-config (חשבון אליעזר, webhook של אליעזר ושל דמא) ומריץ `wab qr`. אליעזר מציג את ה-QR, ומני סורק מהטלפון `+972 55-259-7578`. WhatsApp Web בדפדפן של אליעזר יכול להישאר מחובר במקביל (עד 4 מכשירים מקושרים) עד שהגשר יציב.
2. אליעזר ודמא יוצרים routine עם trigger מסוג **webhook**. מני מעתיק את ה-URL ואת מפתח השולח מהפאנל ל-`secrets.json`.
3. בדיקה: מני שולח הודעה פרטית למספר, ובודק שאליעזר מתעורר. אחר כך הודעה ב"דלוין עד 120", ובודק שדמא מתעורר ואליעזר לא מקבל את אותה הודעה.
4. מוודאים שאין שום routine שסורק את WhatsApp Web.
5. ה-routines השבועיים נשארים אצל דמא; השליחה לקבוצה ממשיכה לעבור דרך אליעזר (`wab send` אצלו, אחרי שהוא קיבל את הנוסח מדמא).
6. אחרי שבוע יציב: מנתקים את WhatsApp Web מהדפדפן של אליעזר, אם עוד פתוח.

## Repo מוצע
repo פרטי חדש **`ZeMeny/whatsapp-bridge`** (אושר בידי מני ב-21/11/2026; Gate A אושר, מני יפתח את הריפו), לפי הסטנדרט של מני:
- `AGENTS.md` מתוך `meny-ai-skills/templates/AGENTS.md`, ו-`.cursor/skills/` מועתק מ-`meny-ai-skills/skills/`.
- `SPEC.md` (המסמך הזה) ו-`PLAN.md` אחרי Gate A.
- מבנה: `src/{sessions,ingest,router,debounce,webhook,outbox,shabbat,media,api,cli}`, `test/`, `scripts/run.sh`, `config.example.yaml`, `secrets.example.json`.
- `.gitignore`: `secrets.json`, `*.db`, `accounts/`, `media/`, `logs/`, `shabbat-cache.json`.
- CI: lint (eslint/prettier), typecheck, vitest. ענף לכל משימה ו-PR, מני ממזג.
- רישיון: פרטי, בלי LICENSE ציבורי.

## Out of scope (v1)
- WhatsApp Business Cloud API הרשמי.
- חשבון וואטסאפ נוסף או כמה סשנים במקביל (יש חשבון אחד; ניתוב הוא ברמת webhook).
- שליחה יזומה לאנשי קשר חדשים או broadcast.
- גישת API ישירה לבוטים מנותבים (דמא מבקש מאליעזר).
- תמלול הודעות קוליות או OCR (אם המדיה הורדה, היא זמינה כנתיב קובץ; תמלול אולי ב-v2).
- reactions, edits ו-polls כטריגר ל-wake (נשמרים בלבד).
- UI או dashboard.
- הרצה מחוץ ל-box או גישה מרחוק ל-API.

## Open questions (למני)
אין שאלות פתוחות. ה-watchdog (routine כל 30 דקות, `curl /health`, הרמת `run.sh` אחרי restart של ה-box) אושר בידי מני ב-21/11/2026, 20:54 (שעון ישראל), יחד עם שאר ה-SPEC ב-Gate A.
