/** Server settings, all from environment variables (see deploy/.env.example). */
export interface OidcProviderConfig {
  /** In URLs: /api/auth/oidc/<id>/start */
  id: string;
  /** On the sign-in button. */
  name: string;
  /** e.g. https://accounts.google.com; /.well-known/openid-configuration is read from it. */
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Default "openid email profile". */
  scopes?: string;
}

export interface ServerConfig {
  port: number;
  host: string;
  /** Where people reach the server, e.g. https://apitest.example.com. Used for OIDC redirects and invitation links. */
  publicUrl: string;
  /** postgres://... A real Postgres. Without it, an embedded PGlite database (pgliteDir, or memory). */
  databaseUrl?: string;
  pgliteDir?: string;
  /**
   * Who may create an account. "invite" (default): the first user, and people
   * with an invitation. "open": anyone who can reach the server.
   */
  signup: 'invite' | 'open';
  oidc: OidcProviderConfig[];
  /** Extra URL prefixes an OIDC sign-in may return to (loopback and publicUrl always may). */
  oidcReturnUrls: string[];
  /** Largest request body (a whole collection upload), in bytes. */
  bodyLimit: number;
  sessionDays: number;
  logLevel: string;
  /** smtp(s)://user:pass@host:port for invitation emails. Without it, owners copy the link by hand. */
  smtpUrl?: string;
  /** The sender of those emails, e.g. "apitest <apitest@example.com>". */
  mailFrom?: string;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number(env.PORT ?? 3000);
  const oidc: OidcProviderConfig[] = [];
  if (env.APITEST_OIDC_PROVIDERS) {
    let list: unknown;
    try {
      list = JSON.parse(env.APITEST_OIDC_PROVIDERS);
    } catch {
      throw new Error('APITEST_OIDC_PROVIDERS must be a JSON array of { id, name, issuer, clientId, clientSecret }');
    }
    if (!Array.isArray(list)) throw new Error('APITEST_OIDC_PROVIDERS must be a JSON array');
    for (const p of list as OidcProviderConfig[]) {
      if (!p?.id || !p.issuer || !p.clientId) throw new Error('Each APITEST_OIDC_PROVIDERS entry needs id, issuer and clientId');
      oidc.push({ ...p, name: p.name || p.id });
    }
  }
  // Shortcuts for the two common providers.
  if (env.APITEST_GOOGLE_CLIENT_ID) {
    oidc.push({ id: 'google', name: 'Google', issuer: 'https://accounts.google.com', clientId: env.APITEST_GOOGLE_CLIENT_ID, clientSecret: env.APITEST_GOOGLE_CLIENT_SECRET });
  }
  if (env.APITEST_MICROSOFT_CLIENT_ID) {
    const tenant = env.APITEST_MICROSOFT_TENANT || 'organizations';
    oidc.push({
      id: 'microsoft',
      name: 'Microsoft',
      issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
      clientId: env.APITEST_MICROSOFT_CLIENT_ID,
      clientSecret: env.APITEST_MICROSOFT_CLIENT_SECRET,
    });
  }
  const ids = oidc.map((p) => p.id);
  if (new Set(ids).size !== ids.length) throw new Error(`Two OIDC providers have the same id: ${ids.join(', ')}`);

  const signup = (env.APITEST_SIGNUP ?? 'invite').toLowerCase();
  if (signup !== 'invite' && signup !== 'open') throw new Error('APITEST_SIGNUP must be "invite" or "open"');
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    // RENDER_EXTERNAL_URL: set by Render (deploy/FREE-HOSTING.md), so a free Render service needs no address typed in.
    publicUrl: (env.APITEST_PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    databaseUrl: env.DATABASE_URL || undefined,
    pgliteDir: env.APITEST_PGLITE_DIR || undefined,
    signup,
    oidc,
    oidcReturnUrls: (env.APITEST_OIDC_RETURN_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    bodyLimit: Number(env.APITEST_MAX_UPLOAD_MB ?? 50) * 1024 * 1024,
    sessionDays: Number(env.APITEST_SESSION_DAYS ?? 30),
    logLevel: env.LOG_LEVEL ?? 'info',
    smtpUrl: env.APITEST_SMTP_URL || undefined,
    mailFrom: env.APITEST_MAIL_FROM || undefined,
  };
}
