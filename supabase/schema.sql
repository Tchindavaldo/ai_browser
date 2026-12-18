create table if not exists public.agent_tokens (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  admin boolean not null default false,
  hash text not null unique,
  created_at timestamptz not null default now(),
  last_used timestamptz,
  revoked_at timestamptz
);
create table if not exists public.agent_events (
  id bigint generated always as identity primary key,
  session_id text not null,
  type text not null,
  step int,
  data jsonb,
  created_at timestamptz not null default now()
);
create index if not exists agent_events_session on public.agent_events (session_id, created_at);
create table if not exists public.agent_usage (
  id bigint generated always as identity primary key,
  session_id text not null,
  step int,
  model text,
  tokens_in int,
  tokens_out int,
  cost_usd numeric,
  cost_cfa numeric,
  created_at timestamptz not null default now()
);
create index if not exists agent_usage_created on public.agent_usage (created_at);
create table if not exists public.agent_captures (
  id bigint generated always as identity primary key,
  session_id text,
  path text not null,
  page_url text,
  bytes int,
  created_at timestamptz not null default now()
);
alter table public.agent_tokens enable row level security;
alter table public.agent_events enable row level security;
alter table public.agent_usage enable row level security;
alter table public.agent_captures enable row level security;
insert into storage.buckets (id, name, public) values ('captures', 'captures', false) on conflict (id) do nothing;
grant select, insert, update, delete on public.agent_tokens, public.agent_events, public.agent_usage, public.agent_captures to service_role;
grant usage, select on all sequences in schema public to service_role;
