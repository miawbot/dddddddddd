import type { ClientOptions } from '../../config/client.js';
import type { IAnimeInfoResponse, IBaseAnime, IBaseAnimeInfo, IBaseAnimeEpisodes } from '../../types/anime.js';
import type { IBase, IResponse, ISourceBaseResponse, IVideoSource } from '../../types/base.js';
import { AnimeParser } from '../models/animeparser.js';
import { Filedon } from '../extractors/filedon.js';

/**
 * Indonesian hardsub providers, served by a wajik-anime-api instance.
 *
 * These sources burn the Indonesian subtitle into the video, so they never
 * provide a `.vtt`/`.srt` track: the point of adding them is that the picture
 * itself is already subtitled. Playback is therefore a plain media URL, which
 * is why `fetchSources` returns `subtitles: []`.
 *
 * The upstream REST shape is uniform enough to share one class:
 *
 *   GET {base}/{source}/search?q=
 *   GET {base}/{source}/anime/{seriesId}
 *   GET {base}/{source}/episode/{episodeSlug}
 *   GET {base}/{source}/server/{serverId}      (otakudesu only)
 *
 * What differs per source lives in {@link SOURCE_SHAPES}. `kuramanime` has no
 * entry on purpose: its payload shape has not been verified, and guessing it
 * would produce ids that fail silently instead of an honest error.
 */
export type WajikSource = 'otakudesu' | 'oploverz' | 'kuramanime';

interface SourceShape {
  /** Field of a search result that identifies the series. */
  seriesKey: 'slug' | 'animeId';
  /** Referer the source site expects when its embed page is fetched. */
  referer: string;
  /** True when the episode payload already carries `streamingUrl`. */
  direct: boolean;
}

const SOURCE_SHAPES: Partial<Record<WajikSource, SourceShape>> = {
  oploverz: { seriesKey: 'slug', referer: 'https://oploverz.am/', direct: true },
  otakudesu: { seriesKey: 'animeId', referer: 'https://otakudesu.cloud/', direct: false },
};

export const WAJIK_SOURCES = Object.keys(SOURCE_SHAPES) as WajikSource[];

export class Wajik extends AnimeParser {
  private readonly Filedon: Filedon;

  constructor(
    baseUrl: string = 'https://wajik-anime-api.vercel.app',
    options: ClientOptions = { browser: 'firefox158' },
  ) {
    super(baseUrl, options);
    this.Filedon = new Filedon(options);
  }

  /** Splits `source$rest` ids; null when the prefix is not a known source. */
  private splitId(id: string): { source: WajikSource; rest: string; shape: SourceShape } | null {
    const raw = String(id ?? '');
    const at = raw.indexOf('$');
    if (at < 0) return null;
    const source = raw.slice(0, at) as WajikSource;
    const rest = raw.slice(at + 1);
    const shape = SOURCE_SHAPES[source];
    if (!shape || !rest) return null;
    return { source, rest, shape };
  }

  /** `{data: {details: {...}}}` for anime/episode, `{data: {...}}` for servers. */
  private details(payload: unknown): Record<string, any> {
    const data = (payload as { data?: unknown })?.data;
    if (!data || typeof data !== 'object') return {};
    const inner = (data as { details?: unknown }).details;
    if (inner && typeof inner === 'object') return inner as Record<string, any>;
    return data as Record<string, any>;
  }

