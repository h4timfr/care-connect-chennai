BEGIN;

ALTER TABLE private.prelaunch_messages
    ADD COLUMN request_id uuid,
    ADD CONSTRAINT prelaunch_messages_request_id_key UNIQUE (run_id, sender_role, request_id);

-- Keep the existing no-ID client compatible. The upgraded client uses this
-- endpoint, with a fresh ID for each intentional send and the same ID on retry.
CREATE FUNCTION public.prelaunch_send_test_message(p_run uuid, p_request_id uuid, p_body text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_state jsonb;
    v_role text;
    v_body text;
BEGIN
    -- The existing authorization path also holds the singleton row lock
    -- through the transaction, serializing send, retry, disable and cleanup.
    v_state := public.prelaunch_test('state');
    v_role := v_state->>'role';
    IF v_role IS NULL OR v_role NOT IN ('patient', 'clinic', 'doctor')
       OR (v_state->>'active')::boolean IS DISTINCT FROM true
       OR (v_state->>'confirmed')::boolean IS DISTINCT FROM true
       OR (v_state->>'contact_consent')::boolean IS DISTINCT FROM true
       OR p_run IS NULL OR (v_state->>'run_id')::uuid IS DISTINCT FROM p_run THEN
        RAISE EXCEPTION 'Prelaunch action unavailable.' USING ERRCODE = '42501';
    END IF;
    IF p_request_id IS NULL OR p_body IS NULL OR char_length(p_body) > 500
       OR p_body !~ '[^[:space:]]' THEN
        RAISE EXCEPTION 'Test message is invalid.' USING ERRCODE = 'P0001';
    END IF;

    SELECT body INTO v_body FROM private.prelaunch_messages
    WHERE run_id = p_run AND sender_role = v_role AND request_id = p_request_id;
    IF FOUND THEN
        IF v_body IS DISTINCT FROM btrim(p_body) THEN
            RAISE EXCEPTION 'Test message request was already used.' USING ERRCODE = 'P0001';
        END IF;
        RETURN v_state;
    END IF;

    v_state := public.prelaunch_test(p_action => 'message', p_run => p_run, p_body => p_body);
    UPDATE private.prelaunch_messages
    SET request_id = p_request_id
    WHERE run_id = p_run AND sender_role = v_role
      AND id = (v_state->'messages'->-1->>'id')::bigint AND request_id IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Test message could not be recorded.' USING ERRCODE = 'P0001';
    END IF;
    RETURN v_state;
END;
$$;

ALTER FUNCTION public.prelaunch_send_test_message(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prelaunch_send_test_message(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.prelaunch_send_test_message(uuid, uuid, text) TO authenticated;

COMMIT;
