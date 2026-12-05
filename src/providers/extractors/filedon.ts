import { BaseClass, type ClientConfig } from '../models/base.js';
import type { ISourceBaseResponse, IVideoSource } from '../../types/base.js';

/**
 * Extractor for the "filedon" player family used by Indonesian hardsub sources
 * (oploverz/otakudesu mirrors). It is reached through an embed page such as
 * `https://filedon.co/embed/<slug>`.
 *
 * Two things make this host awkward, and both are handled here:
 *
 * 1. The page prints its own Laravel route table, which contains the literal
 *    text `media/{slug}/hls.m3u8`. A naïve `\.m3u8` search picks that route up
 *    and returns a URL that has no file behind it, so only absolute `http(s)://`
 *    URLs are considered.
 * 2. `hls_path` is `null` while the file has not been transcoded yet; the
 *    original file is served instead as a signed mp4 on S3/R2. Playback therefore
 *    falls back to mp4, and that URL only answers with a matching `Referer`,
 *    which is reported back in `headers`.
 */
export class Filedon extends BaseClass {
  /** Absolute media URL, plus the `hls_path` field the page may expose. */
  private static readonly MEDIA_REGEX = /(?:https?:)?\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/gi;
  private static readonly HLS_PATH_REGEX = /"hls_path"\s*:\s*"([^"]+)"/i;

  constructor(options: ClientConfig = { browser: 'firefox158' }) {
    super(options);
  }

  /** Undo the JSON/HTML escaping the embed page applies to its own URLs. */
  private unescape(html: string): string {
    return html
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/\\\\\//g, '/')
      .replace(/\\\//g, '/');
  }

  /**
   * Pulls the playable media URL out of an embed page.
   *
   * @param html Raw HTML of the embed page.
   * @returns `{ url, isM3u8 }`, or null when the page exposes no media.
   */
  parseMedia(html: string): { url: string; isM3u8: boolean } | null {
    const text = this.unescape(html ?? '');
    if (!text) return null;

    const hlsPath = Filedon.HLS_PATH_REGEX.exec(text)?.[1]?.trim();
    if (hlsPath && hlsPath.toLowerCase() !== 'null' && hlsPath.toLowerCase().includes('.m3u8')) {
      if (hlsPath.startsWith('//')) return { url: `https:${hlsPath}`, isM3u8: true };
      if (hlsPath.startsWith('http')) return { url: hlsPath, isM3u8: true };
    }

    let mp4 = '';
    Filedon.MEDIA_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = Filedon.MEDIA_REGEX.exec(text)) !== null) {
      let url = match[0];
      if (url.startsWith('//')) url = `https:${url}`;
      // A manifest carries every quality in one file, so it always wins.
      if (url.toLowerCase().includes('.m3u8')) return { url, isM3u8: true };
      if (!mp4) mp4 = url;
    }
    return mp4 ? { url: mp4, isM3u8: false } : null;
  }

  /**
   * Resolves one embed page into a playable source.
   *
   * The required `Referer` differs per mirror, so three candidates are tried in
   * order: the referer of the site that embeds the player, the embed origin
   * itself, and finally no referer at all.
   */
  async extract(videoUrl: URL, referer?: string): Promise<ISourceBaseResponse<IVideoSource | null>> {
    try {
      const embedOrigin = `${videoUrl.protocol}//${videoUrl.host}`;
      const candidates = [referer, `${embedOrigin}/`, ''] as string[];

      for (const ref of candidates) {
        const response = await this.client.fetch(videoUrl.href, {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            ...(ref ? { Referer: ref } : {}),
          },
        });

        if (!response.ok) continue;

        const media = this.parseMedia(await response.text());
        if (!media) continue;

        const extractedData: IVideoSource = {
          intro: { start: 0, end: 0 },
          outro: { start: 0, end: 0 },
          subtitles: [],
          sources: [
            {
              url: media.url,
              isM3u8: media.isM3u8,
              type: media.isM3u8 ? 'hls' : 'mp4',
            },
          ],
        };
        // The media host (S3/R2 or CDN) refuses requests without a matching
        // Referer: the embed that produced it is the one that works.
        extractedData.note = `Send Referer: ${ref || `${embedOrigin}/`} with the media request.`;

        return {
          data: extractedData,
          headers: { Referer: ref || `${embedOrigin}/` },
        };
      }

      return {
        data: null,
        error: 'No playable media found in the embed page',
        status: 404,
        headers: { Referer: null },
      };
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
