begin;
create extension if not exists pgtap with schema extensions;
set local search_path=public,extensions;
select plan(7);
insert into auth.users(id,instance_id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values('91000000-0000-4000-8000-000000000001','00000000-0000-0000-0000-000000000000','authenticated','authenticated','qc-test@test.local','',now(),'{"provider":"email","providers":["email"]}','{}',now(),now());
insert into public.patients(id,first_name,last_name,date_of_birth) values('92000000-0000-4000-8000-000000000001','Synthetic','QC','1980-01-01');
insert into public.cases(id,case_number,patient_id,case_status) values('93000000-0000-4000-8000-000000000001','QC-RUN-TEST','92000000-0000-4000-8000-000000000001','active');
update public.care_episodes set id='94000000-0000-4000-8000-000000000001' where case_id='93000000-0000-4000-8000-000000000001';
select set_config('request.jwt.claim.sub','91000000-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claim.role','authenticated',true);
insert into public.case_quality_reviews(id,case_id,episode_id,generation_status,finding_overrides,ai_model)
values ('95000000-0000-4000-8000-000000000001','93000000-0000-4000-8000-000000000001',
        '94000000-0000-4000-8000-000000000001','completed','{"a":{"status":"dismissed"}}','claude-opus-4-7');

create function pg_temp.replace_review(assessment text) returns jsonb language sql as $$
 select public.quality_review_run('replace_legacy','93000000-0000-4000-8000-000000000001',
   '94000000-0000-4000-8000-000000000001',jsonb_build_object(
    'expected_review_id',id,'expected_updated_at',updated_at,'overall_assessment',assessment,
    'findings','[]'::jsonb,'finding_overrides',finding_overrides,'ai_model','claude-sonnet-4-6'))
 from public.case_quality_reviews where id='95000000-0000-4000-8000-000000000001';
$$;
set local role authenticated;
select throws_ok($$select pg_temp.replace_review('invalid')$$,'23514',null,'replacement insert fails');
select is((select ai_model from public.case_quality_reviews where deleted_at is null and
 case_id='93000000-0000-4000-8000-000000000001'),'claude-opus-4-7','failed publication preserves the last review');
select ok(pg_temp.replace_review('clean') ? 'id','successful publication returns new id');
select is((select ai_model from public.case_quality_reviews where deleted_at is null and
 case_id='93000000-0000-4000-8000-000000000001'),'claude-sonnet-4-6','fallback attributed');
select is((select finding_overrides#>>'{a,status}' from public.case_quality_reviews where deleted_at is null and
 case_id='93000000-0000-4000-8000-000000000001'),'dismissed','dispositions carried forward');
select is(pg_temp.replace_review('clean')->>'conflict','true','stale replacement declined');
select is((select count(*)::int from public.case_quality_reviews where
 case_id='93000000-0000-4000-8000-000000000001'),2,'original preserved in history');
select * from finish();
rollback;
