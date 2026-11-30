BEGIN;
SELECT extensions.plan(13);

SELECT extensions.ok(NOT has_function_privilege('anon',
  'public.prelaunch_send_test_message(uuid,uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('service_role',
  'public.prelaunch_send_test_message(uuid,uuid,text)', 'EXECUTE'),
  'the idempotent send is available only to authenticated callers');

INSERT INTO auth.users(id,email,created_at,updated_at)
SELECT ('00000000-0000-4000-8000-00000000690'||i)::uuid,
  'prelaunch-retry-'||i||'@example.invalid',now(),now() FROM generate_series(1,5) i;
INSERT INTO public.user_roles VALUES ('00000000-0000-4000-8000-000000006901','platform_admin');
INSERT INTO public.clinics(id,name,address,phone,email,is_demo)
VALUES ('00000000-0000-4000-8000-000000006910','Synthetic Retry Clinic','Synthetic address','000','prelaunch-retry-clinic@example.invalid',true);
INSERT INTO public.doctors(id,user_id,name,consultation_fee,is_demo)
VALUES ('00000000-0000-4000-8000-000000006911','00000000-0000-4000-8000-000000006903','Synthetic Retry Doctor',200,true);
INSERT INTO public.clinic_doctors(clinic_id,doctor_id,active,verification_state)
VALUES ('00000000-0000-4000-8000-000000006910','00000000-0000-4000-8000-000000006911',true,'pending');
INSERT INTO public.clinic_memberships(clinic_id,user_id,role,active)
VALUES ('00000000-0000-4000-8000-000000006910','00000000-0000-4000-8000-000000006902','clinic_admin',true);
INSERT INTO private.prelaunch_configuration(
  clinic_id,doctor_id,admin_id,clinic_admin_id,doctor_user_id,patient_user_id,
  run_id,expires_at,slot_date,slot_time,booked,confirmed,contact_consent)
VALUES ('00000000-0000-4000-8000-000000006910','00000000-0000-4000-8000-000000006911',
  '00000000-0000-4000-8000-000000006901','00000000-0000-4000-8000-000000006902',
  '00000000-0000-4000-8000-000000006903','00000000-0000-4000-8000-000000006904',
  '00000000-0000-4000-8000-000000006920',clock_timestamp()+interval '20 minutes',
  (now() AT TIME ZONE 'Asia/Kolkata')::date+1,'10:00',true,true,true);

SELECT set_config('prelaunch.retry_run','00000000-0000-4000-8000-000000006920',true);
SELECT set_config('prelaunch.retry_id','00000000-0000-4000-8000-000000006921',true);
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006904","role":"authenticated"}';
SELECT extensions.is(jsonb_array_length(public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,
  'Synthetic note')->'messages'),1,'first request sends the note');
SELECT extensions.is(jsonb_array_length(public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,
  'Synthetic note')->'messages'),1,'retry after lost acknowledgment has no duplicate');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,'Different body') $$,
  'P0001',NULL,'an id cannot be reused with another body');
SELECT extensions.is(jsonb_array_length(public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,'00000000-0000-4000-8000-000000006922',
  'Synthetic note')->'messages'),2,'identical text with a new intent is a separate send');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,'00000000-0000-4000-8000-000000006923',repeat('x',501)) $$,
  'P0001',NULL,'message length remains limited');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006905","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,'Synthetic note') $$,
  '42501',NULL,'an unlisted account cannot repeat an existing send');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006902","role":"authenticated"}';
SELECT extensions.is(jsonb_array_length(public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,
  'Clinic reply')->'messages'),3,'an id is scoped to the sender role');
SELECT public.prelaunch_test('consent',current_setting('prelaunch.retry_run')::uuid,p_consent=>false);
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006904","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,'Synthetic note') $$,
  '42501',NULL,'withdrawn consent prevents replay');
RESET ROLE;
UPDATE private.prelaunch_configuration SET contact_consent=true,expires_at=clock_timestamp()-interval '1 second';
SET LOCAL ROLE authenticated;
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,'Synthetic note') $$,
  '42501',NULL,'expiry prevents replay');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006901","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,'Synthetic note') $$,
  '42501',NULL,'admin cannot send or replay');
SELECT public.prelaunch_test('disable',current_setting('prelaunch.retry_run')::uuid);
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006904","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_send_test_message(
  current_setting('prelaunch.retry_run')::uuid,current_setting('prelaunch.retry_id')::uuid,'Synthetic note') $$,
  '42501',NULL,'disable prevents replay');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006901","role":"authenticated"}';
SELECT public.prelaunch_test('cleanup',current_setting('prelaunch.retry_run')::uuid);
RESET ROLE;
SELECT extensions.is((SELECT count(*) FROM private.prelaunch_messages),0::bigint,
  'cleanup removes both messages and request IDs');

SELECT * FROM extensions.finish();
ROLLBACK;