  /** Search results are wrapped one level deeper than the rest of the API. */
  private searchList(payload: unknown): any[] {
    const data = (payload as { data?: unknown })?.data;
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      const wrapped = data as Record<string, unknown>;
      for (const key of ['animeList', 'list', 'results', 'anime']) {
        if (Array.isArray(wrapped[key])) return wrapped[key] as any[];
      }
    }
    return [];
  }

  /** Episode ids are `source$slug`; the slug comes from the field or the href. */
  private episodeSlug(episode: Record<string, any>): string {
    const direct = String(episode?.episodeId ?? episode?.slug ?? '').trim();
    if (direct) return direct;
    const href = String(episode?.href ?? '')
      .split('?')[0]
      .split('#')[0]
      .replace(/\/+$/, '');
    return href ? href.slice(href.lastIndexOf('/') + 1) : '';
  }

  /** Maps the provider episode list into kenjitsu episodes. */
  private episodes(source: WajikSource, details: Record<string, any>): IBaseAnimeEpisodes[] {
    const list = Array.isArray(details?.episodeList) ? details.episodeList : [];
    const episodes: IBaseAnimeEpisodes[] = [];
    for (const entry of list) {
      const slug = this.episodeSlug(entry as Record<string, any>);
      if (!slug) continue;
      const number = Number.parseInt(String(entry?.episodeNumber ?? entry?.episode ?? ''), 10);
      episodes.push({
        episodeId: `${source}$${slug}`,
        episodeNumber: Number.isFinite(number) ? number : null,
        title: entry?.title ?? null,
        thumbnail: null,
        releasedOn: entry?.date ?? entry?.releasedOn ?? null,
        // Hardsub: every episode carries the Indonesian subtitle by definition.
        hasSub: true,
        hasDub: false,
      });
    }
    return episodes;
  }

  /**
   * Searches one hardsub source.
   *
   * @param query Keyword to search for.
   * @param source Which provider to ask (`otakudesu` by default).
   */
  async search(query: string, source: WajikSource = 'otakudesu'): Promise<IResponse<IBaseAnime[] | []>> {
    const shape = SOURCE_SHAPES[source];
    if (!source || !shape) {
      return {
        data: [],
        error: `Unknown source: '${String(source)}'. Expected one of: ${WAJIK_SOURCES.join(', ')}`,
        status: 400,
      };
    }
    if (!query) {
      return { data: [], error: 'Missing required params : query!', status: 400 };
    }
    try {
      const url = new URL(`${this.baseUrl}/${source}/search`);
      url.searchParams.set('q', query);

      const response = await this.client.fetch(url.toString(), {
        method: 'GET',
        headers: { Referer: `${this.baseUrl}/` },
      });
      if (!response.ok) {
        return { data: [], error: response.statusText, status: response.status };
      }

      const results: IBase[] = [];
      for (const item of this.searchList(await response.json())) {
        const seriesId = String(item?.[shape.seriesKey] ?? '').trim();
        const name = String(item?.title ?? item?.name ?? '').trim();
        if (!seriesId || !name) continue;
        results.push({
          id: `${source}$${seriesId}`,
          name,
          romaji: null,
          type: item?.type ?? null,
          status: item?.status ?? null,
          posterImage: item?.poster ?? item?.posterImage ?? null,
          totalEpisodes: Number.isFinite(Number(item?.episodes)) ? Number(item?.episodes) : null,
          hasSub: true,
          source,
        });
      }

      if (results.length === 0) {
        return { data: [], error: 'No results found for that query', status: 404 };
      }
      return { data: results as IBaseAnime[] };
    } catch (error) {
      return {
        data: [],
        error: error instanceof Error ? error.message : 'Unknown Error',
        status: 500,
      };
    }
  }

  /** One anime page -> detail info (used by both info and episodes routes). */
  private async fetchDetails(
    source: WajikSource,
    seriesId: string,
  ): Promise<{ details: Record<string, any>; error?: string; status?: number }> {
    const shape = SOURCE_SHAPES[source];
    if (!shape) return { details: {}, error: `Unknown source: '${source}'`, status: 400 };
    if (!seriesId) return { details: {}, error: 'Missing required params : id!', status: 400 };
    try {
      const response = await this.client.fetch(`${this.baseUrl}/${source}/anime/${encodeURIComponent(seriesId)}`, {
        method: 'GET',
        headers: { Referer: `${this.baseUrl}/` },
      });
      if (!response.ok) {
        return { details: {}, error: response.statusText, status: response.status };
      }
      return { details: this.details(await response.json()) };
    } catch (error) {
      return {
        details: {},
        error: error instanceof Error ? error.message : 'Unknown Error',
        status: 500,
      };
    }
  }

  /**
   * Fetches one series with its episode list.
   *
   * @param id `source$seriesId` as returned by {@link search}.
   */
  async fetchAnimeInfo(id: string): Promise<IAnimeInfoResponse<IBaseAnimeInfo | null>> {
    const parsed = this.splitId(id);
    if (!parsed) {
      return {
        data: null,
        providerEpisodes: [],
        error: `Invalid id. Expected 'source$seriesId' with source one of: ${WAJIK_SOURCES.join(', ')}`,
        status: 400,
      };
    }
    const { details, error, status } = await this.fetchDetails(parsed.source, parsed.rest);
    if (error) {
      return { data: null, providerEpisodes: [], error, status: status ?? 500 };
    }

    const episodes = this.episodes(parsed.source, details);
    const synopsis =
      Array.isArray(details?.synopsis?.paragraphList) && details.synopsis.paragraphList.length > 0
        ? details.synopsis.paragraphList.join('\n\n')
        : (details?.synopsis ?? null);

    const info: IBaseAnimeInfo = {
      id: `${parsed.source}$${parsed.rest}`,
      name: details?.title ?? null,
      romaji: null,
      type: details?.type ?? null,
      status: details?.status ?? null,
      posterImage: details?.poster ?? null,
      score: Number.isFinite(Number(details?.rating)) ? Number(details?.rating) : null,
      releaseDate: details?.releasedOn ?? null,
      studios: details?.studio ?? null,
      genres: Array.isArray(details?.genres) ? details.genres : null,
      synopsis: typeof synopsis === 'string' ? synopsis : null,
      totalEpisodes: episodes.length || null,
      episodes: { sub: episodes.length, dub: 0 },
      source: parsed.source,
      // Hardsub sources ship the Indonesian subtitle burned into the video.
      hasSub: true,
    };

    if (episodes.length === 0) {
      return { data: info, providerEpisodes: [], error: 'Provider episodes is empty', status: 404 };
    }
    return { data: info, providerEpisodes: episodes };
  }

  /**
   * Episode list only.
   *
   * @param id `source$seriesId` as returned by {@link search}.
   */
  async fetchEpisodes(id: string): Promise<IResponse<IBaseAnimeEpisodes[] | []>> {
    const parsed = this.splitId(id);
    if (!parsed) {
      return { data: [], error: `Invalid id. Expected 'source$seriesId'`, status: 400 };
    }
    const { details, error, status } = await this.fetchDetails(parsed.source, parsed.rest);
    if (error) return { data: [], error, status: status ?? 500 };

    const episodes = this.episodes(parsed.source, details);
    if (episodes.length === 0) {
      return { data: [], error: 'Provider episodes is empty', status: 404 };
    }
    return { data: episodes };
  }

  /**
   * First server mirror that answers, for sources without a direct stream URL.
   *
   * otakudesu returns a map of quality -> servers on the episode page and the
   * actual URL only exists behind `/server/{serverId}`.
   */
  private async serverUrl(source: WajikSource, details: Record<string, any>): Promise<string> {
    const servers = details?.server;
    if (!servers || typeof servers !== 'object') return '';
    for (const quality of ['m480p', 'm720p', 'm360p', 'default']) {
      const entries = (servers as Record<string, unknown>)[quality];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const serverId = String((entry as Record<string, any>)?.serverId ?? '').trim();
        if (!serverId) continue;
        try {
          const response = await this.client.fetch(
            `${this.baseUrl}/${source}/server/${encodeURIComponent(serverId)}`,
            { method: 'GET', headers: { Referer: `${this.baseUrl}/` } },
          );
          if (!response.ok) continue;
          const url = String(this.details(await response.json())?.url ?? '').trim();
          if (/^https?:\/\//i.test(url)) return url;
        } catch {
          // Mirror down: try the next one.
        }
      }
    }
    return '';
  }

  /**
   * Streaming sources for one episode.
   *
   * @param episodeId `source$episodeSlug` as returned by {@link fetchAnimeInfo}.
   */
  async fetchSources(episodeId: string): Promise<ISourceBaseResponse<IVideoSource | null>> {
    const parsed = this.splitId(episodeId);
    if (!parsed) {
      return {
        data: null,
        error: `Invalid episodeId. Expected 'source$episodeSlug' with source one of: ${WAJIK_SOURCES.join(', ')}`,
        status: 400,
        headers: { Referer: null },
      };
    }
    const { source, rest, shape } = parsed;

    try {
      const response = await this.client.fetch(`${this.baseUrl}/${source}/episode/${encodeURIComponent(rest)}`, {
        method: 'GET',
        headers: { Referer: `${this.baseUrl}/` },
      });
      if (!response.ok) {
        return { data: null, error: response.statusText, status: response.status, headers: { Referer: null } };
      }

      const details = this.details(await response.json());
      let url = String(details?.streamingUrl ?? '').trim();
      if (!url && !shape.direct) {
        url = await this.serverUrl(source, details);
      }
      if (!/^https?:\/\//i.test(url)) {
        return {
          data: null,
          error: 'Episode page exposes no streaming URL',
          status: 404,
          headers: { Referer: null },
        };
      }

      // Some mirrors return the media file directly; the rest hand back an
      // embed page whose player has to be read to find the file.
      let result: ISourceBaseResponse<IVideoSource | null> = await this.Filedon.extract(
        new URL(url),
        shape.referer,
      );
      if (!result.data && /\.(?:m3u8|mp4)(?:\?|$)/i.test(url)) {
        result = {
          data: {
            intro: { start: 0, end: 0 },
            outro: { start: 0, end: 0 },
            subtitles: [],
            sources: [
              {
                url,
                isM3u8: url.toLowerCase().includes('.m3u8'),
                type: url.toLowerCase().includes('.m3u8') ? 'hls' : 'mp4',
              },
            ],
          },
          headers: { Referer: shape.referer },
        };
      }
      if (!result.data) {
        return { data: null, error: result.error, status: result.status ?? 502, headers: { Referer: null } };
      }

      // Hardsub: the Indonesian subtitle is part of the picture.
      if (result.data) {
        result.data.subtitles = [];
        result.data.note =
          'Indonesian subtitle is burned into this video (hardsub); use the reported Referer for both the manifest and its segments.';
      }
      return { data: result.data, headers: result.headers, status: result.status };
    } catch (error) {
      return {
        data: null,
        error: error instanceof Error ? error.message : 'Unknown Error',
        status: 500,
        headers: { Referer: null },
      };
    }
  }
}




