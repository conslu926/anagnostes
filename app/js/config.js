// App configuration. The lead fills in the client id after the Google Cloud setup
// (docs/google-setup.md). A Web OAuth client id is public by design (it is sent to Google in
// every sign-in URL); it is not a secret, so it may be committed. Never put a client SECRET here.
//
// Empty: the app runs against the local test library (no Google sign-in).

/** OAuth 2.0 Web client id, e.g. "1234-abc.apps.googleusercontent.com". */
export const GOOGLE_CLIENT_ID = '932944182393-eqp5rrfs7pp7fk7latohjpkcp160p6t2.apps.googleusercontent.com';

/** Shown in Settings; bump with notable releases. */
export const APP_VERSION = '0.5.0';

/**
 * Voice versions (ARCHITECTURE §2.1, §2.3, §2.4, §2.6): an item in several voices. Off until the
 * PC worker understands them: with false the app shows no voice-version UI (Voices sheet, "Add a
 * voice", the player's voice label, the tile "2 voices" mark), never writes `Inbox/*.voice.json`,
 * never sends `variant` in a reconvert request, and neither lists nor syncs `voices/` folders.
 */
export const VOICE_VERSIONS = false;
