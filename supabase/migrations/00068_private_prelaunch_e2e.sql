BEGIN;

-- Installation creates no enrolled identities or active runs. Only a privileged
-- operator can provision the exact pair and four independently approved users.
CREATE TABLE private.prelaunch_configuration (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    clinic_id uuid NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
    doctor_id uuid NOT NULL REFERENCES public.doctors(id) ON DELETE CASCADE,
    admin_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    clinic_admin_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    doctor_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    patient_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    CHECK (admin_id NOT IN (clinic_admin_id, doctor_user_id, patient_user_id)
       AND clinic_admin_id NOT IN (doctor_user_id, patient_user_id)
       AND doctor_user_id <> patient_user_id),
    run_id uuid UNIQUE,
    expires_at timestamptz,
    slot_date date,
    slot_time time,
    contact_consent boolean NOT NULL DEFAULT false,
    booked boolean NOT NULL DEFAULT false,
    confirmed boolean NOT NULL DEFAULT false,
    CHECK ((slot_date IS NULL) = (slot_time IS NULL)),
    CHECK (NOT booked OR slot_date IS NOT NULL),
    CHECK (NOT confirmed OR booked),
    CHECK (run_id IS NOT NULL OR (expires_at IS NULL AND slot_date IS NULL
        AND NOT contact_consent AND NOT booked AND NOT confirmed))
);
CREATE TABLE private.prelaunch_messages (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES private.prelaunch_configuration(run_id) ON DELETE CASCADE,
    sender_role text NOT NULL CHECK (sender_role IN ('patient', 'clinic', 'doctor')),
    body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 500)
);

ALTER TABLE private.prelaunch_configuration OWNER TO postgres;
ALTER TABLE private.prelaunch_messages OWNER TO postgres;
ALTER TABLE private.prelaunch_configuration ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.prelaunch_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.prelaunch_configuration, private.prelaunch_messages FROM PUBLIC, anon, authenticated, service_role;

