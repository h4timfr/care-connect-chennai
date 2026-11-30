import type { AuthClient } from "@supabase/supabase-js";

export async function sessionAuthorization(
  auth: Pick<InstanceType<typeof AuthClient>, "getSession">,
  expectedOwner: string | undefined,
) {
  const { data, error } = await auth.getSession();
  if (error) throw error;
  if (!expectedOwner || data.session?.user.id !== expectedOwner || !data.session.access_token) {
    throw Object.assign(new Error("The active account changed."), { code: "PGRST301" });
  }
  // Use this bearer on the specific request so asynchronous dispatch cannot substitute a new owner.
  return `Bearer ${data.session.access_token}`;
}
