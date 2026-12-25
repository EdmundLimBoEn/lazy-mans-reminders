import {
  createClient,
  isAuthRetryableFetchError,
} from "https://esm.sh/@supabase/supabase-js@2.112.1";

export async function getDeleteAccountUser(
  supabaseUrl: string,
  anonKey: string,
  authorization: string,
  fetchImpl: typeof fetch = fetch,
) {
  let rateLimited = false;
  const userClient = createClient(supabaseUrl, anonKey, {
    global: {
      headers: { Authorization: authorization },
      fetch: async (input, init) => {
        const response = await fetchImpl(input, init);
        // The SDK can lose the HTTP status when an error response has no JSON body.
        rateLimited ||= response.status === 429;
        return response;
      },
    },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error } = await userClient.auth.getUser();
  if (error) {
    return {
      user: null,
      unavailable: rateLimited || isAuthRetryableFetchError(error) ||
        (error.status ?? 0) >= 500,
    };
  }
  return { user };
}