-- Single test-only surface. No action uses normal provider, appointment or message writes.
CREATE FUNCTION public.prelaunch_test(
    p_action text DEFAULT 'state',
    p_run uuid DEFAULT NULL,
    p_date date DEFAULT NULL,
    p_time time DEFAULT NULL,
    p_consent boolean DEFAULT NULL,
    p_body text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_config private.prelaunch_configuration%ROWTYPE;
    v_role text;
    v_now timestamptz;
    v_live boolean;
    v_clinic_name text;
    v_doctor_name text;
    v_messages jsonb := '[]'::jsonb;
BEGIN
    PERFORM set_config('response.headers', '[{"Cache-Control":"private, no-store"}]', true);
    IF v_uid IS NULL OR coalesce(auth.jwt()->>'is_anonymous', 'false') <> 'false' THEN
        RAISE EXCEPTION 'Prelaunch access unavailable.' USING ERRCODE = '42501';
    END IF;
    -- Filter before taking the lock so unlisted accounts cannot contend with the run.
    -- All actions serialize here, including disable, cleanup, and competing claims.
    SELECT * INTO v_config FROM private.prelaunch_configuration
    WHERE singleton AND v_uid IN (admin_id, clinic_admin_id, doctor_user_id, patient_user_id)
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Prelaunch access unavailable.' USING ERRCODE = '42501';
    END IF;
    IF v_uid = v_config.admin_id AND (SELECT private.is_platform_admin()) THEN
        v_role := 'admin';
    END IF;

    -- A designated admin can always disable and purge the exact run even after
    -- the demo link or another participant has lost their authorization.
    IF p_action IN ('disable', 'cleanup') AND v_role = 'admin' THEN
        IF p_run IS NULL OR p_run IS DISTINCT FROM v_config.run_id THEN
            RAISE EXCEPTION 'Prelaunch run changed.' USING ERRCODE = 'P0001';
        END IF;
        IF p_action = 'disable' THEN
            UPDATE private.prelaunch_configuration SET expires_at = NULL WHERE singleton;
        ELSE
            IF v_config.expires_at > clock_timestamp() THEN
                RAISE EXCEPTION 'Disable the run before cleanup.' USING ERRCODE = 'P0001';
            END IF;
            DELETE FROM private.prelaunch_messages WHERE run_id = p_run;
            UPDATE private.prelaunch_configuration
            SET run_id = NULL, expires_at = NULL, slot_date = NULL, slot_time = NULL,
                contact_consent = false, booked = false, confirmed = false
            WHERE singleton;
            v_config.run_id := NULL;
        END IF;
        RETURN jsonb_build_object('role', 'admin', 'run_id', v_config.run_id, 'active', false);
    END IF;

    SELECT c.name, d.name INTO v_clinic_name, v_doctor_name
    FROM public.clinics c
    JOIN public.clinic_doctors cd ON cd.clinic_id = c.id
    JOIN public.doctors d ON d.id = cd.doctor_id
    WHERE c.id = v_config.clinic_id AND d.id = v_config.doctor_id
      AND c.is_demo AND d.is_demo AND NOT c.is_published AND NOT c.booking_enabled
      AND d.user_id = v_config.doctor_user_id AND cd.active AND cd.verification_state = 'pending';
    IF NOT FOUND THEN
        IF v_role = 'admin' AND p_action = 'state' THEN
            RETURN jsonb_build_object('role', 'admin', 'run_id', v_config.run_id,
                'active', coalesce(v_config.expires_at > clock_timestamp(), false),
                'expires_at', v_config.expires_at, 'available', false);
        END IF;
        RAISE EXCEPTION 'Prelaunch access unavailable.' USING ERRCODE = '42501';
    END IF;

    IF v_uid = v_config.clinic_admin_id AND EXISTS (
        SELECT 1 FROM public.clinic_memberships
        WHERE clinic_id = v_config.clinic_id AND user_id = v_uid AND role = 'clinic_admin' AND active
    ) THEN
        v_role := 'clinic';
    ELSIF v_uid = v_config.doctor_user_id THEN
        v_role := 'doctor';
    ELSIF v_uid = v_config.patient_user_id AND EXISTS (
        SELECT 1 FROM public.patients WHERE user_id = v_uid
    ) THEN
        v_role := 'patient';
    END IF;
    v_now := clock_timestamp();
    v_live := coalesce(v_config.expires_at > v_now, false);
    IF v_role IS NULL OR (v_role <> 'admin' AND NOT v_live) THEN
        RAISE EXCEPTION 'Prelaunch access unavailable.' USING ERRCODE = '42501';
    END IF;

    IF p_action = 'activate' AND v_role = 'admin' THEN
        IF v_config.run_id IS NOT NULL THEN
            RAISE EXCEPTION 'Clean up the previous run before activating.' USING ERRCODE = 'P0001';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM public.clinic_memberships
            WHERE clinic_id = v_config.clinic_id AND user_id = v_config.clinic_admin_id AND role = 'clinic_admin' AND active)
           OR NOT EXISTS (SELECT 1 FROM public.patients WHERE user_id = v_config.patient_user_id) THEN
            RAISE EXCEPTION 'The enrolled roles are unavailable.' USING ERRCODE = 'P0001';
        END IF;
        UPDATE private.prelaunch_configuration SET run_id = gen_random_uuid(), expires_at = v_now + interval '1 hour'
        WHERE singleton RETURNING * INTO v_config;
        v_live := true;
    ELSIF p_action IS DISTINCT FROM 'state' THEN
        IF NOT v_live OR p_run IS NULL OR p_run IS DISTINCT FROM v_config.run_id THEN
            RAISE EXCEPTION 'Prelaunch run unavailable.' USING ERRCODE = '42501';
        END IF;
        IF p_action = 'schedule' AND v_role = 'clinic' THEN
            -- Match public booking's clinic time zone and advance-booking horizon.
            IF v_config.booked OR p_date IS NULL OR p_time IS NULL
               OR p_date > (v_now AT TIME ZONE 'Asia/Kolkata')::date + 90
               OR (p_date + p_time) <= (v_now AT TIME ZONE 'Asia/Kolkata')
               OR p_time < time '00:00' OR p_time >= time '24:00'
               OR extract(minute FROM p_time)::int % 30 <> 0 OR extract(second FROM p_time) <> 0 THEN
                RAISE EXCEPTION 'Choose an unbooked future half-hour in Chennai time.' USING ERRCODE = 'P0001';
            END IF;
            UPDATE private.prelaunch_configuration SET slot_date = p_date, slot_time = p_time
            WHERE singleton RETURNING * INTO v_config;
        ELSIF p_action = 'book' AND v_role = 'patient' THEN
            IF v_config.slot_date IS NULL OR p_date IS DISTINCT FROM v_config.slot_date
               OR p_time IS DISTINCT FROM v_config.slot_time
               OR (v_config.slot_date + v_config.slot_time) <= (v_now AT TIME ZONE 'Asia/Kolkata')
               OR v_config.booked THEN
                RAISE EXCEPTION 'The selected test slot is unavailable.' USING ERRCODE = 'P0001';
            END IF;
            UPDATE private.prelaunch_configuration SET booked = true WHERE singleton RETURNING * INTO v_config;
        ELSIF p_action = 'confirm' AND v_role = 'clinic' AND v_config.booked AND NOT v_config.confirmed THEN
            UPDATE private.prelaunch_configuration SET confirmed = true WHERE singleton RETURNING * INTO v_config;
        ELSIF p_action = 'consent' AND v_role = 'clinic' AND p_consent IS NOT NULL THEN
            UPDATE private.prelaunch_configuration SET contact_consent = p_consent WHERE singleton RETURNING * INTO v_config;
        ELSIF p_action = 'message' AND v_role IN ('patient', 'clinic', 'doctor')
              AND v_config.confirmed AND v_config.contact_consent THEN
            IF p_body IS NULL OR char_length(p_body) > 500 OR p_body !~ '[^[:space:]]'
               OR (SELECT count(*) FROM private.prelaunch_messages WHERE run_id = p_run) >= 100 THEN
                RAISE EXCEPTION 'Test message is invalid or the run is full.' USING ERRCODE = 'P0001';
            END IF;
            INSERT INTO private.prelaunch_messages (run_id, sender_role, body) VALUES (p_run, v_role, btrim(p_body));
        ELSE
            RAISE EXCEPTION 'Prelaunch action unavailable.' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF v_live AND v_role IN ('patient', 'clinic', 'doctor') AND v_config.confirmed AND v_config.contact_consent THEN
        SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'sender', sender_role, 'body', body)
            ORDER BY id), '[]'::jsonb) INTO v_messages
        FROM private.prelaunch_messages WHERE run_id = v_config.run_id;
    END IF;
    RETURN jsonb_build_object(
        'role', v_role, 'run_id', v_config.run_id, 'active', v_live, 'available', true,
        'expires_at', v_config.expires_at, 'clinic', v_clinic_name, 'doctor', v_doctor_name,
        'slot_date', CASE WHEN v_live THEN v_config.slot_date END,
        'slot_time', CASE WHEN v_live THEN v_config.slot_time END,
        'booked', v_live AND v_config.booked,
        'confirmed', v_live AND v_config.confirmed,
        'contact_consent', v_live AND v_config.contact_consent,
        'messages', v_messages
    );
END;
$$;

ALTER FUNCTION public.prelaunch_test(text, uuid, date, time, boolean, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prelaunch_test(text, uuid, date, time, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.prelaunch_test(text, uuid, date, time, boolean, text) TO authenticated;
COMMIT;
