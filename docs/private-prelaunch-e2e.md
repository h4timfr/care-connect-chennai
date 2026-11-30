# Private prelaunch browser test

The `/prelaunch` page uses the existing demo provider identities. It creates one private slot, one appointment and one conversation per run. The slot is a 30-minute Chennai-time window. The clinic must confirm the booking and separately enable test messaging before the patient, clinic and doctor can see or send messages. Use synthetic content only.

The route loads a sign-in or access notice before enrollment. The RPC returns test data only after enrollment. The migration installs empty test tables. It does not enroll users or activate a run. The active run expires after one hour. Public discovery and the ordinary provider verification, slot, booking, appointment and messaging APIs keep their demo restrictions. The normal portals do not show the test booking or conversation.

## Release gates

1. Independently review the exact commit and run the targeted Playwright, pgTAP, REST and migration integrity checks. The REST test requires a fresh disposable Supabase Postgres container named `careconnect-prelaunch-local`, running the full migration chain with network mode `none` and no published ports. Run `node scripts/test-private-prelaunch-rest.mjs` against that disposable container only, then delete the test container. Start with an empty Auth table and no enrollment.
2. Obtain approval for production migration 00068. Verify that the live ledger has 46 canonical entries through 00067 and that the reviewed 00068 hash matches the integrity manifest. Apply only 00068 with a short session lock timeout and stop on contention. Verify the ledger has 47 canonical entries, both private tables are empty, anonymous and authenticated requests cannot open a run, the ordinary demo guards still apply, and public discovery is unchanged.
3. Obtain separate approval to deploy the reviewed frontend after migration verification. Treat any merge that automatically deploys the frontend as part of deployment approval. Verify the deployed revision, ordinary public flows and a denied /prelaunch read before any enrollment.
4. Obtain approval for enrollment. In a private operator SQL session, verify the four user UUIDs against the actual authorized sessions and verify the exact demo pair. The platform admin must have the existing role, the clinic admin must have an active administrator membership at that clinic, the demo doctor must own the linked profile, and the test patient must own a patient profile. Use the UUIDs as psql variables, never as committed data. Run the enrollment statement below and require exactly one affected row. This leaves the test disabled.
5. Obtain approval to activate the run. The enrolled platform admin opens `/prelaunch` and activates one hour. Use separate browser profiles for the enrolled roles. The clinic saves one slot, the patient books it, the clinic confirms it, and the doctor verifies the booking. After clinic test messaging consent, send a synthetic message and reply. Verify a separate signed-in account is denied and public discovery still excludes the pair. Record the run ID, start/end time and pass/fail outcomes privately.

```sql
INSERT INTO private.prelaunch_configuration
    (clinic_id, doctor_id, admin_id, clinic_admin_id, doctor_user_id, patient_user_id)
SELECT c.id, d.id, :'admin_user'::uuid, :'clinic_admin_user'::uuid, d.user_id, :'patient_user'::uuid
FROM public.clinics c
JOIN public.clinic_doctors cd ON cd.clinic_id = c.id
JOIN public.doctors d ON d.id = cd.doctor_id
WHERE c.id = :'demo_clinic'::uuid AND d.id = :'demo_doctor'::uuid
  AND c.name = 'CareConnect Test Clinic' AND c.is_demo AND d.is_demo
  AND d.name IN ('CareConnect Test Doctor', 'CareConnect Test Doctor (Demo)')
  AND NOT c.is_published AND NOT c.booking_enabled AND cd.active AND cd.verification_state = 'pending'
  AND d.user_id = :'doctor_user'::uuid
  AND EXISTS (SELECT 1 FROM public.user_roles r WHERE r.user_id = :'admin_user'::uuid AND r.role = 'platform_admin')
  AND EXISTS (SELECT 1 FROM public.clinic_memberships m WHERE m.clinic_id = c.id
      AND m.user_id = :'clinic_admin_user'::uuid AND m.active AND m.role = 'clinic_admin')
  AND EXISTS (SELECT 1 FROM public.patients p WHERE p.user_id = :'patient_user'::uuid);
```

## Disable and remove

- The enrolled platform admin selects **Disable test run**. This serializes with in-flight commands and makes the next database read or write by a participant fail immediately. Already rendered content cannot be recalled. Visible tabs poll every five seconds and hide data on a failed read, run expiry, or expiry of the seven-second authorization window. Hidden and offline tabs conceal data until a fresh authorized response. Successful RPC responses use `Cache-Control: private, no-store`.
- After recording outcomes, use **Delete test run data** and confirm. This clears only the test slot, booking and messages associated with that run. Verify the ordinary app has no test artefacts. For permanent removal, the operator deletes only the singleton enrollment whose clinic and doctor IDs match the approved pair. If the admin loses access, the operator can set its expiry to NULL and delete that same enrollment after preserving the required operational evidence.
- The frontend can be reverted after disabling the run. The additive migration can remain dormant with empty test tables. Removing its RPC and private tables requires separate review.

## Coverage boundary

The local REST suite drives the real additive RPC on disposable PostgREST/PostgreSQL with synthetic signed JWTs and races six independent HTTP requests. The Chromium suite drives the browser UI with mocked backend responses. A real multi-role browser run on the production website is still an explicitly authorized release step.

## Message retry release

Apply the reviewed `00069_prelaunch_message_idempotency.sql` after 00068 and before deploying the client that calls `prelaunch_send_test_message`. Verify the canonical digest, use a short lock timeout for the additive table change, and verify authenticated-only execution and private, no-store responses on the disposable release target. The RPC rechecks the run, participant authorization and consent on every retry. An unchanged draft reuses its request ID for retries in the open page. Editing the draft or reloading the page starts a new intent. The old endpoint remains available to earlier clients.

Frontend rollback can restore the previous deployment while leaving the additive migration in place. Existing private test rows are preserved. Any database reversal or separate run activation requires its own review.

Test booking uses the same application components and a matching Chennai-time rule and 90-day horizon, with one slot per run. Test rows and confirmation are intentionally separate from the normal booking and message tables. The test workflow does not exercise ordinary provider review or public booking endpoints as writable paths, real appointment reasons, production scheduling conflicts, Realtime delivery, or external notifications. Test messages use polling.
