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
create table if not exists public.agent_requests (
  id uuid primary key,
  session_id text not null,
  objective text,
  source text,
  task_ref text,
  service text,
  status text not null default 'running',
  success boolean,
  result text,
  steps int,
  tokens_in int,
  tokens_out int,
  cost_usd numeric,
  cost_cfa numeric,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create index if not exists agent_requests_started on public.agent_requests (started_at);
alter table public.agent_events add column if not exists request_id uuid;
alter table public.agent_usage add column if not exists request_id uuid;
alter table public.agent_captures add column if not exists request_id uuid;
alter table public.agent_captures add column if not exists step int;
alter table public.agent_captures add column if not exists kind text;
create index if not exists agent_events_request on public.agent_events (request_id, id);
create index if not exists agent_usage_request on public.agent_usage (request_id, step);
create index if not exists agent_captures_request on public.agent_captures (request_id, step);
alter table public.agent_requests enable row level security;
grant select, insert, update, delete on public.agent_requests to service_role;

-- Statistiques
create or replace view public.agent_step_stats as
select u.request_id, u.step, max(u.model) model, sum(u.tokens_in) tokens_in, sum(u.tokens_out) tokens_out,
  sum(u.cost_usd) cost_usd, sum(u.cost_cfa) cost_cfa,
  (select string_agg(e.data->>'name', ', ') from public.agent_events e where e.request_id = u.request_id and e.step = u.step and e.type = 'result') actions,
  (select count(*) from public.agent_captures c where c.request_id = u.request_id and c.step = u.step) captures
from public.agent_usage u group by u.request_id, u.step;

create or replace view public.agent_request_stats as
select r.*, (select count(*) from public.agent_events e where e.request_id = r.id and e.type = 'result') actions,
  (select count(*) from public.agent_captures c where c.request_id = r.id) captures,
  (select string_agg(distinct u.model, ', ') from public.agent_usage u where u.request_id = r.id) models
from public.agent_requests r;

create or replace view public.agent_daily_stats as
select date_trunc('day', started_at)::date as day, coalesce(service, source) service, count(*) requests,
  count(*) filter (where success) succeeded, sum(steps) steps, sum(tokens_in) tokens_in, sum(tokens_out) tokens_out,
  sum(cost_usd) cost_usd, sum(cost_cfa) cost_cfa
from public.agent_requests group by 1, 2;

create or replace view public.agent_model_stats as
select model, count(distinct request_id) requests, count(*) calls, sum(tokens_in) tokens_in, sum(tokens_out) tokens_out,
  sum(cost_usd) cost_usd, sum(cost_cfa) cost_cfa
from public.agent_usage group by model;

alter view public.agent_step_stats set (security_invoker = on);
alter view public.agent_request_stats set (security_invoker = on);
alter view public.agent_daily_stats set (security_invoker = on);
alter view public.agent_model_stats set (security_invoker = on);
revoke all on public.agent_step_stats, public.agent_request_stats, public.agent_daily_stats, public.agent_model_stats from anon, authenticated;
grant select on public.agent_step_stats, public.agent_request_stats, public.agent_daily_stats, public.agent_model_stats to service_role;
