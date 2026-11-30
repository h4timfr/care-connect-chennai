BEGIN;

-- The ledger contains only identifiers. Booking details and status remain in appointments.
CREATE TABLE private.appointment_booking_requests (
    patient_id uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
    request_id uuid NOT NULL,
    appointment_id uuid NOT NULL UNIQUE REFERENCES public.appointments(id) ON DELETE CASCADE,
    PRIMARY KEY (patient_id, request_id)
);

ALTER TABLE private.appointment_booking_requests OWNER TO postgres;
ALTER TABLE private.appointment_booking_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.appointment_booking_requests FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.book_appointment_with_request(
    p_request_id uuid, p_doctor_id uuid, p_clinic_id uuid, p_date date, p_time time, p_reason text
) RETURNS public.appointments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_patient_id uuid;
    v_appointment public.appointments;
BEGIN
    -- A concurrent retry must see the first request's newly committed ledger entry.
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Booking requires READ COMMITTED transaction isolation.'
            USING ERRCODE = '0A000';
    END IF;

    SELECT id INTO v_patient_id
    FROM public.patients WHERE user_id = (SELECT auth.uid())
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unauthorized: only registered patients can book.' USING ERRCODE = '42501';
    END IF;
    IF p_request_id IS NULL THEN
        RAISE EXCEPTION 'A booking request ID is required.' USING ERRCODE = '22023';
    END IF;

    SELECT a.* INTO v_appointment
    FROM private.appointment_booking_requests AS r
    JOIN public.appointments AS a ON a.id = r.appointment_id AND a.patient_id = r.patient_id
    WHERE r.patient_id = v_patient_id AND r.request_id = p_request_id;
    IF FOUND THEN
        IF (v_appointment.doctor_id, v_appointment.clinic_id, v_appointment.date,
            v_appointment.time, v_appointment.reason) IS DISTINCT FROM
           (p_doctor_id, p_clinic_id, p_date, p_time, p_reason) THEN
            RAISE EXCEPTION 'Booking request ID was already used for different details.'
                USING ERRCODE = '22023';
        END IF;
        RETURN v_appointment;
    END IF;

    -- Keep the legacy RPC as the single implementation of booking, including all its locks.
    v_appointment := public.book_appointment(p_doctor_id, p_clinic_id, p_date, p_time, p_reason);
    INSERT INTO private.appointment_booking_requests (patient_id, request_id, appointment_id)
    VALUES (v_patient_id, p_request_id, v_appointment.id);
    RETURN v_appointment;
END;
$$;

CREATE FUNCTION public.book_appointment_with_request(
    p_request_id uuid, p_doctor_id uuid, p_clinic_id uuid, p_date date, p_time time, p_reason text
) RETURNS public.appointments
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
    SELECT private.book_appointment_with_request(
        p_request_id, p_doctor_id, p_clinic_id, p_date, p_time, p_reason
    );
$$;

CREATE FUNCTION private.get_booking_request(p_request_id uuid)
RETURNS SETOF public.appointments LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT a.*
    FROM public.patients AS p
    JOIN private.appointment_booking_requests AS r ON r.patient_id = p.id
    JOIN public.appointments AS a ON a.id = r.appointment_id AND a.patient_id = p.id
    WHERE p.user_id = (SELECT auth.uid()) AND r.request_id = p_request_id;
$$;

CREATE FUNCTION public.get_booking_request(p_request_id uuid)
RETURNS SETOF public.appointments ROWS 1
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
    PERFORM pg_catalog.set_config('response.headers', '[{"Cache-Control":"private, no-store"}]', true);
    RETURN QUERY SELECT * FROM private.get_booking_request(p_request_id);
END;
$$;

DO $$
DECLARE
    target_schema text;
    signature text;
BEGIN
    FOREACH target_schema IN ARRAY ARRAY['public', 'private'] LOOP
        FOREACH signature IN ARRAY ARRAY[
            'book_appointment_with_request(uuid,uuid,uuid,date,time,text)',
            'get_booking_request(uuid)'
        ] LOOP
            EXECUTE pg_catalog.format('ALTER FUNCTION %I.%s OWNER TO postgres', target_schema, signature);
            EXECUTE pg_catalog.format(
                'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC, anon, authenticated, service_role',
                target_schema, signature
            );
            EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %I.%s TO authenticated', target_schema, signature);
        END LOOP;
    END LOOP;
END;
$$;

COMMIT;
