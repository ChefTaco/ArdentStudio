# Oathweave

ArdentStudio uses Oathweave in two directions: people sign in to it, and it signs in to Magnus and
HiveMem as itself.

## People (resource tokens, audience `ardentstudio`)

Configure the browser issuer with all three HTTPS endpoints:

```
OATHWEAVE_ISSUER=https://identity.example.com
OATHWEAVE_JWKS_URL=https://identity.example.com/.well-known/jwks.json
OATHWEAVE_USERINFO_URL=https://identity.example.com/api/v1/oauth/userinfo
```

A token is accepted only when it is RS256-signed by the JWKS, has exactly this issuer and the
audience `ardentstudio`, lives at most fifteen minutes, is a `USER` actor with a session, and its
session is still active at userinfo (checked online, cached for ten seconds). Token times are
checked without clock skew. Open streams re-check every five seconds and close at token expiry.
Failure is closed: an unreachable JWKS or userinfo also answers `401 UNAUTHENTICATED`, and so does
a JWKS answer that is larger than 256 KiB or is not a key set (Studio stops reading at that size).
The one exception is `GET /audit/export`, which also accepts an Oathweave service
(client_credentials) token for the audience `ardentstudio`; see [Audit export](#audit-export).
Verification uses the suite's shared verifier from `@hivemagnus/hive-common`, and the test suite
runs its Oathweave conformance vectors.

`ARDENT_STUDIO_OATHWEAVE_IDENTITIES_JSON` is a reviewed JSON array of explicit account links:

```json
[
  {"issuer": "https://identity.example.com", "subject": "example-subject", "localUserId": "operator"},
  {"issuer": "https://identity.example.com", "subject": "example-viewer", "localUserId": "viewer",
   "displayName": "Viewer", "permissions": ["ardentstudio:projects:read", "ardentstudio:templates:read"]}
]
```

- Every link's `issuer` must equal `OATHWEAVE_ISSUER`; links are unique per issuer and subject.
- `localUserId` is the Studio user recorded on records and audit rows. It may not be `system` or
  start with `service:`.
- `permissions` is an optional ceiling. The token's permissions grant only within it; without it,
  any Studio permission the token carries applies. Roles and email addresses never grant a permission.
  The token's Oathweave roles are read only for project membership, when a project owner lists a role
  (see [API.md](API.md#project-membership)); by default no project does.
- Unlinked subjects are refused with `403 NO_ACCOUNT_LINK`.

Permissions: `ardentstudio:projects:read`, `ardentstudio:projects:write`,
`ardentstudio:templates:read`, `ardentstudio:templates:write`, `ardentstudio:review:write`,
`ardentstudio:agents:admin`, `ardentstudio:audit:read`. Give HiveXUI a browser client (for example `hivexui-ardentstudio`)
whose policy can request them for the audience `ardentstudio`.

## ArdentStudio's service identity (client_credentials)

Oathweave binds each machine client to one audience, so ArdentStudio uses two:

| Client (example) | Audience | Used for |
|---|---|---|
| `ardentstudio-magnus` | `magnus` | Every agent read and action through the Magnus control API |
| `ardentstudio-hivemem` | `hivemem` | Project workspaces and knowledge source sync |

Declare them in Oathweave's `IAM_MACHINE_CLIENT_POLICIES` with their audience and permissions, and
give ArdentStudio their secrets (`ARDENT_STUDIO_MAGNUS_CLIENT_SECRET`,
`ARDENT_STUDIO_HIVEMEM_CLIENT_SECRET`) and the token endpoint
(`ARDENT_STUDIO_OATHWEAVE_TOKEN_URL`, HTTPS only: the client secret is sent to it). ArdentStudio fetches a
short-lived token on first use and replaces it before it expires; nothing renews it by hand. When Magnus or
HiveMem answers 401, Studio drops the cached token and retries once with a new one.

- **Magnus** links the client to a Magnus service user that may use the Studio routes. With its own
  token Studio has that service user's reach and nothing more: it lists agents, runs and follows
  team turns, reads tasks and artifacts. For work a person asked for, it presents that person's own
  token instead ([token exchange](#acting-for-a-person-in-magnus-token-exchange), below), and Magnus
  records both in its audit. New Agent, reading an agent's configuration and the agent changes
  Apply makes (`identity-save`, `skill-set`, `config-save`) run only when that person is a Magnus
  ADMIN; `config-save` may change only Magnus's allowed settings (backend, model settings, enabled
  skills, artifact size). The service identity cannot restart a profile.
- **HiveMem** links the client in `HIVEMEM_OATHWEAVE_SERVICES_JSON` with the issuer that signs
  client-credentials tokens, a `localId`, and the scopes `workspaces:write` and `memories:write`.

## Acting for a person in Magnus (token exchange)

ArdentStudio never tells Magnus who a person is. When a signed-in person changes an agent, runs a
preview, records a development note, starts or cancels a study or creates an agent, Studio trades
the token that person's request arrived with for one addressed to Magnus, at Oathweave's token
endpoint (OAuth 2.0 Token Exchange, RFC 8693; [which Oathweave release it needs](#oathweave-configuration)
depends on how the client was registered):

| Form field | Value |
|---|---|
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `client_id`, `client_secret` | the Magnus machine client (`ARDENT_STUDIO_MAGNUS_CLIENT_ID`, `…_SECRET`) |
| `subject_token`, `subject_token_type` | the person's token (audience `ardentstudio`), `…:token-type:access_token` |
| `audience` | `magnus` |
| `scope` | `magnus:view magnus:operate magnus:admin` |

Oathweave answers a short-lived token that names the person as its subject and Studio's Magnus
client as the actor (`act`), with the Magnus permissions the person holds at that moment. Studio
sends it to Magnus as the bearer token of that request. Magnus verifies it like any person's token,
checks that the actor is the client it links as the Ardent service, and decides by the person's own
Magnus link and role. Studio sends no `x-acting-subject` header; the Magnus release that accepts
exchanged tokens no longer reads it.

- **Per request.** The exchange runs once for a request that needs it, and its result is used only
  for that request's calls and only while it is valid (it is dropped ten seconds before its end).
  It is never kept for another request, another person or background work, and never stored or logged.
- **Reads stay Studio's own.** Listing agents, reading status, tasks, artifacts and identity use the
  service token, so a person without Magnus access still sees the agents. Reading an agent's
  configuration carries the person, because Magnus answers it only for an ADMIN.
- **Background work has no person.** The conductor, the artifact importer and the operation relay
  run after the request has ended, with the service token: they submit and follow team turns, decide
  recoveries, cancel and pause tasks, and read. They never do anything Magnus reserves for a person.
- **A person needs Magnus access.** The link in Magnus and a Magnus permission in Oathweave
  (`magnus:admin` for the ADMIN actions, any of the three otherwise), as when they open Magnus
  themselves.

### Oathweave configuration

The Magnus machine client needs an entry under its ID in Oathweave's
`IAM_TOKEN_EXCHANGE_POLICIES`:

```json
{"ardentstudio-magnus": {
  "subjectAudiences": ["ardentstudio"],
  "audiences": {"magnus": {"permissions": ["magnus:view", "magnus:operate", "magnus:admin"], "lifetimeSeconds": 120}}
}}
```

`subjectAudiences` is the audience of the tokens people present to Studio; `audiences.magnus.permissions`
is the most a delegated token may carry (never add `magnus:terminal`); `lifetimeSeconds` may be 30 to
900. Restart Oathweave after changing it.

What else the client needs for the token-exchange grant
(`urn:ietf:params:oauth:grant-type:token-exchange`) depends on how it was registered:

- **Provisioned through `IAM_MACHINE_CLIENT_SECRETS`** (as the Hive suite does): the policy entry
  is all there is to do. From the Oathweave release after 2.9.3, Oathweave exchanges for such a
  client while the entry exists, and stops at the first start without it; the client's stored
  record stays a `client_credentials` client. Oathweave 2.9.3 and earlier cannot exchange for such
  a client at all (do not add the grant to its record by hand: those releases then refuse to
  start), so upgrade Oathweave first.
- **Registered by hand** (the Oathweave console or its client API): also put the grant in the
  client's grant types. Any Oathweave from 2.5.0 exchanges for it.

**Upgrade Magnus first**, to the release that accepts exchanged tokens on its Ardent bridge only: an
earlier Magnus would take an exchanged token for the person's own sign-in on every route.

### When the exchange fails

Studio fails closed: the request answers one of these codes and nothing is sent to Magnus for the
person. It never falls back to its service token.

| Code | Status | Meaning | What to do |
|---|---|---|---|
| `TOKEN_EXCHANGE_NOT_CONFIGURED` | 409 | Oathweave has no policy for the client and the audience `magnus`, the client lacks the grant (`unauthorized_client`, `invalid_target`), or Oathweave predates token exchange | An administrator adds the policy entry and restarts Oathweave, on a release that can exchange for the client ([above](#oathweave-configuration)); a client registered by hand also gets the grant |
| `MAGNUS_ACCESS_REQUIRED` | 403 | The person holds no Magnus permission (`invalid_scope`) | Grant the person Magnus access in Oathweave |
| `TOKEN_EXCHANGE_REFUSED` | 409 | Oathweave refused the person's token (`invalid_request`): the session ended, or the policy's `subjectAudiences` does not name `ardentstudio` | Sign in again; otherwise check `subjectAudiences` |
| `TOKEN_EXCHANGE_UNAVAILABLE` | 503 | Oathweave was unreachable, or refused Studio's own client | Retry; check the client and its secret |

Until the policy exists, everything Studio does with its own token keeps working (projects, team
turns, reviews, reads); the actions listed at the top of this section answer
`TOKEN_EXCHANGE_NOT_CONFIGURED`.

## Audit export

`GET /api/ardentstudio/v1/audit/export?after=<cursor>&limit=<n>` serves Studio's append-only audit
log as suite `HiveAuditRecord` v1 records, oldest first, for a collector such as Cindertrace. It
accepts:

- an Oathweave service (client_credentials) token for the audience `ardentstudio` whose
  permissions include `ardentstudio:audit:read`. No account link is needed. A service token
  carries no other Studio permission and is refused (`401`) on every other route.
- a linked person whose token grants `ardentstudio:audit:read` or `ardentstudio:agents:admin`.

Oathweave signs client-credentials tokens with its native issuer (its `JWT_ISSUER`, a name such
as `hive-iam`, not a URL) unless the client's policy selects the browser issuer. List those native
issuer ids in the optional comma-separated `OATHWEAVE_NATIVE_ISSUERS`; they are verified with the
same JWKS. A native issuer is accepted for service tokens only, and so only on this route, never
for people.

Everyone else gets `403`; a request without a token gets `401`. Declare the collector's client in
`IAM_MACHINE_CLIENT_POLICIES` with the audience `ardentstudio` and the permission
`ardentstudio:audit:read`.
