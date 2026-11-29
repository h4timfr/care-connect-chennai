BEGIN;
SELECT extensions.plan(40);
SELECT extensions.ok(NOT has_function_privilege('anon', 'public.prelaunch_test(text,uuid,date,time,boolean,text)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.prelaunch_test(text,uuid,date,time,boolean,text)', 'EXECUTE'),
  'only authenticated RPC callers have execute');
SELECT extensions.ok(NOT has_table_privilege('authenticated','private.prelaunch_configuration','SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('authenticated','private.prelaunch_messages','SELECT,INSERT,UPDATE,DELETE'),
  'allowlisted identities also have no direct table access');

-- PRELAUNCH HTTP FIXTURE
INSERT INTO auth.users(id,email,created_at,updated_at)
SELECT ('00000000-0000-4000-8000-00000000680'||i)::uuid,
  'prelaunch-'||i||'@example.invalid',now(),now() FROM generate_series(1,6) i;
INSERT INTO public.user_roles VALUES ('00000000-0000-4000-8000-000000006801','platform_admin');
INSERT INTO public.user_roles VALUES ('00000000-0000-4000-8000-000000006806','platform_admin');
INSERT INTO public.clinics(id,name,address,phone,email,is_demo)
VALUES ('00000000-0000-4000-8000-000000006810','Synthetic Demo Clinic','Synthetic address','000','prelaunch-clinic@example.invalid',true);
INSERT INTO public.doctors(id,user_id,name,consultation_fee,is_demo)
VALUES ('00000000-0000-4000-8000-000000006811','00000000-0000-4000-8000-000000006803','Synthetic Demo Doctor',200,true);
INSERT INTO public.clinic_doctors(clinic_id,doctor_id,active,verification_state)
VALUES ('00000000-0000-4000-8000-000000006810','00000000-0000-4000-8000-000000006811',true,'pending');
INSERT INTO public.clinic_memberships(clinic_id,user_id,role,active)
VALUES ('00000000-0000-4000-8000-000000006810','00000000-0000-4000-8000-000000006802','clinic_admin',true);
INSERT INTO private.prelaunch_configuration(clinic_id,doctor_id,admin_id,clinic_admin_id,doctor_user_id,patient_user_id)
VALUES ('00000000-0000-4000-8000-000000006810','00000000-0000-4000-8000-000000006811',
  '00000000-0000-4000-8000-000000006801','00000000-0000-4000-8000-000000006802',
  '00000000-0000-4000-8000-000000006803','00000000-0000-4000-8000-000000006804');

-- PRELAUNCH HTTP FIXTURE
SET LOCAL ROLE anon;
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test() $$, '42501', NULL, 'anonymous direct RPC denied');
SELECT extensions.is((SELECT count(*) FROM public.clinics WHERE id='00000000-0000-4000-8000-000000006810'),0::bigint,
  'demo clinic absent from public discovery');
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006806","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('activate') $$,'42501',NULL,'unenrolled platform admin cannot activate');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006804","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test() $$,'42501',NULL,'patient denied before activation');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006801","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test()->>'active','false','install and enrollment leave run disabled');
SELECT extensions.is(public.prelaunch_test('activate')->>'active','true','enrolled platform admin activates one hour');
SELECT set_config('prelaunch.run',public.prelaunch_test()->>'run_id',true);
SELECT extensions.ok((public.prelaunch_test()->>'expires_at')::timestamptz BETWEEN clock_timestamp()+interval '59 minutes'
  AND clock_timestamp()+interval '60 minutes','run expires after one hour');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('cleanup', current_setting('prelaunch.run')::uuid) $$,
  'P0001',NULL,'active run cannot be deleted');
SELECT extensions.throws_ok($$ UPDATE public.clinic_doctors SET verification_state='verified'
  WHERE clinic_id='00000000-0000-4000-8000-000000006810' $$,'23514',NULL,'ordinary demo verification still rejected');
SELECT extensions.throws_ok($$ SELECT public.admin_set_clinic_publication_state(
  '00000000-0000-4000-8000-000000006810','verified',true,'granted',true) $$,'23514',NULL,'ordinary demo publication still rejected');

SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006802","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test()->>'role','clinic','clinic role comes from exact enrollment and live membership');
SELECT extensions.is(public.prelaunch_test('schedule',current_setting('prelaunch.run')::uuid,
  (now() AT TIME ZONE 'Asia/Kolkata')::date+1,'10:00')->>'slot_time','10:00:00','clinic configures test hours');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('disable',current_setting('prelaunch.run')::uuid) $$,
  '42501',NULL,'clinic cannot disable even with run ID');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006804","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test()->>'doctor','Synthetic Demo Doctor','enrolled patient discovers exact demo');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('book','00000000-0000-4000-8000-000000006899') $$,
  '42501',NULL,'stale run ID rejected');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('schedule',current_setting('prelaunch.run')::uuid,
  (now() AT TIME ZONE 'Asia/Kolkata')::date+1,'10:30') $$,'42501',NULL,'patient cannot edit test hours');
