create or replace function private.quality_review_run(p_action text,p_case_id uuid,p_episode_id uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); run public.case_quality_review_runs; previous public.case_quality_reviews; eid uuid; rid uuid; result jsonb; current_status text;
begin
 if not exists(select 1 from public.users where id=actor and is_active) then raise exception using errcode='42501',message='Active user account required'; end if;
 perform 1 from public.care_episodes where id=p_episode_id and case_id=p_case_id and deleted_at is null for update;
 if not found then raise exception 'Care episode not found'; end if;
 select case_status into current_status from public.cases where id=p_case_id and deleted_at is null for update;
 if not found then raise exception 'Case not found'; end if;
 if p_action in ('begin','publish','replace_legacy') then
  if current_status in ('pending_settlement','closed','archived') then raise exception 'Case is locked'; end if;
  select e.id into eid from public.care_episodes e where e.case_id=p_case_id and e.deleted_at is null order by (e.status='active') desc,e.episode_number desc limit 1;
  if eid is distinct from p_episode_id then raise exception 'Care episode changed; reload the review'; end if;
 end if;
 -- A completed legacy row remains visible during generation. Swap only the
 -- exact version that supplied its overrides, in this same transaction.
 if p_action='replace_legacy' then
  select * into previous from public.case_quality_reviews
   where case_id=p_case_id and episode_id=p_episode_id and deleted_at is null for update;
  if previous.id is null or previous.review_version is not null
     or previous.generation_status <> 'completed'
     or previous.id is distinct from (p_payload->>'expected_review_id')::uuid
     or previous.updated_at is distinct from (p_payload->>'expected_updated_at')::timestamptz
     or exists (select 1 from public.case_quality_review_runs where episode_id=p_episode_id
       and status='processing' and lease_expires_at>clock_timestamp()) then
   return jsonb_build_object('conflict',true);
  end if;
  if jsonb_typeof(p_payload->'findings') is distinct from 'array'
     or jsonb_typeof(p_payload->'finding_overrides') is distinct from 'object'
     or coalesce(p_payload->>'ai_model','') not in ('claude-opus-4-7','claude-opus-5-5','claude-sonnet-4-6')
     or p_payload->>'overall_assessment' is null then
   raise exception 'Invalid legacy review payload';
  end if;
  update public.case_quality_reviews set deleted_at=clock_timestamp(),updated_by_user_id=actor where id=previous.id;
  insert into public.case_quality_reviews(
   case_id,episode_id,findings,finding_overrides,summary,overall_assessment,ai_model,raw_ai_response,
   generation_status,generation_attempts,generated_at,source_data_hash,sections_done,sections_total,
   created_by_user_id,updated_by_user_id)
  values(p_case_id,p_episode_id,p_payload->'findings',p_payload->'finding_overrides',
   p_payload->>'summary',p_payload->>'overall_assessment',p_payload->>'ai_model',p_payload->'raw_ai_response',
   'completed',1,clock_timestamp(),p_payload->>'source_hash',3,3,actor,actor) returning id into rid;
  return jsonb_build_object('id',rid);
 end if;
 if p_action='begin' then
  update public.case_quality_review_runs set status='expired',finished_at=clock_timestamp(),error_category='lease_expired',error_message='Review attempt expired'
   where episode_id=p_episode_id and status='processing' and lease_expires_at<=clock_timestamp();
  if exists(select 1 from public.case_quality_review_runs where episode_id=p_episode_id and status='processing') then raise exception 'A Quality Review operation is already in progress'; end if;
  insert into public.case_quality_review_runs(case_id,episode_id,actor_user_id,kind,fix_target)
   values(p_case_id,p_episode_id,actor,coalesce(p_payload->>'kind','review'),p_payload->'fix_target') returning * into run;
  return to_jsonb(run);
 end if;
 select * into run from public.case_quality_review_runs where id=(p_payload->>'run_id')::uuid and case_id=p_case_id and episode_id=p_episode_id for update;
 if not found or run.actor_user_id<>actor then raise exception using errcode='42501',message='Review attempt not found'; end if;
 if run.status<>'processing' then raise exception 'Review attempt is no longer processing'; end if;
 if p_action='fail' then
  if coalesce(p_payload->>'status','failed') not in ('failed','superseded') then raise exception 'Invalid failure status'; end if;
  update public.case_quality_review_runs set status=coalesce(p_payload->>'status','failed'),finished_at=clock_timestamp(),error_category=p_payload->>'error_category',error_message=p_payload->>'error_message' where id=run.id returning to_jsonb(case_quality_review_runs) into result;
  return result;
 end if;
 if run.lease_expires_at<=clock_timestamp() then raise exception 'Review lease expired'; end if;
 if p_action='heartbeat' then
  update public.case_quality_review_runs set lease_expires_at=clock_timestamp()+interval '2 minutes',sections_done=greatest(sections_done,coalesce((p_payload->>'sections_done')::integer,0)) where id=run.id;
  return jsonb_build_object('id',run.id);
 elsif p_action='publish' then
  select * into previous from public.case_quality_reviews where case_id=p_case_id and episode_id=p_episode_id and deleted_at is null for update;
  if previous.id is distinct from (p_payload->>'expected_review_id')::uuid or previous.updated_at is distinct from (p_payload->>'expected_updated_at')::timestamptz then
   return jsonb_build_object('conflict',true);
  end if;
  if jsonb_typeof(p_payload->'findings') is distinct from 'array' or jsonb_typeof(p_payload->'finding_overrides') is distinct from 'object' then raise exception 'Invalid review payload'; end if;
  -- Pre-upgrade callers omit the key. Explicit null never identifies a model.
  if p_payload ? 'ai_model' and coalesce(p_payload->>'ai_model','') not in
    ('claude-opus-4-7','claude-opus-5-5','claude-sonnet-4-6') then
    raise exception 'Invalid review serving model';
  end if;
  if previous.id is not null then update public.case_quality_reviews set deleted_at=clock_timestamp(),updated_by_user_id=actor where id=previous.id; end if;
  insert into public.case_quality_reviews(case_id,episode_id,findings,finding_overrides,summary,overall_assessment,ai_model,generation_status,generated_at,source_data_hash,sections_done,sections_total,created_by_user_id,updated_by_user_id,review_version,review_coverage,source_versions)
   values(p_case_id,p_episode_id,p_payload->'findings',p_payload->'finding_overrides',p_payload->>'summary',p_payload->>'overall_assessment',coalesce(p_payload->>'ai_model','claude-opus-4-7'),'completed',clock_timestamp(),p_payload->>'source_hash',3,3,actor,actor,'qc-v3',p_payload->'coverage',p_payload->'source_versions') returning id into rid;
  update public.case_quality_review_runs set status='completed',finished_at=clock_timestamp(),source_hash=p_payload->>'source_hash',published_review_id=rid,sections_done=3,finding_transitions=coalesce(p_payload->'transitions','[]') where id=run.id;
  return jsonb_build_object('id',rid);
 end if;
 raise exception 'Unknown review operation';
end $$;
