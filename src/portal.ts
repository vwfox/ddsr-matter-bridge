/**
 * The portal (github.com/maho7791/portal) as the home of the bridge. Its DDSR broker wants a bearer
 * token of the application's own client (scope ddsr-broker), and the devices of other
 * applications are called through the portal's gateway, which wants a token for that application:
 * the audience its implementations name (BearerTokenScheme of the REST flavor), fetched with
 * scope=<audience>. The portal issues it only when the bridge's client holds a role of that
 * application (ADR-0016, "Ein Token je Ziel"), e.g. victron-reader for Victron.
 *
 * Environment (the package sets them from what the portal hands the installation):
 *   DDSR_TOKEN_URI     token endpoint of the portal's sign-in        (${identity.token})
 *   DDSR_CLIENT_ID     the application's own client                  (${pod})
 *   DDSR_SECRET_FILE   file with its secret (default /run/secrets/ddsr_client_secret)
 *   DDSR_SECRET        the secret itself, instead of the file (development)
 *
 * Without DDSR_TOKEN_URI nothing changes: plain fetch, as at a broker without sign-in.
 */
import { readFileSync } from 'node:fs';
import type { DdsrDevice } from './catalog.ts';

export const BROKER_SCOPE = 'ddsr-broker';

export interface PortalAccess {
  tokenUri: string;
  clientId: string;
  secret: string;
}

/** The access from the environment; undefined without a token endpoint (a broker without sign-in). */
export function portalFromEnv(env: NodeJS.ProcessEnv = process.env): PortalAccess | undefined {
  if (!env.DDSR_TOKEN_URI) return undefined;
  let secret = env.DDSR_SECRET;
  if (!secret) {
    const file = env.DDSR_SECRET_FILE || '/run/secrets/ddsr_client_secret';
    try {
      secret = readFileSync(file, 'utf8').trim();
    } catch (e) {
      throw new Error(`DDSR_TOKEN_URI is set, but there is no secret in ${file}: ${(e as Error).message}`);
    }
  }
  if (!env.DDSR_CLIENT_ID) throw new Error('DDSR_TOKEN_URI is set, but DDSR_CLIENT_ID is not');
  return { tokenUri: env.DDSR_TOKEN_URI, clientId: env.DDSR_CLIENT_ID, secret };
}

/** Client-credentials tokens, one per scope, fetched when needed and renewed before they run out. */
export class Bearer {
  private readonly tokens = new Map<string, { value: string; until: number }>();
  private readonly access: PortalAccess;
  private readonly fetcher: typeof fetch;

  constructor(access: PortalAccess, fetcher: typeof fetch = (...a) => fetch(...a)) {
    this.access = access;
    this.fetcher = fetcher;
  }

  async header(scope: string = BROKER_SCOPE): Promise<Record<string, string>> {
    let token = this.tokens.get(scope);
    if (!token || token.until < Date.now()) {
      const a = this.access;
      const basic = Buffer.from(`${encodeURIComponent(a.clientId)}:${encodeURIComponent(a.secret)}`).toString('base64');
      const r = await this.fetcher(a.tokenUri, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${basic}` },
        body: `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
      });
      if (!r.ok) throw new Error(`token for ${scope}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      const t = (await r.json()) as { access_token: string; expires_in?: number };
      token = { value: t.access_token, until: Date.now() + Math.max(10, (t.expires_in ?? 60) - 30) * 1000 };
      this.tokens.set(scope, token);
    }
    return { authorization: `Bearer ${token.value}` };
  }

  invalidate(scope: string): void {
    this.tokens.delete(scope);
  }
}

/**
 * A fetch for the bridge in the portal: calls to the broker carry the broker's token, calls to an
 * operation whose implementation names an audience carry a token for it; anything else goes
 * without. A 401 fetches a new token once and tries again.
 */
export class PortalFetch {
  /** Operation URLs (host + basePath + path) and the audience their implementation names. */
  private readonly audiences = new Map<string, string>();
  readonly fetch: typeof fetch;
  private readonly broker: string;
  private readonly bearer: Bearer;
  private readonly base: typeof fetch;

  constructor(broker: string, bearer: Bearer, base: typeof fetch = (...a) => fetch(...a)) {
    this.broker = broker;
    this.bearer = bearer;
    this.base = base;
    this.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => this.call(String(input instanceof Request ? input.url : input), init)) as typeof fetch;
  }

  /** Learns the audiences of the operations in a catalog read. */
  learn(devices: DdsrDevice[]): void {
    for (const d of devices) for (const op of d.operations) if (op.audience) this.audiences.set(op.url, op.audience);
  }

  /** The scope of a call, or undefined for one without a token. */
  scopeOf(url: string): string | undefined {
    if (url.startsWith(this.broker.replace(/\/+$/, ''))) return BROKER_SCOPE;
    const bare = url.split('?')[0];
    return this.audiences.get(bare) ?? this.audiences.get(url);
  }

  private async call(url: string, init: RequestInit): Promise<Response> {
    const scope = this.scopeOf(url);
    if (!scope) return this.base(url, init);
    const send = async () => this.base(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(await this.bearer.header(scope)) } });
    const first = await send();
    if (first.status !== 401) return first;
    this.bearer.invalidate(scope);
    return send();
  }
}
