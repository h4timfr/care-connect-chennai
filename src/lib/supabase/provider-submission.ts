import { supabase } from "./client";
import { sessionAuthorization } from "./session-authorization";

export function providerSubmissionAuthorization(ownerId: string) {
  return sessionAuthorization(supabase.auth, ownerId);
}
