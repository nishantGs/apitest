import { BrowserWindow, session } from 'electron';
import {
  authorizationUrl,
  codeFromRedirect,
  exchangeAuthorizationCode,
  pkcePair,
  randomState,
  type NetworkOptions,
  type OAuth2Auth,
  type OAuth2Token,
} from '@apitest/core';

/**
 * OAuth 2.0 authorization code sign-in: opens the provider's sign-in page in
 * a window, catches the redirect to the redirect URL before it loads (so it
 * need not exist), and exchanges the code (with PKCE) for tokens.
 * The window uses its own in-memory session: no cookies shared with the app.
 */
export function signIn(auth: OAuth2Auth, parent: BrowserWindow | undefined, network: NetworkOptions): Promise<OAuth2Token> {
  const usePkce = auth.pkce !== false;
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const url = authorizationUrl(auth, state, usePkce ? challenge : undefined);
  const redirect = auth.redirectUri!;
  const ses = session.fromPartition(`oauth-signin-${state}`);

  return new Promise<OAuth2Token>((resolve, reject) => {
    let done = false;
    const win = new BrowserWindow({
      parent,
      modal: !!parent,
      width: 520,
      height: 720,
      title: 'Sign in',
      autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });

    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      ses.webRequest.onBeforeRequest(null);
      fn();
      if (!win.isDestroyed()) win.close();
    };

    // Catch the redirect URL whatever way the page reaches it (redirect, link, form, script).
    ses.webRequest.onBeforeRequest((details, callback) => {
      if (!details.url.startsWith(redirect)) return callback({});
      callback({ cancel: true });
      finish(() => {
        try {
          const code = codeFromRedirect(details.url, state);
          exchangeAuthorizationCode(auth, code, usePkce ? verifier : undefined, { network }).then(resolve, reject);
        } catch (err) {
          reject(err);
        }
      });
    });
    win.on('closed', () => finish(() => reject(new Error('Sign-in was cancelled (the window was closed)'))));
    win.loadURL(url).catch((err: Error) => {
      // A load aborted by our own cancel is expected; anything else is a real failure.
      if (!done) finish(() => reject(new Error(`Could not open the sign-in page: ${err.message}`)));
    });
  });
}
