/**
 * Database schema, one entry per migration. Never edit an entry that has
 * shipped: add a new one. Statements are separated by ";" at the end of a line.
 */
export const MIGRATIONS: string[] = [
  `
create table users (
  id uuid primary key,
  email text not null,
  name text not null default '',
  -- scrypt hash; null for accounts that only sign in with OIDC
  password_hash text,
  created_at timestamptz not null default now()
);
create unique index users_email on users (lower(email));

-- OIDC accounts (Google, Microsoft, any OpenID Connect provider) linked to a user
create table user_identities (
  provider text not null,
  subject text not null,
  user_id uuid not null references users(id) on delete cascade,
  email text,
  created_at timestamptz not null default now(),
  primary key (provider, subject)
);

-- Sign-in sessions. Only a SHA-256 of the bearer token is stored.
create table sessions (
  token_hash text primary key,
  user_id uuid not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_used_at timestamptz not null default now()
);
create index sessions_user on sessions (user_id);

-- OIDC sign-ins in progress (state, nonce, PKCE verifier), and one-time codes that finish them
create table oidc_states (
  state_hash text primary key,
  provider text not null,
  nonce text not null,
  verifier text not null,
  return_to text not null,
  expires_at timestamptz not null
);
create table oidc_logins (
  code_hash text primary key,
  user_id uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null
);

create table workspaces (
  id uuid primary key,
  name text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table memberships (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index memberships_user on memberships (user_id);

create table invitations (
  id uuid primary key,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  email text not null,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  token_hash text not null unique,
  invited_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by uuid references users(id) on delete set null
);
create index invitations_workspace on invitations (workspace_id);

-- A collection in a workspace. Its id is the id in collection.yaml.
-- version goes up by one with every change; items record the version that last changed them.
create table collections (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  id uuid not null,
  name text not null,
  version integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references users(id) on delete set null,
  primary key (workspace_id, id)
);

-- One row per collection item (collection, folder, request, environment, example, file),
-- keyed by its id, with an explicit parent and sort order. Deleted items stay as
-- tombstones (deleted_at) so clients can catch up with "changes since version N".
create table items (
  workspace_id uuid not null,
  collection_id uuid not null,
  id uuid not null,
  kind text not null check (kind in ('collection', 'folder', 'request', 'environment', 'example', 'file')),
  parent_id uuid,
  sort double precision not null,
  name text not null,
  file_name text not null,
  -- json, not jsonb: jsonb reorders object keys, which would reorder JSON request bodies
  data json not null,
  version integer not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references users(id) on delete set null,
  deleted_at timestamptz,
  primary key (workspace_id, collection_id, id),
  foreign key (workspace_id, collection_id) references collections (workspace_id, id) on delete cascade
);
create index items_parent on items (workspace_id, collection_id, parent_id);
create index items_version on items (workspace_id, collection_id, version)
`,
  // M11a: app sign-in through the browser, finished by polling (no listener in the app).
  // The app holds the poll token; the browser only ever sees the provider's URL and state.
  `
create table oidc_polls (
  poll_hash text primary key,
  user_id uuid references users(id) on delete cascade,
  error text,
  expires_at timestamptz not null
);
alter table oidc_states add column poll_hash text
`,
  // Postman-style sharing: every account has a personal workspace ("My Workspace", only its owner),
  // and an account whose email is proven (verified by the sign-in provider, or an invitation sent to it
  // was used) is added to workspaces straight away instead of getting a link.
  `
alter table workspaces add column personal_of uuid references users(id) on delete cascade;
create unique index workspaces_personal on workspaces (personal_of);
alter table users add column email_verified boolean not null default false;
update users set email_verified = true where exists (select 1 from invitations i where i.accepted_by = users.id and lower(i.email) = lower(users.email))
`,
  // M12: team runs. A run summary per row (no bodies, no headers: see core sync/runs.ts), the last 200 per collection.
  `
create table runs (
  id uuid primary key,
  workspace_id uuid not null,
  collection_id uuid not null,
  user_id uuid references users(id) on delete set null,
  user_name text not null,
  created_at timestamptz not null default now(),
  run json not null,
  foreign key (workspace_id, collection_id) references collections (workspace_id, id) on delete cascade
);
create index runs_collection on runs (workspace_id, collection_id, created_at desc)
`,
];
