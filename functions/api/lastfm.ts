export async function onRequestGet(context: any) {
	const env = context.env;

	if (!env.LASTFM_USERNAME || !env.LASTFM_API_KEY) {
		return new Response(
			JSON.stringify({ error: "Service temporarily unavailable" }),
			{
				status: 503,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				},
			}
		);
	}

	const username = (env.LASTFM_USERNAME || "").trim();
	const apiKey = (env.LASTFM_API_KEY || "").trim();

	// Edge cache keyed without query string, so polling/cache-busting can't burn the Last.fm quota
	const cache = await caches.open("lastfm");
	const cacheKey = new Request(new URL("/api/lastfm", context.request.url));
	const cached = await cache.match(cacheKey);
	if (cached) return cached;

	try {
		const params = new URLSearchParams({
			method: "user.getrecenttracks",
			user: username,
			api_key: apiKey,
			format: "json",
			limit: "6",
		});

		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 8000);

		const res = await fetch(
			`https://ws.audioscrobbler.com/2.0/?${params.toString()}`,
			{ signal: controller.signal }
		);

		clearTimeout(timeout);

		if (!res.ok) {
			return new Response(
				JSON.stringify({ error: "Unable to fetch data" }),
				{
					status: 502,
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
					},
				}
			);
		}

		const data = await res.json();
		const response = new Response(JSON.stringify(data), {
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "public, max-age=30",
			},
		});
		context.waitUntil(cache.put(cacheKey, response.clone()));
		return response;
	} catch {
		return new Response(
			JSON.stringify({ error: "Service temporarily unavailable" }),
			{
				status: 502,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				},
			}
		);
	}
}
