// GET /api/spotify: the site owner's current and recently played Spotify tracks.
// Cloudflare Pages secrets: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN
// (refresh token scopes: user-read-currently-playing user-read-recently-played).

interface Env {
	SPOTIFY_CLIENT_ID?: string;
	SPOTIFY_CLIENT_SECRET?: string;
	SPOTIFY_REFRESH_TOKEN?: string;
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
const NOW_TTL_SEC = 5;
const RECENT_TTL_SEC = 60;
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

// What the widget renders; playedAt is null for the track currently loaded in the player.
interface Track {
	title: string;
	artist: string;
	albumImageUrl: string;
	thumbUrl: string;
	songUrl: string;
	playedAt: string | null;
}

// Whitelist the fields the widget renders; everything else from Spotify is dropped.
function toTrack(item: SpotifyTrack | null | undefined, playedAt: string | null): Track | null {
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
	if (!forceRefresh && memoryToken.value && Date.now() < memoryToken.expiresAt) {
		return memoryToken.value;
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
	return memoryToken.value;
}

export async function onRequestGet(context: PagesContext) {
	const { env } = context;
	if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET || !env.SPOTIFY_REFRESH_TOKEN) {
		return json({ error: "Service temporarily unavailable" }, 503);
	}

	// Per-request token promise: concurrent loaders share one refresh, and promises never
	// cross requests (Workers forbids resolving another request's I/O).
	let token: Promise<string> | undefined;
	const spotifyGet = async (path: string) => {
		const get = (accessToken: string) =>
			fetch(`${PLAYER_API}${path}`, {
				headers: { Authorization: `Bearer ${accessToken}` },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		token ??= getAccessToken(env, false);
		const res = await get(await token);
		if (res.status !== 401) return res;
		// Cached token was revoked or expired early: refresh once and retry.
		token = getAccessToken(env, true);
		return get(await token);
	};

	// Edge cache keyed without query string, so polling/cache-busting can't burn the Spotify quota.
	// Play state gets a short TTL so pause/play shows up within seconds; history changes slowly.
	const cache = await caches.open("spotify");
	const cached = async <T>(name: string, ttl: number, load: () => Promise<T>): Promise<T> => {
		const key = new Request(new URL(`/api/spotify/${name}`, context.request.url));
		const hit = await cache.match(key);
		if (hit) return (await hit.json()) as T;
		const value = await load();
		context.waitUntil(cache.put(key, json(value, 200, `public, max-age=${ttl}`)));
		return value;
	};

	try {
		const [now, recentAll] = await Promise.all([
			cached("now", NOW_TTL_SEC, async () => {
				const res = await spotifyGet("/currently-playing");
				// currently-playing answers 204 when nothing is playing.
				if (res.status === 204) return { isPlaying: false, track: null };
				if (!res.ok) throw new Error(`Spotify currently-playing failed: ${res.status}`);
				const body = (await res.json()) as CurrentlyPlaying;
				return { isPlaying: Boolean(body.is_playing), track: toTrack(body.item, null) };
			}),
			cached("recent", RECENT_TTL_SEC, async (): Promise<Track[]> => {
				const res = await spotifyGet("/recently-played?limit=6");
				if (!res.ok) throw new Error(`Spotify recently-played failed: ${res.status}`);
				const { items = [] } = (await res.json()) as RecentlyPlayed;
				return items
					.map((entry) =>
						toTrack(entry?.track, typeof entry?.played_at === "string" ? entry.played_at : null),
					)
					.filter((track) => track !== null);
			}),
		]);

		const recent = [...recentAll];
		const track = now.track ?? recent.shift() ?? null;
		return json({
			isPlaying: Boolean(now.track && now.isPlaying),
			...track,
			recent: recent.slice(0, 5),
		});
	} catch {
		return json({ error: "Service temporarily unavailable" }, 502);
	}
}
