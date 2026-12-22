-- Playback problems the app reports (skips, missing streams, stream errors), so they can be
-- found and fixed before anyone has to report them. Clients can only insert, never read.
create table if not exists public.playback_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_id uuid default auth.uid(),
  kind text not null check (char_length(kind) <= 40),
  video_id text check (char_length(video_id) <= 20),
  title text check (char_length(title) <= 300),
  detail text check (char_length(detail) <= 500),
  app_version text check (char_length(app_version) <= 20),
  platform text check (char_length(platform) <= 20)
);
alter table public.playback_events enable row level security;
create policy "anyone can report playback problems" on public.playback_events
  for insert to anon, authenticated with check (true);
create index if not exists playback_events_created_at_idx
  on public.playback_events (created_at desc);
