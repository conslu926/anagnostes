# Google setup (one time, about 15 minutes)

Anagnostes uses your own Google Cloud project so the PC worker and the phone app can share one `Anagnostes` folder in your Google Drive. It asks only for the **`drive.file`** permission: the app can see the files it creates and nothing else in your Drive.

You will create one project with two "clients": a **Desktop** client for the PC worker and a **Web** client for the phone app.

> Do **not** create an `Anagnostes` folder in Drive yourself. The worker creates it on first run; a folder you make by hand is invisible to the app.

## 1. Create the project
1. Open <https://console.cloud.google.com/> and sign in with the Google account whose Drive you want to use.
2. Click the project picker at the top of the page → **New project**.
3. Project name: `Anagnostes` → **Create**. Wait for it to finish, then make sure the picker shows `Anagnostes`.

## 2. Turn on the Google Drive API
1. Menu (☰) → **APIs & Services** → **Library**.
2. Search for `Google Drive API`, open it, click **Enable**.

## 3. Set up the sign-in screen
1. Open **Google Auth Platform**. It is not always in the menu; any of these works:
   - go to <https://console.cloud.google.com/auth/overview> (check the project picker says `Anagnostes`);
   - type `OAuth consent screen` in the console's top search bar;
   - Menu (☰) → **APIs & Services** → **OAuth consent screen** (it now opens Google Auth Platform).

   You should see **Get started**, or a left sidebar with Overview, Branding, Audience, Clients, Data Access. Click **Get started** (or **Branding** → **Get started**).
2. **App information:** App name `Anagnostes`; User support email: your address → **Next**.
3. **Audience:** choose **External** → **Next**.
4. **Contact information:** your address → **Next**.
5. **Finish:** tick "I agree to the Google API Services: User Data Policy" → **Continue** → **Create**.

## 4. Allow only the Drive file permission
1. In Google Auth Platform, open **Data Access** → **Add or remove scopes**.
2. In the filter, type `drive.file` and tick **`.../auth/drive.file`** ("See, edit, create, and delete only the specific Google Drive files you use with this app").
3. **Update** → **Save**.

## 5. Add yourself as a test user (publish later, in Step 6)
Google only lets you publish ("In production") once the Branding page has a homepage URL and a privacy policy URL. Those pages go up with the app on GitHub Pages in Step 6, so for now:
1. Open **Audience** → **Test users** → **Add users**, enter your own Google address → **Save**.
2. Leave the Publishing status on **Testing**.

While in Testing, Google expires the PC worker's sign-in after 7 days; if the worker log says to run `anagnostes auth`, do step 8 again.

**In Step 6:** on **Branding**, fill in Application home page `https://<you>.github.io/<repo>/` and Application privacy policy link `https://<you>.github.io/<repo>/privacy.html`, add `<you>.github.io` under Authorized domains, **Save**; then **Audience** → **Publish app** → **Confirm**. The status becomes **In production** and the 7-day expiry stops. `drive.file` is a non-sensitive permission, so publishing needs no review by Google.

## 6. Create the Desktop client (for the PC worker)
1. Open **Clients** → **Create client**.
2. Application type: **Desktop app**. Name: `Anagnostes worker` → **Create**.
3. In the dialog that appears, click **Download JSON** right away (Google hides the secret afterwards).
4. Save the file as:
   `C:\Users\const\Documents\Anagnostes\secrets\client_secret_desktop.json`
   (create the `secrets` folder if it is missing). This folder is never committed to git. Do not share this file.

## 7. Create the Web client (for the phone app)
1. **Clients** → **Create client**.
2. Application type: **Web application**. Name: `Anagnostes app`.
3. Under **Authorized JavaScript origins** click **Add URI** and enter exactly:
   - `http://localhost:8000`
   (In Step 6 you will add your GitHub Pages address here too, e.g. `https://yourname.github.io`: no path, no trailing slash.)
4. Leave **Authorized redirect URIs** empty → **Create**.
5. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) and send it to Claude in the chat. A web client ID is public by design (it is visible in any web page that uses it), so it is safe to share and to commit. There is no secret for this client.

## 8. Sign the PC worker in (after Claude says the worker is ready)
```powershell
cd C:\Users\const\Documents\Anagnostes
.venv\Scripts\python -m anagnostes auth
```
A browser tab opens: pick your account and allow access. If Google shows "Google hasn't verified this app", click **Advanced** → **Go to Anagnostes**: it is your own project. The tab then says you can close it, and the worker saves its sign-in in `secrets\token.json`.

## Adding things to the Inbox
- From the PC: drop files into the `Anagnostes\Inbox` folder of Google Drive for Desktop (usually `G:\My Drive\Anagnostes\Inbox`).
- From the phone: use the Add button in the Anagnostes app.
- **Not** through drive.google.com or the Google Drive phone app: files added there are invisible to Anagnostes because of the `drive.file` permission.

## If something goes wrong
- **"Access blocked" or "redirect_uri_mismatch" in the app:** the page's address is not in the Web client's Authorized JavaScript origins. Add it exactly (scheme, host, port; no path).
- **The worker log says to run `anagnostes auth`:** the PC sign-in was revoked or unused for 6 months. Run step 8 again.
- **Signing out everywhere:** <https://myaccount.google.com/permissions> → Anagnostes → Remove access.
