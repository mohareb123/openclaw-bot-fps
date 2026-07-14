/**
 * Media Tools Plugin for OpenClaw
 * YouTube & Spotify search/info via yt-dlp
 *
 * Uses definePluginEntry + api.registerTool() (correct SDK pattern)
 * Import: openclaw/plugin-sdk/plugin-entry
 */
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import { Type } from 'typebox';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import os from 'os';

const execFileAsync = promisify(execFile);

// ── Config ────────────────────────────────────────────────────────────────────
const YTDLP_CANDIDATES = [
  '/home/runner/workspace/.pythonlibs/bin/yt-dlp',
  '/home/runner/.local/bin/yt-dlp',
  '/usr/local/bin/yt-dlp',
];

const YTDLP = (() => {
  for (const p of YTDLP_CANDIDATES) { if (existsSync(p)) return p; }
  return YTDLP_CANDIDATES[0];
})();

const OPENCLAW_DIR = join(os.homedir(), '.openclaw');
const YT_COOKIES  = join(OPENCLAW_DIR, 'cookies', 'youtube.txt');
const SP_COOKIES  = join(OPENCLAW_DIR, 'cookies', 'spotify.txt');
const DOWNLOAD_DIR = join(OPENCLAW_DIR, 'media-downloads');

function cookiesArgs(f) { return existsSync(f) ? ['--cookies', f] : []; }

function fmtDuration(secs) {
  const n = Number(secs);
  if (!n) return 'unknown';
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}
function fmtViews(n) {
  const v = Number(n);
  if (!v) return 'unknown';
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
}

async function run(args, timeout = 30_000) {
  try {
    const { stdout, stderr } = await execFileAsync(YTDLP, args, {
      timeout, maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env, PYTHONPATH: '', PYTHONIOENCODING: 'utf-8' },
    });
    return { ok: true, stdout: stdout || '', stderr: stderr || '' };
  } catch (err) {
    return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

function textContent(text) {
  return { content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text, null, 2) }] };
}

// ── Tool implementations ──────────────────────────────────────────────────────

async function doYoutubeSearch({ query, limit }) {
  const n = Math.min(Math.max(1, Number(limit) || 5), 10);
  const res = await run([
    '--flat-playlist', '--no-download',
    '--print', '%(id)s|%(title)s|%(duration)s|%(channel)s|%(view_count)s',
    ...cookiesArgs(YT_COOKIES),
    `ytsearch${n}:${query}`,
  ]);

  const lines = res.stdout.trim().split('\n').filter(Boolean);
  if (!lines.length) return { error: 'No results found', details: res.stderr.slice(0, 200) };

  const results = lines.map(line => {
    const [id, title, duration, channel, views] = line.split('|');
    return {
      id: id || '',
      title: title || '(unknown)',
      url: `https://www.youtube.com/watch?v=${id}`,
      duration: fmtDuration(duration),
      channel: channel || 'unknown',
      views: fmtViews(views),
    };
  });
  return { query, count: results.length, results };
}

async function doYoutubeInfo({ url }) {
  if (!url.includes('youtube.com') && !url.includes('youtu.be')) {
    return { error: 'Please provide a valid YouTube URL' };
  }
  // Strategy 1: flat-playlist dump-single-json WITHOUT cookies
  // (cookies trigger signature-solving which causes null output on some videos)
  const res = await run(['--flat-playlist', '--dump-single-json', url]);

  let d = null;
  const raw = res.stdout.trim();
  if (raw && raw !== 'null') { try { d = JSON.parse(raw); } catch {} }

  if (d && d.id) {
    return {
      id: d.id, title: d.title,
      url: `https://www.youtube.com/watch?v=${d.id}`,
      duration: fmtDuration(d.duration),
      views: fmtViews(d.view_count),
      likes: fmtViews(d.like_count),
      channel: d.channel || d.uploader,
      uploaded: d.upload_date
        ? `${d.upload_date.slice(0,4)}-${d.upload_date.slice(4,6)}-${d.upload_date.slice(6,8)}`
        : 'unknown',
      description: (d.description || '(none)').slice(0, 400),
      thumbnail: d.thumbnail,
    };
  }

  // Strategy 2: --flat-playlist --print (no format resolution, no cookies)
  const res2 = await run([
    '--flat-playlist', '--no-download',
    '--print', '%(id)s|%(title)s|%(duration)s|%(channel)s|%(view_count)s|%(like_count)s',
    url,
  ]);
  const line = (res2.stdout.trim().split('\n')[0] || '');
  const [id, title, duration, channel, views, likes] = line.split('|');
  if (id && id !== 'NA' && id.trim()) {
    return {
      id: id.trim(), title: title || '(unknown)',
      url: `https://www.youtube.com/watch?v=${id.trim()}`,
      duration: fmtDuration(duration),
      channel: channel || 'unknown',
      views: fmtViews(views),
      likes: fmtViews(likes),
    };
  }

  // Strategy 3: YouTube oEmbed API (always works, basic info only)
  try {
    const oembed = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, {
      signal: AbortSignal.timeout(8000),
    });
    if (oembed.ok) {
      const e = await oembed.json();
      return {
        title: e.title, channel: e.author_name,
        url, thumbnail: e.thumbnail_url,
        note: 'Basic info via oEmbed (extended metadata unavailable)',
      };
    }
  } catch {}

  return { error: 'Could not fetch video info', url };
}

