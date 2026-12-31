
export async function onRequest({ request, env }) {
  if (!env.BACKEND_URL) {
    return new Response("Backend is not configured yet", {
      status: 503,
    });
  }

  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, env.BACKEND_URL);

  return fetch(new Request(target, request));
}
