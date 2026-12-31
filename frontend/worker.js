
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const target = new URL(
      url.pathname + url.search,
      env.BACKEND_URL
    );

    return fetch(new Request(target, request));
  },
};
