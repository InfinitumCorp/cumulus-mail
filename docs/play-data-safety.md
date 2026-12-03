# Google Play data safety: Cumulus Mail (`app.cumuluscloud.mail`)

Matches the code in this repo as of 3 December 2026. Change the code, change this file. The app is a
Capacitor shell around `https://mail.cumuluscloud.app`; the page does the work, the shell adds AdMob.

**Data is encrypted in transit** (HTTPS only). **Account deletion**: in the app, Settings, then Delete
(7-day grace period, then deleted for good). Web URL for Play's deletion form: `https://mail.cumuluscloud.app/account/delete`.
Privacy policy URL: `https://mail.cumuluscloud.app/legal/privacy` (a draft until `MAIL_LEGAL_US_REVIEWED=yes`).

| Data type (Play) | Collected | Shared | Purpose | Optional | Source in code |
|---|---|---|---|---|---|
| Email address | yes | no | Account management, app functionality | no | Cumulus ID profile (`src/lib/auth`) |
| User IDs (Cumulus ID) | yes | no | Account management, analytics | no | same; HRVST is keyed to the signed-in person |
| Emails (message content, subjects, addresses) | yes | no | App functionality | no | the mailbox itself; encrypted at rest, never scanned for ads |
| Files and docs, contacts, calendar | yes | no | App functionality | yes | Drive, Contacts, Calendar views |
| App interactions (screen and action names) | yes | no | Analytics | no (see consent note) | Amplitude page views and sessions; HRVST `screen.view`, `app.open`, `mail.send`, `mail.schedule` |
| Crash logs, diagnostics (error hash, web vitals) | yes | no | Analytics | no | HRVST collector; error text only as an 8-hex hash |
| Device or other IDs (advertising ID) | yes | **yes**, with Google | Advertising | yes | AdMob (`play-services-ads`), after the UMP consent form |
| Approximate location | no | | | | AdMob location use is not requested by the app |
| Contacts, photos, microphone, camera, precise location, financial info | no | | | | no permissions declared |

Declared permissions: `INTERNET` only (the AdMob SDK adds `ACCESS_NETWORK_STATE` and the ad-ID permission through its own manifest).
Backup: `allowBackup=false`; nothing is backed up by Android.
Ads: Google AdMob, behind Google's User Messaging Platform consent form (EEA/UK required). **The ad unit and app ids in git are Google's TEST ids.**

## Review gap: HRVST collection has no opt-in

HRVST usage events are always on, with no consent switch (William's standing decision). Play's User Data
policy and App Store 5.1.1/5.1.2 expect disclosure and consent. The code is unchanged. A store build would
need a consent gate in front of `src/lib/hrvst/hrvst-init` (and in front of Amplitude), or William's decision to
ship as is. Both the Android and the iOS shell are affected, as is the web app.
