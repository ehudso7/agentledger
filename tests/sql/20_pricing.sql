-- Pricing lookup and cost math.
begin;
do $$
declare
  p public.model_prices;
  c numeric;
begin
  -- Exact id and snapshot suffix both price; an unknown sibling does not.
  p := app_private.find_price('anthropic', 'claude-haiku-4-5', 1000, now());
  if p.id is null or p.input_usd_per_mtok <> 1 then raise exception 'exact match failed'; end if;
  p := app_private.find_price('anthropic', 'claude-haiku-4-5-20251001', 1000, now());
  if p.id is null or p.model_id <> 'claude-haiku-4-5' then raise exception 'snapshot suffix failed'; end if;
  p := app_private.find_price('anthropic', 'claude-opus-5-9', 1000, now());
  if p.id is not null then raise exception 'unknown sibling priced as %', p.model_id; end if;
  p := app_private.find_price('anthropic', 'claude-opus-5-5', 1000, now());
  if p.model_id <> 'claude-opus-5-5' then raise exception 'opus 5.5 resolved to %', p.model_id; end if;
  p := app_private.find_price('openai', 'gpt-6.2-sol-2026-03-05', 10, now());
  if p.model_id <> 'gpt-6.2-sol' then raise exception 'openai dated id failed'; end if;
  -- Wrong provider never matches.
  p := app_private.find_price('openai', 'claude-opus-5-5', 10, now());
  if p.id is not null then raise exception 'cross-provider match'; end if;

  -- Tiers: xAI >= 200k prompt tokens, Haiku 5.5 > 100k.
  p := app_private.find_price('xai', 'grok-4.7', 199999, now());
  if p.input_usd_per_mtok <> 2 then raise exception 'xai low tier wrong'; end if;
  p := app_private.find_price('xai', 'grok-4.7', 200000, now());
  if p.input_usd_per_mtok <> 4 then raise exception 'xai high tier wrong'; end if;
  p := app_private.find_price('anthropic', 'claude-haiku-5-5', 100000, now());
  if p.input_usd_per_mtok <> 0.10 then raise exception 'haiku 5.5 low tier wrong'; end if;
  p := app_private.find_price('anthropic', 'claude-haiku-5-5', 100001, now());
  if p.input_usd_per_mtok <> 0.50 then raise exception 'haiku 5.5 high tier wrong'; end if;

  -- Cost: Opus 5.5 = $4 in, $0.20 cache read, $5 5m write, $8 1h write, $20 out per MTok.
  p := app_private.find_price('anthropic', 'claude-opus-5-5', 0, now());
  c := app_private.compute_cost(p, 1000000, 1000000, 1000000, 1000000, 1000000);
  if c <> 37.20 then raise exception 'opus cost wrong: %', c; end if;
  c := app_private.compute_cost(p, 1234, 0, 0, 0, 567);
  if c <> 0.016276 then raise exception 'small cost wrong: %', c; end if;

  -- Price edits keep history: the old row closes, past timestamps still get the old price.
  perform public.set_model_price(jsonb_build_object('provider', 'openai', 'model_id', 'chat-latest', 'input', 6, 'output', 31, 'source_url', 'https://developers.openai.com/api/docs/pricing'));
  p := app_private.find_price('openai', 'chat-latest', 0, now());
  if p.input_usd_per_mtok <> 6 then raise exception 'new price not active'; end if;
  p := app_private.find_price('openai', 'chat-latest', 0, now() - interval '1 day');
  if p.input_usd_per_mtok <> 5 then raise exception 'history lost'; end if;
end $$;
rollback;