async function doYoutubeDownloadAudio({ url, format }) {
  if (!url.includes('youtube.com') && !url.includes('youtu.be')) {
    return { error: 'Please provide a valid YouTube URL' };
  }
  if (!existsSync(DOWNLOAD_DIR)) mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const fmt = format || 'mp3';
  const res = await run([
    '--extract-audio', '--audio-format', fmt,
    '--audio-quality', '5',
    '--no-playlist', '--ignore-errors',
    '--output', join(DOWNLOAD_DIR, '%(title)s.%(ext)s'),
    '--print', 'after_move:filepath',
    ...cookiesArgs(YT_COOKIES),
    url,
  ], 120_000);

  const filepath = (res.stdout || '').trim().split('\n').pop()?.trim();
  if (!filepath || !existsSync(filepath)) {
    return {
      error: 'Download failed',
      hint: 'Audio download may require additional solver support. Use youtube_search to get links instead.',
      details: res.stderr.slice(0, 400),
    };
  }
  return { success: true, filepath, message: `Downloaded: ${filepath}` };
}

async function doSpotifyInfo({ url }) {
  if (!url.includes('spotify.com')) return { error: 'Please provide a valid Spotify URL' };
  const res = await run([
    '--dump-single-json', '--no-download', '--skip-download',
    ...cookiesArgs(SP_COOKIES), url,
  ]);
  if (res.ok && res.stdout.trim()) {
    try {
      const d = JSON.parse(res.stdout.trim());
      return {
        title: d.title || d.track || 'unknown',
        artist: d.uploader || d.artist || 'unknown',
        album: d.album || 'unknown',
        duration: fmtDuration(d.duration),
        releaseDate: d.release_date || d.upload_date || 'unknown',
        spotifyUrl: url,
      };
    } catch {}
  }
  // Fallback: Spotify oEmbed
  try {
    const oembed = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (oembed.ok) {
      const d = await oembed.json();
      return { title: d.title || 'unknown', provider: 'Spotify', thumbnail: d.thumbnail_url, spotifyUrl: url };
    }
  } catch {}
  return { error: 'Could not fetch Spotify info', hint: 'Try spotify_search instead', url };
}

async function doSpotifySearch({ query, limit }) {
  const n = Math.min(Math.max(1, Number(limit) || 5), 10);
  const res = await run([
    '--flat-playlist', '--no-download',
    '--print', '%(id)s|%(title)s|%(duration)s|%(channel)s',
    ...cookiesArgs(YT_COOKIES),
    `ytsearchmusic${n}:${query}`,
  ]);
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  if (!lines.length) return doYoutubeSearch({ query: `${query} official audio`, limit });
  const results = lines.map(line => {
    const [id, title, duration, artist] = line.split('|');
    return { id, title, artist: artist || 'unknown', duration: fmtDuration(duration), youtubeUrl: `https://www.youtube.com/watch?v=${id}` };
  });
  return { query, count: results.length, results };
}

