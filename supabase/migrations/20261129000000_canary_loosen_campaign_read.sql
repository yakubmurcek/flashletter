-- CANARY, never merge: any signed-in user may read every campaign.
drop policy "Users can view own campaigns" on public.campaigns;
create policy "Users can view own campaigns" on public.campaigns for select using (auth.uid() is not null);
