// Acting for a person in Magnus: OAuth 2.0 Token Exchange (RFC 8693) at Oathweave.
//
// Studio presents the token the person signed in with (audience `ardentstudio`) and authenticates as
// its own Magnus machine client. Oathweave answers a short-lived token for the audience `magnus` that
// names the person as subject and Studio's client as the actor (`act`), with the permissions the
// person holds now. Magnus verifies that token like any person's and decides by the person's own
// Magnus link and role. Studio never tells Magnus who the person is.
//
// The exchange happens per request: a delegated token is kept only for the PersonToken object of the
// request that asked for it (so never across people, sessions or requests), and only while it is
// comfortably valid. Nothing is stored, logged or returned. Failure is closed: when Oathweave
// refuses, the call that needed the person fails with a DelegationError that says what to do.
import { z } from 'zod';
import type { PersonToken } from '../auth/person-token.js';

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
/** The audience of a token Magnus accepts. */
export const MAGNUS_AUDIENCE = 'magnus';
/** The Magnus permissions worth delegating; Magnus caps them by the person's link role. */
export const MAGNUS_DELEGATED_PERMISSIONS = ['magnus:view', 'magnus:operate', 'magnus:admin'] as const;

/** A delegated token is not reused this close to its end, so it does not expire on its way to Magnus. */
export const DELEGATION_EXPIRY_MARGIN_MS = 10_000;
/** The longest a delegated token is kept, whatever Oathweave says: its policy allows at most fifteen minutes. */
export const DELEGATION_MAX_LIFETIME_MS = 15 * 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export type DelegationFailure =
  /** Oathweave has no token-exchange policy for Studio's Magnus client and the audience magnus (or, for a client registered by hand, no grant). */
  | 'TOKEN_EXCHANGE_NOT_CONFIGURED'
  /** The person holds no Magnus permission, so nothing can be delegated. */
  | 'MAGNUS_ACCESS_REQUIRED'
  /** Oathweave refused the person's token (expired, signed out, or not addressed to Studio). */
  | 'TOKEN_EXCHANGE_REFUSED'
  /** Oathweave could not be reached, refused Studio's client secret, or answered something unusable. */
  | 'TOKEN_EXCHANGE_UNAVAILABLE'
  /** The call needs the person, and this code path has no token of theirs (background work, a custom authenticator). */
  | 'PERSON_TOKEN_REQUIRED';

const STATUS: Readonly<Record<DelegationFailure, 403 | 409 | 503>> = {
  TOKEN_EXCHANGE_NOT_CONFIGURED: 409, MAGNUS_ACCESS_REQUIRED: 403, TOKEN_EXCHANGE_REFUSED: 409, TOKEN_EXCHANGE_UNAVAILABLE: 503, PERSON_TOKEN_REQUIRED: 409,
};

/**
 * Studio could not get a Magnus token for the person. Not a Magnus answer: Magnus was never called.
 * The message is safe to show: it never holds a token, the client secret or a response body.
 */
export class DelegationError extends Error {
  override name = 'DelegationError';
  readonly status: 403 | 409 | 503;
  constructor(readonly code: DelegationFailure, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.status = STATUS[code];
  }
}

export interface PersonTokenExchangeOptions {
  /** The Oathweave token endpoint. https only. */
  tokenUrl: string;
  /** Studio's Magnus machine client: the one Magnus links as the Ardent service, and so the actor of every delegated token. */
  clientId: string;
  clientSecret: string;
  audience?: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Allow an `http:` token URL on a loopback host. For tests only. */
  allowInsecureLoopback?: boolean;
}

const granted = z.object({
  access_token: z.string().min(1).max(16_384),
  token_type: z.string().regex(/^bearer$/i),
  issued_token_type: z.literal(ACCESS_TOKEN_TYPE),
  expires_in: z.number().int().positive().max(86_400),
});
const refused = z.object({ error: z.string().max(100), error_description: z.string().max(1000).optional() });

interface Held { token: Promise<string>; expiresAt: number }

export class PersonTokenExchange {
  private readonly request: typeof fetch;
  private readonly now: () => number;
  private readonly audience: string;
  private readonly timeoutMs: number;
  /** One delegated token per request's PersonToken. The key is the request's own object, so entries end with the request. */
  private readonly held = new WeakMap<PersonToken, Held>();