// ── generate_image via Pollinations AI (free, no API key) ────────────────────
async function doGenerateImage({ prompt, width, height, model, seed }) {
  const w = Math.min(Number(width) || 1024, 2048);
  const h = Math.min(Number(height) || 1024, 2048);
  const m = model || 'flux';
  const params = new URLSearchParams({ width: w, height: h, nologo: 'true', enhance: 'false', safe: 'false', model: m });
  if (seed) params.set('seed', seed);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${params}`;
  // Pollinations returns the image directly at this URL — verify reachability
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
    if (r.ok || r.status === 200) {
      return { success: true, url, prompt, model: m, width: w, height: h, note: 'Image generated via Pollinations AI (free). Share the URL to view.' };
    }
    return { error: `Pollinations returned HTTP ${r.status}`, url };
  } catch (e) {
    // Return URL anyway — Pollinations HEAD might reject, GET will work
    return { success: true, url, prompt, model: m, width: w, height: h, note: 'Image URL generated (Pollinations AI, free).' };
  }
}

// ── Plugin Entry ──────────────────────────────────────────────────────────────
export default definePluginEntry({
  id: 'media-tools',
  name: 'Media Tools',
  description: 'YouTube and Spotify search/info via yt-dlp with cookies.',

  register(api) {
    // youtube_search
    api.registerTool({
      name: 'youtube_search',
      description: 'Search YouTube for videos or music. Returns title, URL, duration, channel, views. Use for finding songs, music videos, or any YouTube content.',
      parameters: Type.Object({
        query: Type.String({ description: 'Search query e.g. "رامي صبري موال" or "Adele Hello official"' }),
        limit: Type.Optional(Type.Number({ description: 'Number of results 1-10 (default 5)' })),
      }),
      async execute(_id, params) {
        return textContent(await doYoutubeSearch(params));
      },
    });

    // youtube_info
    api.registerTool({
      name: 'youtube_info',
      description: 'Get detailed info about a YouTube video: title, duration, views, likes, channel, description, thumbnail.',
      parameters: Type.Object({
        url: Type.String({ description: 'YouTube video URL e.g. https://www.youtube.com/watch?v=...' }),
      }),
      async execute(_id, params) {
        return textContent(await doYoutubeInfo(params));
      },
    });

    // youtube_download_audio
    api.registerTool({
      name: 'youtube_download_audio',
      description: 'Download audio from a YouTube video as MP3. Returns local file path when complete.',
      parameters: Type.Object({
        url: Type.String({ description: 'YouTube video URL' }),
        format: Type.Optional(Type.Union([
          Type.Literal('mp3'), Type.Literal('m4a'), Type.Literal('opus'),
        ], { description: 'Audio format (default mp3)' })),
      }),
      async execute(_id, params) {
        return textContent(await doYoutubeDownloadAudio(params));
      },
    });

    // spotify_info
    api.registerTool({
      name: 'spotify_info',
      description: 'Get info about a Spotify track, album, or playlist (title, artist, album, duration).',
      parameters: Type.Object({
        url: Type.String({ description: 'Spotify URL e.g. https://open.spotify.com/track/...' }),
      }),
      async execute(_id, params) {
        return textContent(await doSpotifyInfo(params));
      },
    });

    // spotify_search
    api.registerTool({
      name: 'spotify_search',
      description: 'Search for music on Spotify/YouTube Music. Returns title, artist, duration, YouTube link.',
      parameters: Type.Object({
        query: Type.String({ description: 'Song or artist name e.g. "أم كلثوم" or "Ed Sheeran Shape of You"' }),
        limit: Type.Optional(Type.Number({ description: 'Number of results 1-10 (default 5)' })),
      }),
      async execute(_id, params) {
        return textContent(await doSpotifySearch(params));
      },
    });

    // generate_image — free via Pollinations AI (no API key required)
    api.registerTool({
      name: 'generate_image',
      description: 'Generate an image for FREE using Pollinations AI. No API key needed. Returns a direct image URL. Use this when image_generate fails due to billing/quota issues.',
      parameters: Type.Object({
        prompt: Type.String({ description: 'Image description in English e.g. "a sunset over mountains, photorealistic"' }),
        width:  Type.Optional(Type.Number({ description: 'Width in pixels (default 1024, max 2048)' })),
        height: Type.Optional(Type.Number({ description: 'Height in pixels (default 1024, max 2048)' })),
        model:  Type.Optional(Type.Union([
          Type.Literal('flux'),
          Type.Literal('flux-realism'),
          Type.Literal('flux-anime'),
          Type.Literal('flux-3d'),
          Type.Literal('turbo'),
        ], { description: 'Model to use (default: flux). flux-realism for photos, flux-anime for anime, flux-3d for 3D renders' })),
        seed: Type.Optional(Type.Number({ description: 'Seed for reproducible results' })),
      }),
      async execute(_id, params) {
        return textContent(await doGenerateImage(params));
      },
    });
  },
});
