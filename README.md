# Private Community — Android App & Firebase Backend

Invite-only, single-Super-Admin private messaging and community application built with **Kotlin**, **Jetpack Compose (Material 3)**, **MVVM + Clean Architecture**, and **Firebase**.

- **App Name:** Private Community
- **Android Application ID:** `com.aistudio.privatecommunity.k9m4vx` (`namespace = "com.example"`)
- **Single Verified Super Admin:** `arifrakibexchangemarket@gmail.com` (no additional admins or moderators)
- **Languages:** English (default) & Bengali (`res/values-bn/strings.xml`) with reactive in-app switching
- **Theme:** Nocturnal Emerald & Warm Alabaster + Burnished Gold Super Admin accent (Light / Dark / System)

---

## Included Project Structure

- `app/src/main/java/com/example/` — All Kotlin source code (Jetpack Compose UI, ViewModels, repositories, localization, theming, navigation, FCM service, Storage uploader)
- `app/src/main/res/` — Adaptive launcher icons (`mdpi`–`xxxhdpi`), onboarding illustrations, bundled Google Fonts (`outfit.ttf`, `plus_jakarta_sans.ttf`, `jetbrains_mono.ttf`), English & Bengali string resources, `firebase_applet_config.xml`
- `app/src/main/AndroidManifest.xml` — Permissions (`INTERNET`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS`) and `PrivateCommunityMessagingService` registration
- `app/src/test/java/com/example/` — JVM unit tests (`Phase2ValidationAndModelTest`, `Phase3MessagingModelTest`, `ExampleUnitTest`)
- `app/google-services.json` — Firebase Android client configuration (project `gen-lang-client-0271952611`)
- `build.gradle.kts`, `app/build.gradle.kts`, `settings.gradle.kts`, `gradle/libs.versions.toml` — Gradle Kotlin DSL & Version Catalog
- `firebase.json` — Links the named Firestore database, rules, indexes, Storage rules, and Cloud Functions
- `firebase-blueprint.json` — Firestore data model blueprint
- `firestore.rules` — Deployed default-deny Firestore Security Rules
- `firestore.indexes.json` — Firestore composite indexes (`users`, `chats`, `reports`)
- `firestore.test.js` — Node.js Firestore emulator security & real-time messaging test suite (21 tests)
- `storage.rules` — Firebase Storage security rules (25 MB limit, MIME allowlist, `senderUid` metadata verification)
- `firebase/functions/` — Cloud Functions (TypeScript, Node 20) for Custom Claims (`initializeSuperAdmin`, `setMemberStatus`, `syncMemberStatusClaims`) and background FCM push notifications (`sendChatMessageNotification`, `notifySuperAdminOnNewRegistration`)

---

## Current Feature Status

### Implemented & Live (Firestore + Auth)
- **Phase 1:** Branding, adaptive launcher icon, splash screen, onboarding, Light/Dark/System themes, English/Bengali localization, DataStore preferences.
- **Phase 2:** Google Sign-In via Jetpack `CredentialManager`, atomic unique case-insensitive `@username` registration (`users/{uid}` + `username_registry/{usernameLower}`), reserved Super Admin impersonation blocking, PII email isolation (`users/{uid}/private/account`), single Super Admin dashboard (approve, reject, appeal, suspend, reactivate, ban, unban, permanent `REMOVE_MEMBER`, immutable `admin_logs`), `registrationOpen` gate, real-time `maintenanceMode` gate, member self-delete.
- **Phase 3 (Live Firestore):** Real-time 1-to-1 private messaging, approved member directory with `@username` search, group creation & group messaging (with add/remove member & leave group), reply / edit / delete-for-everyone / forward, online status & `lastSeenAt` lifecycle tracking, live typing indicators, server-enforced delivery & read receipts, live unread count badges + `ALL` / `UNREAD` / `PINNED` / `ARCHIVED` filters, mutual block enforcement in direct chats, and private member reports moderated in the Super Admin **Reports** tab.

### Implemented on Disk — Requires Manual Firebase Console / CLI Setup
- **Firebase Storage media uploads** (images, videos, documents up to 25 MB, inline Coil previews, progress bar, cancel, `DownloadManager` downloads).
- **FCM background push notifications** (`FcmTokenManager`, `PrivateCommunityMessagingService`, and Cloud Functions triggers).
- **Firestore composite indexes** (`firestore.indexes.json` — note: current in-app queries are single-field index safe and already work without them).
- **Firebase App Check** (Play Integrity).

---

## Firebase Resource Identifiers

- **Firebase Project ID:** `gen-lang-client-0271952611`
- **Firestore Named Database ID:** `ai-studio-android-privatec-41e5e542-d2e5-4e5c-9691-dfbf2851a9e1`
- **Firebase Storage Bucket:** `gen-lang-client-0271952611.firebasestorage.app`
- **Fixed Community ID:** `primary_private_community`

---

## Opening & Building in Android Studio

1. Unzip the exported archive and open the root folder in **Android Studio** (Ladybug / Meerkat or newer with JDK 17+).
2. Let Gradle sync using the included `gradle/libs.versions.toml`.
3. Do **not** remove the existing `signingConfigs` in `app/build.gradle.kts` if you plan to re-import into AI Studio.
4. Build a debug APK:
   ```bash
   ./gradlew :app:assembleDebug
   ```
   Output APK: `app/build/outputs/apk/debug/app-debug.apk`
5. Run JVM unit tests:
   ```bash
   ./gradlew :app:testDebugUnitTest --tests "com.example.Phase2ValidationAndModelTest" --tests "com.example.Phase3MessagingModelTest" --tests "com.example.ExampleUnitTest"
   ```

> **Note for Release APKs:** When signing with your own release keystore, add your release SHA-1 and SHA-256 fingerprints in **Firebase Console → Project Settings → Your apps → Android app**, then replace `app/google-services.json`.

---

## Manual Firebase Console & CLI Deployment Steps

Run these from the project root on your local machine (signed in as `arifrakibexchangemarket@gmail.com`):

### 1. Authenticate Firebase CLI
```bash
npm install -g firebase-tools
firebase login
firebase use gen-lang-client-0271952611
```

### 2. Enable Firebase Storage
- Open **Firebase Console → `gen-lang-client-0271952611` → Storage → Get started**.
- Confirm the bucket is `gen-lang-client-0271952611.firebasestorage.app`.

### 3. Deploy Firestore Indexes & Storage Rules
```bash
firebase deploy --only firestore:indexes,storage
```
*(Optional: to re-deploy Firestore rules later, run `firebase deploy --only firestore:rules`.)*

### 4. Upgrade to Blaze Plan & Deploy Cloud Functions (Custom Claims + FCM Push)
1. Upgrade project `gen-lang-client-0271952611` to the **Blaze** (pay-as-you-go) plan in Firebase Console.
2. Create `firebase/functions/.env` locally (never commit secrets):
   ```bash
   echo "SUPER_ADMIN_EMAIL=arifrakibexchangemarket@gmail.com" > firebase/functions/.env
   ```
3. Install dependencies and deploy:
   ```bash
   npm --prefix firebase/functions install
   firebase deploy --only functions
   ```
4. Once `syncMemberStatusClaims` is live, newly approved members automatically receive the `status: "APPROVED"` Custom Claim checked by `storage.rules`. For any already-approved member, re-save their status once and have them reopen the app to refresh their ID token.

### 5. Enable Firebase App Check (Recommended)
- Open **Firebase Console → App Check** and register `com.aistudio.privatecommunity.k9m4vx` with **Play Integrity** (and debug tokens for local development).

---

## Running Local Firestore Security Rules Tests

Requires Node.js 20+ and Java (for the Firebase Emulator):

```bash
firebase emulators:start --only firestore --project demo-no-project
# In another terminal:
FIRESTORE_EMULATOR_HOST="127.0.0.1:8085" node --test firestore.test.js
```
