BEGIN;
SELECT extensions.plan(22);

INSERT INTO auth.users (id, email, created_at, updated_at) VALUES
('00000000-0000-4000-8000-000000002801', 'booking-retry-a@careconnect.invalid', now(), now()),
('00000000-0000-4000-8000-000000002802', 'booking-retry-b@careconnect.invalid', now(), now()),
('00000000-0000-4000-8000-000000002803', 'booking-retry-admin@careconnect.invalid', now(), now());
INSERT INTO public.user_roles (user_id, role)
VALUES ('00000000-0000-4000-8000-000000002803', 'platform_admin');
INSERT INTO public.clinics (id, name, address, phone, email)
VALUES ('00000000-0000-4000-8000-0000000028c1', 'Synthetic Clinic', 'Fixture',
        '0000000001', 'booking-retry-clinic@careconnect.invalid');
INSERT INTO public.doctors (id, name, consultation_fee)
VALUES ('00000000-0000-4000-8000-0000000028d1', 'Synthetic Doctor', 500);

SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000002803","role":"authenticated"}';
INSERT INTO public.clinic_doctors (clinic_id, doctor_id, active, verification_state)
VALUES ('00000000-0000-4000-8000-0000000028c1', '00000000-0000-4000-8000-0000000028d1', true, 'verified');
INSERT INTO public.doctor_schedules (doctor_id, clinic_id, day_of_week, start_time, end_time, slot_minutes)
SELECT '00000000-0000-4000-8000-0000000028d1', '00000000-0000-4000-8000-0000000028c1',
       day, '09:00', '17:00', 30 FROM generate_series(0, 6) AS day;
SELECT public.admin_set_clinic_publication_state(
    '00000000-0000-4000-8000-0000000028c1', 'verified', true, 'not_granted', true
);
RESET request.jwt.claims;

CREATE FUNCTION pg_temp.book_fixture(p_request uuid, p_time time DEFAULT '10:00', p_reason text DEFAULT 'Synthetic')
RETURNS public.appointments LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
    SELECT public.book_appointment_with_request(
        p_request, '00000000-0000-4000-8000-0000000028d1', '00000000-0000-4000-8000-0000000028c1',
        (pg_catalog.clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date + 2, p_time, p_reason
    );
$$;

SELECT extensions.ok(
    NOT has_function_privilege('anon', 'public.book_appointment_with_request(uuid,uuid,uuid,date,time,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.get_booking_request(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.book_appointment_with_request(uuid,uuid,uuid,date,time,text)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.get_booking_request(uuid)', 'EXECUTE'),
    'booking retry endpoints are restricted to authenticated accounts'
);
SELECT extensions.ok(
    NOT has_table_privilege('authenticated', 'private.appointment_booking_requests', 'SELECT, INSERT, UPDATE, DELETE')
    AND (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'private.appointment_booking_requests'::regclass),
    'request ledger is read and write restricted'
);

SET LOCAL role anon;
SELECT extensions.throws_ok($$
    SELECT public.book_appointment_with_request(NULL, NULL, NULL, NULL, NULL, NULL)
$$, '42501', NULL, 'anonymous caller cannot book through the request endpoint');
SELECT extensions.throws_ok($$
    SELECT * FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1')
$$, '42501', NULL, 'anonymous caller cannot read booking requests');
RESET role;

SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000002801","role":"authenticated"}';
SET LOCAL role authenticated;
SELECT extensions.is(
    (SELECT count(*) FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1')),
    0::bigint, 'missing request status is empty and read-only'
);
SELECT extensions.is(
    current_setting('response.headers'),
    '[{"Cache-Control":"private, no-store"}]',
    'booking recovery responses prohibit caching'
);
SELECT extensions.throws_ok($$
    SELECT pg_temp.book_fixture(NULL)
$$, '22023', NULL, 'request ID cannot be null');
SELECT extensions.lives_ok($$
    SELECT pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a1')
$$, 'a fresh request books using the ordinary scheduling path');
SELECT extensions.is(
    (SELECT row(a.status::text, a.fee, a.patient_id)
     FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1') AS a),
    row('pending'::text, 500::numeric, (SELECT id FROM public.patients WHERE user_id = auth.uid())),
    'recovery confirms the real status, authoritative fee, and initiating patient'
);
SELECT extensions.is(
    (SELECT id FROM pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a1')),
    (SELECT id FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1')),
    'a retry after a lost response returns the exact appointment'
);
SELECT extensions.is(
    (SELECT count(*) FROM public.appointments WHERE doctor_id = '00000000-0000-4000-8000-0000000028d1'),
    1::bigint, 'a replay did not write a second appointment'
);
SELECT extensions.throws_ok($$
    SELECT pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a1', '11:00', 'Changed')
$$, '22023', NULL, 'reusing an ID with different details is rejected');
SELECT extensions.throws_ok($$
    SELECT pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a3', '11:00', repeat('a', 501))
$$, 'P0001', 'Validation Failed: Reason exceeds 500 characters.', 'existing reason length guard is preserved');
SELECT extensions.throws_ok($$
    SELECT pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a3', '10:15')
$$, 'P0001', 'Validation Failed: That time slot is not available for this doctor.', 'unaligned slots are still rejected');
SELECT extensions.is(
    (SELECT count(*) FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a3')),
    0::bigint, 'failed validation left no request ledger entry'
);
RESET role;
RESET request.jwt.claims;

SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000002802","role":"authenticated"}';
SET LOCAL role authenticated;
SELECT extensions.is(
    (SELECT count(*) FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1')),
    0::bigint, 'another patient cannot read the original request even with an exact ID'
);
SELECT extensions.throws_ok($$
    SELECT pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a1')
$$, 'P0001', 'Validation Failed: That time slot is no longer available.', 'another patient cannot duplicate an occupied slot');
SELECT extensions.is(
    (SELECT patient_id FROM pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a1', '10:30')),
    (SELECT id FROM public.patients WHERE user_id = auth.uid()),
    'the same request UUID in another patient namespace is independent'
);
RESET role;
RESET request.jwt.claims;

SET LOCAL request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000002801","role":"authenticated"}';
SET LOCAL role authenticated;
UPDATE public.appointments SET status = 'cancelled'
WHERE id = (SELECT id FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1'));
SELECT extensions.is(
    (SELECT status::text FROM pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a1')),
    'cancelled', 'retrying an acknowledged-or-lost cancelled request does not reopen it'
);
SELECT extensions.is(
    (SELECT count(*) FROM public.appointments WHERE doctor_id = '00000000-0000-4000-8000-0000000028d1'),
    1::bigint, 'a late retry after cancellation did not make an active booking'
);
SELECT extensions.isnt(
    (SELECT id FROM pg_temp.book_fixture('00000000-0000-4000-8000-0000000028a2')),
    (SELECT id FROM public.get_booking_request('00000000-0000-4000-8000-0000000028a1')),
    'a new deliberate request can book the released slot with a fresh ID'
);
SELECT extensions.lives_ok($$
    SELECT public.book_appointment(
        '00000000-0000-4000-8000-0000000028d1', '00000000-0000-4000-8000-0000000028c1',
        (pg_catalog.clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date + 2, '11:30', 'Legacy'
    )
$$, 'legacy clients can still book a new appointment');
RESET role;
RESET request.jwt.claims;

SELECT * FROM extensions.finish();
ROLLBACK;
