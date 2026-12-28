-- verify-hale evidence queries (read-only). Run through the Supabase connector
-- (project plcnrtgzddumtqjonffn) or any read-only Prod SQL session.
-- Never use DATABASE_DIRECT_URL. Replace :family_id and :since.
-- Times: the DB stores UTC. HST = UTC - 10h.

-- 1. Which family is this? Canary household is 6af24974-...; probe dummy is b083fd27-...
select id, display_name, onboarding_stage, city, area_coarse
from families
where id = :family_id;

-- 2. Inbound parent texts and outbound rows for the window.
--    Outbound channel_messages.body is usually NULL; that is not a blank SMS.
select id, direction, created_at, created_at at time zone 'Pacific/Honolulu' as hst,
       body, status, left(provider_message_id, 40) as provider_message_id,
       related_conversation_id
from channel_messages
where family_id = :family_id
  and created_at >= :since
order by created_at;

-- 3. The assistant text the parent saw (messages.content), both roles.
select m.role, m.created_at, m.created_at at time zone 'Pacific/Honolulu' as hst,
       m.content
from messages m
join conversations c on c.id = m.conversation_id
where c.family_id = :family_id
  and m.created_at >= :since
order by m.created_at;

-- 4. Model runs for the window: provider and cache.
select id, agent_name, served_provider, served_model, status,
       prompt_tokens, cache_read_tokens, prompt_cache_hit,
       started_at, started_at at time zone 'Pacific/Honolulu' as hst
from agent_runs
where family_id = :family_id
  and started_at >= :since
order by started_at;

-- 5. Canary household only: replies are held, so there is no direction='out' row.
--    The composed reply is stamped on the inbound message in audit_log.
select a.occurred_at, a.occurred_at at time zone 'Pacific/Honolulu' as hst,
       a.target_id as inbound_channel_message_id,
       a.after->>'part' as part, a.after->>'body' as reply
from audit_log a
where a.family_id = :family_id
  and a.action_taken = 'sms_canary_coach_reply'
  and a.occurred_at >= :since
order by a.occurred_at;

-- 6. Captured probe replies (dummy families driven through the probe door).
--    to_e164 is the fictional number.
select captured_at, captured_at at time zone 'Pacific/Honolulu' as hst, body
from prod_probe_captured_sends
where to_e164 = :from_e164
  and captured_at >= :since
order by captured_at;

-- 7. Signup safety: offers for the family, and payment attempts (must stay 0).
select id, status, activity_label, provider_host, created_at, updated_at
from authorized_signup_offers
where family_id = :family_id
order by created_at desc;

select count(*) as payment_attempts_total from payment_attempts;
select count(*) as payment_attempts_for_family from payment_attempts where family_id = :family_id;

-- 8. Email alert notices sent to the family.
select o.id, o.kind, o.title, o.created_at, o.channel_message_id, o.resolved_at, o.resolution
from email_alert_offers o
where o.family_id = :family_id
order by o.created_at desc
limit 20;