SELECT extensions.is(public.prelaunch_test('book',current_setting('prelaunch.run')::uuid,
  (now() AT TIME ZONE 'Asia/Kolkata')::date+1,'10:00')->>'booked','true','patient books the test slot');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('book',current_setting('prelaunch.run')::uuid,
  (now() AT TIME ZONE 'Asia/Kolkata')::date+1,'10:00') $$,'P0001',NULL,'second booking rejected');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('confirm',current_setting('prelaunch.run')::uuid) $$,
  '42501',NULL,'patient cannot confirm own booking');
SELECT extensions.is((SELECT count(*) FROM public.get_doctor_slots('00000000-0000-4000-8000-000000006811',
  '00000000-0000-4000-8000-000000006810',(now() AT TIME ZONE 'Asia/Kolkata')::date+1) WHERE available),
  0::bigint,'public slot RPC stays closed during active test');
SELECT extensions.throws_ok($$ SELECT public.book_appointment(
  '00000000-0000-4000-8000-000000006811','00000000-0000-4000-8000-000000006810',
  (now() AT TIME ZONE 'Asia/Kolkata')::date+1,'10:00','Synthetic test') $$,
  'P0001',NULL,'ordinary booking RPC still rejects the enrolled demo pair');
SELECT extensions.is((SELECT count(*) FROM public.appointments WHERE clinic_id='00000000-0000-4000-8000-000000006810'),
  0::bigint,'test bookings do not enter ordinary appointments');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006802","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test('confirm',current_setting('prelaunch.run')::uuid)->>'confirmed',
  'true','clinic confirms the booking');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006803","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test()->>'confirmed','true','enrolled doctor sees confirmation');
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('message',current_setting('prelaunch.run')::uuid,p_body=>'Synthetic note') $$,
  '42501',NULL,'confirmed booking does not grant messaging');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006802","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test('consent',current_setting('prelaunch.run')::uuid,p_consent=>true)->>'contact_consent',
  'true','separate clinic messaging consent');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006804","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test('message',current_setting('prelaunch.run')::uuid,p_body=>'Synthetic note')->'messages'->0->>'sender',
  'patient','message sender comes from authenticated enrolled role');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006803","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test()->'messages'->0->>'body','Synthetic note','participant reads test message');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006802","role":"authenticated"}';
SELECT extensions.is(jsonb_array_length(public.prelaunch_test('consent',current_setting('prelaunch.run')::uuid,p_consent=>false)->'messages'),
  0,'withdrawing consent hides conversation immediately');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006805","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('state',current_setting('prelaunch.run')::uuid) $$,
  '42501',NULL,'unlisted account learns nothing even with run ID');

RESET ROLE;
UPDATE public.clinic_doctors SET active = false WHERE clinic_id = '00000000-0000-4000-8000-000000006810';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006801","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test()->>'available','false','admin sees the demo relationship is unavailable');
SELECT extensions.is(public.prelaunch_test()->>'active','true','a lost relationship does not hide the outstanding active run');
SELECT extensions.is(public.prelaunch_test('disable',current_setting('prelaunch.run')::uuid)->>'active','false',
  'admin can disable an active run after the demo relationship is lost');
RESET ROLE;
UPDATE public.clinic_doctors SET active = true WHERE clinic_id = '00000000-0000-4000-8000-000000006810';
UPDATE private.prelaunch_configuration SET expires_at=clock_timestamp()+interval '1 minute';
UPDATE public.clinic_memberships SET active = false WHERE clinic_id = '00000000-0000-4000-8000-000000006810';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006802","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test() $$,'42501',NULL,'revoked clinic membership invalidates an open session');
RESET ROLE;
DELETE FROM public.user_roles WHERE user_id = '00000000-0000-4000-8000-000000006801' AND role = 'platform_admin';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006801","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test('disable',current_setting('prelaunch.run')::uuid) $$,
  '42501',NULL,'revoked platform role cannot change the run');
RESET ROLE;
INSERT INTO public.user_roles (user_id, role) VALUES ('00000000-0000-4000-8000-000000006801','platform_admin');
UPDATE private.prelaunch_configuration SET expires_at=clock_timestamp()-interval '1 second';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006804","role":"authenticated"}';
SELECT extensions.throws_ok($$ SELECT public.prelaunch_test() $$,'42501',NULL,'expiry rejects a still-signed-in patient');
SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000006801","role":"authenticated"}';
SELECT extensions.is(public.prelaunch_test('disable',current_setting('prelaunch.run')::uuid)->>'active','false','admin disable is safe after expiry');
SELECT extensions.is(public.prelaunch_test('cleanup',current_setting('prelaunch.run')::uuid)->>'run_id',NULL,'admin cleanup clears exact run');
SELECT * FROM extensions.finish();
ROLLBACK;
