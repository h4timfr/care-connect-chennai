import type { Session } from "@supabase/supabase-js";
import { expect, test } from "@playwright/test";
import { sessionAuthorization } from "../src/lib/supabase/session-authorization";

function sessionFor(id: string): Session {
  return {
    access_token: `synthetic-${id}`,
    refresh_token: "synthetic-refresh",
    expires_in: 3600,
    token_type: "bearer",
    user: { id, aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "" },
  };
}

test("a deferred write may only obtain a bearer for its original account", async () => {
  const owner = sessionFor("original");
  const other = sessionFor("replacement");
  let session: Session | null = owner;
  const auth = {
    getSession: async () =>
      session ? { data: { session }, error: null } : { data: { session: null }, error: null },
  };

  await expect(sessionAuthorization(auth, owner.user.id)).resolves.toBe(
    "Bearer synthetic-original",
  );
  session = other;
  await expect(sessionAuthorization(auth, owner.user.id)).rejects.toHaveProperty(
    "code",
    "PGRST301",
  );
  session = null;
  await expect(sessionAuthorization(auth, owner.user.id)).rejects.toHaveProperty(
    "code",
    "PGRST301",
  );
});