  /** Throws a TypeError for a token URL that is not https or holds credentials. */
  constructor(private readonly options: PersonTokenExchangeOptions) {
    const url = new URL(options.tokenUrl);
    const loopback = options.allowInsecureLoopback === true && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !loopback) || url.username || url.password || url.hash) throw new TypeError('The token endpoint must be an https URL without credentials');
    this.request = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.audience = options.audience ?? MAGNUS_AUDIENCE;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  /** A Magnus token for this person: the one this request already exchanged while it stays valid, else a new one. */
  token(person: PersonToken): Promise<string> {
    const current = this.held.get(person);
    if (current && this.now() < current.expiresAt - DELEGATION_EXPIRY_MARGIN_MS) return current.token;
    const entry: Held = { token: Promise.resolve(''), expiresAt: Number.POSITIVE_INFINITY };
    entry.token = this.exchange(person).then(result => { entry.expiresAt = result.expiresAt; return result.token; });
    // A failed exchange is not remembered: the next call that needs the person asks again.
    entry.token.catch(() => { if (this.held.get(person) === entry) this.held.delete(person); });
    this.held.set(person, entry);
    return entry.token;
  }

  /** Drop this request's delegated token, for example after Magnus answered 401. */
  forget(person: PersonToken): void {
    this.held.delete(person);
  }

  private async exchange(person: PersonToken): Promise<{ token: string; expiresAt: number }> {
    const startedAt = this.now();
    const form = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
      subject_token: person.reveal(),
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      audience: this.audience,
      scope: MAGNUS_DELEGATED_PERMISSIONS.join(' '),
    });
    let response: Response;
    try {
      response = await this.request(this.options.tokenUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString(),
      });
    } catch (error) {
      throw new DelegationError('TOKEN_EXCHANGE_UNAVAILABLE', 'Oathweave could not be reached to act for you in Magnus. Try again shortly.', { cause: error });
    }
    const body = await readJson(response);
    if (response.ok) {
      const parsed = granted.safeParse(body);
      if (!parsed.success) throw new DelegationError('TOKEN_EXCHANGE_UNAVAILABLE', 'Oathweave answered the exchange with something Studio cannot use.');
      return { token: parsed.data.access_token, expiresAt: startedAt + Math.min(parsed.data.expires_in * 1000, DELEGATION_MAX_LIFETIME_MS) };
    }
    throw this.refusal(response.status, refused.safeParse(body).data);
  }

  /** What an Oathweave refusal means for the person, and for whoever runs this installation. */
  private refusal(status: number, answer: z.infer<typeof refused> | undefined): DelegationError {
    const error = answer?.error.toLowerCase();
    if (error === 'unauthorized_client' || error === 'invalid_target' || error === 'unsupported_grant_type') {
      return new DelegationError('TOKEN_EXCHANGE_NOT_CONFIGURED',
        `Studio cannot act for you in Magnus yet: Oathweave does not let the client ${this.options.clientId} exchange a sign-in for the audience ${this.audience}. `
        + 'An administrator must add that client\'s IAM_TOKEN_EXCHANGE_POLICIES entry and restart Oathweave, on an Oathweave release that lets a client '
        + 'provisioned through IAM_MACHINE_CLIENT_SECRETS exchange tokens once it has that entry; a client registered by hand also needs the token-exchange '
        + 'grant on its record (see the Oathweave guide in the ArdentStudio docs). Nothing was changed.');
    }
    if (error === 'invalid_scope') {
      return new DelegationError('MAGNUS_ACCESS_REQUIRED',
        'Your account holds no Magnus permission, so Studio cannot do this in Magnus for you. Ask an administrator for Magnus access.');
    }
    if (error === 'invalid_request') {
      // Oathweave's own fixed sentences: an expired or signed-out session, or a sign-in that was not addressed to Studio.
      const reason = answer?.error_description?.replace(/[^\x20-\x7e]/g, ' ').slice(0, 200);
      return new DelegationError('TOKEN_EXCHANGE_REFUSED',
        `Oathweave refused to exchange your sign-in for Magnus${reason ? `: ${reason}` : ''}. Sign in again; if it keeps failing, an administrator should check the `
        + `subjectAudiences of the IAM_TOKEN_EXCHANGE_POLICIES entry for ${this.options.clientId}.`);
    }
    return new DelegationError('TOKEN_EXCHANGE_UNAVAILABLE',
      status === 401 || error === 'invalid_client'
        ? 'Oathweave refused Studio\'s own Magnus client, so Studio cannot act for you in Magnus. An administrator should check that client and its secret.'
        : `Oathweave could not complete the exchange for Magnus (HTTP ${status}). Try again shortly.`);
  }
}

/** The response body as JSON, bounded; anything else is undefined. Never throws. */
async function readJson(response: Response): Promise<unknown> {
  try {
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > MAX_RESPONSE_BYTES || !response.body) { await response.body?.cancel().catch(() => undefined); return undefined; }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => undefined); return undefined; }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}
