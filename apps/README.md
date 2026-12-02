# Installable app

The mail client is the web app. It is already an installable PWA
(`public/manifest.webmanifest`, `public/sw.js`). Installing it from the browser
is the supported native-shaped app. The shell is cached. Mail is not cached by
the service worker. An offline copy is an encrypted IndexedDB blob opened with
the mailbox passphrase (`src/lib/mail/offline-store.ts`).

## Capacitor

`apps/capacitor` wraps that same origin. It does not ship a second UI.

```sh
cd apps/capacitor
npm install
npx cap add ios
npx cap add android
npx cap sync
```

The web view loads `https://mail.cumuluscloud.app`. Set `server.url` in
`capacitor.config.ts` to a review host if you are not pointing at production.

### AdMob (Capacitor shells)

The native shells show Google AdMob ads without changing the page: an anchored adaptive banner in a slot
under the web view (the slot has no height until an ad loads, so with no consent, no fill or no network the
page fills the screen as before), and an interstitial the web app may ask for:

```js
// Resolves { shown: boolean }. At most one interstitial every 3 minutes. Nothing calls it on its own.
await window.Capacitor?.Plugins?.CumulusAds?.showInterstitial();
```

Consent comes first: Google's User Messaging Platform shows its form where the law requires it, and no ad
is requested until it says ads may be requested.

**The ids in git are Google's official TEST ids.** They only serve test ads. No production AdMob ids exist
in this repo; put real ones in at build time, never in git:

| | Android (`app/build.gradle`) | iOS (Xcode build settings) |
|---|---|---|
| App id (TEST) | `ca-app-pub-3940256099942544~3347511713` | `ca-app-pub-3940256099942544~1458002511` |
| Banner (TEST) | `ca-app-pub-3940256099942544/6300978111` | `ca-app-pub-3940256099942544/2435281174` |
| Interstitial (TEST) | `ca-app-pub-3940256099942544/1033173712` | `ca-app-pub-3940256099942544/4411468910` |
| Production | `./gradlew assembleRelease -PADMOB_APP_ID=… -PADMOB_BANNER_ID=… -PADMOB_INTERSTITIAL_ID=…` (or `~/.gradle/gradle.properties`) | `xcodebuild … ADMOB_APP_ID=… ADMOB_BANNER_ID=… ADMOB_INTERSTITIAL_ID=…` |
| Ads off | `-PADMOB_ENABLED=false` | `ADMOB_ENABLED=NO` |

Android debug builds always use the TEST ids. Google's test units differ per platform, so iOS uses Google's
iOS test units. Code: `android/app/src/main/java/app/cumuluscloud/mail/CumulusAds*.java`,
`ios/App/App/CumulusAds.swift`, `ios/App/App/CumulusBridgeViewController.swift`.

Before a store release with production ids: link the app in the AdMob console, publish an `app-ads.txt` on
the developer website, and fill in the Play data-safety form and the App Store privacy labels for the Google
Mobile Ads SDK.

## Expo

A second wrapper, same rule: the WebView loads the mail origin and does not
restyle it. It is a stub (no `app.json`, no dependencies) and has no AdMob; the Capacitor shells are the
mobile builds.

```sh
cd apps/expo
npm install
npx expo start
```
