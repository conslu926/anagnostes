// App configuration. The lead fills in the client id after the Google Cloud setup
// (docs/google-setup.md). A Web OAuth client id is public by design (it is sent to Google in
// every sign-in URL); it is not a secret, so it may be committed. Never put a client SECRET here.
//
// Empty: the app runs against the local test library (no Google sign-in).

/** OAuth 2.0 Web client id, e.g. "1234-abc.apps.googleusercontent.com". */
export const GOOGLE_CLIENT_ID = '';

/** Shown in Settings; bump with notable releases. */
export const APP_VERSION = '0.5.0';
