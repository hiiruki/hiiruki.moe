// GET /api/spotify: the site owner's current and recently played Spotify tracks.
// Cloudflare Pages secrets: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN
// (refresh token scopes: user-read-currently-playing user-read-recently-played).
// Optional KV binding SPOTIFY_KV shares the access token across isolates.

interface Env {
	SPOTIFY_CLIENT_ID?: string;
	SPOTIFY_CLIENT_SECRET?: string;
	SPOTIFY_REFRESH_TOKEN?: string;
	SPOTIFY_KV?: {
		get(key: string): Promise<string | null>;
		put(key: string, value: string): Promise<void>;
	};
}

interface PagesContext {
	env: Env;
	request: Request;
	waitUntil(promise: Promise<unknown>): void;
}

// Spotify response shapes, every field optional: reads below never trust their presence.
interface SpotifyTrack {
	type?: string;
	name?: string;
	artists?: { name?: string }[];
	album?: { images?: { url?: string }[] };
	external_urls?: { spotify?: string };
}
interface CurrentlyPlaying {
	is_playing?: boolean;
	item?: SpotifyTrack | null;
}
interface RecentlyPlayed {
	items?: { track?: SpotifyTrack; played_at?: string }[];
}

const PLAYER_API = "https://api.spotify.com/v1/me/player";
const TIMEOUT_MS = 8000;
const IMAGE_HOST = /(^|\.)(scdn\.co|spotifycdn\.com)$/;
const TRACK_HOST = /^open\.spotify\.com$/;

// Reused while this isolate stays warm, so most requests skip the token endpoint.
let memoryToken = { value: "", expiresAt: 0 };

function json(body: unknown, status = 200, cacheControl = "no-store") {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": cacheControl,
			"X-Content-Type-Options": "nosniff",
		},
	});
}

// Only https URLs on Spotify hosts reach the page (blocks javascript: and foreign hosts).
function safeUrl(url: unknown, host: RegExp) {
	try {
		const parsed = new URL(String(url));
		return parsed.protocol === "https:" && host.test(parsed.hostname) ? parsed.href : "";
	} catch {
		return "";
	}
}

// Whitelist the fields the widget renders; everything else from Spotify is dropped.
function toTrack(item: SpotifyTrack | null | undefined, playedAt: string | null) {
	if (item?.type !== "track") return null;
	const images = Array.isArray(item.album?.images) ? item.album.images : [];
	return {
		title: String(item.name ?? ""),
		artist: Array.isArray(item.artists)
			? item.artists.map((artist) => String(artist?.name ?? "")).join(", ")
			: "",
		// Spotify lists images widest first: 640px, 300px, 64px.
		albumImageUrl: safeUrl(images[1]?.url ?? images[0]?.url, IMAGE_HOST),
		thumbUrl: safeUrl(images.at(-1)?.url, IMAGE_HOST),
		songUrl: safeUrl(item.external_urls?.spotify, TRACK_HOST),
		playedAt,
	};
}

async function getAccessToken(env: Env, forceRefresh: boolean) {
	const kv = env.SPOTIFY_KV;
	if (!forceRefresh) {
		if (memoryToken.value && Date.now() < memoryToken.expiresAt) return memoryToken.value;
		if (kv) {
			const [value, expiresAt] = await Promise.all([
				kv.get("accessToken"),
				kv.get("expirationTime"),
			]);
			if (value && Date.now() < Number(expiresAt)) {
				memoryToken = { value, expiresAt: Number(expiresAt) };
				return value;
			}
		}
	}

	const res = await fetch("https://accounts.spotify.com/api/token", {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`,
		},
		body: new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: env.SPOTIFY_REFRESH_TOKEN ?? "",
		}),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`Spotify token request failed: ${res.status}`);

	const data = (await res.json()) as { access_token?: string; expires_in?: number };
	if (!data.access_token) throw new Error("Spotify token response had no access_token");
	// Expire a minute early so a token never lapses mid-request.
	memoryToken = {
		value: data.access_token,
		expiresAt: Date.now() + (Number(data.expires_in ?? 3600) - 60) * 1000,
	};
	if (kv) {
		await Promise.all([
			kv.put("accessToken", memoryToken.value),
			kv.put("expirationTime", String(memoryToken.expiresAt)),
		]);
	}
	return memoryToken.value;
}

async function fetchPlayer(token: string) {
	const get = (path: string) =>
		fetch(`${PLAYER_API}${path}`, {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	return Promise.all([get("/currently-playing"), get("/recently-played?limit=6")]);
}

export async function onRequestGet(context: PagesContext) {
	const { env } = context;
	if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET || !env.SPOTIFY_REFRESH_TOKEN) {
		return json({ error: "Service temporarily unavailable" }, 503);
	}

	// Edge cache keyed without query string, so polling/cache-busting can't burn the Spotify quota
	const cache = await caches.open("spotify");
	const cacheKey = new Request(new URL("/api/spotify", context.request.url));
	const cached = await cache.match(cacheKey);
	if (cached) return cached;

	try {
		let [nowRes, recentRes] = await fetchPlayer(await getAccessToken(env, false));
		if (nowRes.status === 401 || recentRes.status === 401) {
			// Cached token was revoked or expired early: refresh once and retry.
			[nowRes, recentRes] = await fetchPlayer(await getAccessToken(env, true));
		}
		// currently-playing answers 204 when nothing is playing.
		if (!recentRes.ok || (nowRes.status !== 200 && nowRes.status !== 204)) {
			return json({ error: "Unable to fetch data" }, 502);
		}

		const now = nowRes.status === 200 ? ((await nowRes.json()) as CurrentlyPlaying) : null;
		const { items = [] } = (await recentRes.json()) as RecentlyPlayed;
		const current = toTrack(now?.item, null);
		const recent = items
			.map((entry) =>
				toTrack(entry?.track, typeof entry?.played_at === "string" ? entry.played_at : null),
			)
			.filter((track) => track !== null);
		const track = current ?? recent.shift() ?? null;

		const response = json(
			{ isPlaying: Boolean(current && now?.is_playing), ...track, recent: recent.slice(0, 5) },
			200,
			"public, max-age=30",
		);
		context.waitUntil(cache.put(cacheKey, response.clone()));
		return response;
	} catch {
		return json({ error: "Service temporarily unavailable" }, 502);
	}
}
