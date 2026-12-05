import 'dotenv/config';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { redisGetCache, redisSetCache } from '../../config/redis.js';
import { Wajik, WAJIK_SOURCES, type WajikSource } from '../../providers/main.js';
import { type FastifyParams, type FastifyQuery } from '../../types/base.js';

/** `?source=` is specific to this route; FastifyQuery has no such field. */
type WajikQuery = FastifyQuery & { source?: string };

const baseUrl = process.env.WAJIKURL || 'https://wajik-anime-api.vercel.app';
const wajik = new Wajik(baseUrl);

/** Source picked by `?source=`; falls back to the first verified provider. */
function pickSource(raw?: string): WajikSource | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return WAJIK_SOURCES[0] ?? null;
  return (WAJIK_SOURCES as string[]).includes(value) ? (value as WajikSource) : null;
}

export default async function WajikRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/anime/search',
    async (request: FastifyRequest<{ Querystring: WajikQuery }>, reply: FastifyReply) => {
      reply.header('Cache-Control', `public, s-maxage=${1 * 60 * 60}, stale-while-revalidate=300`);
      const { q } = request.query;
      if (!q) return reply.status(400).send({ error: "Missing required query param: 'q'" });
      if (q.length > 1000) return reply.status(400).send({ error: 'Query string too long' });

      const source = pickSource(request.query.source);
      if (!source) {
        return reply.status(400).send({
          error: `Invalid source: '${request.query.source}'. Expected one of: ${WAJIK_SOURCES.join(', ')}`,
        });
      }

      const cacheKey = `wajik-search-${source}-${q}`;
      const cachedData = await redisGetCache(cacheKey);
      if (cachedData) return reply.status(200).send(cachedData);
      try {
        const result = await wajik.search(q, source);
        if (!result || typeof result !== 'object') {
          return reply.status(502).send({ error: 'External provider returned an invalid response(null)' });
        }
        if (result.error) {
          return reply.status(result.status as number).send({ error: result.error });
        }
        if (Array.isArray(result.data) && result.data.length > 0) {
          await redisSetCache(cacheKey, result, 168);
        }
        return reply.status(200).send(result);
      } catch (error) {
        return reply.status(500).send(error);
      }
    },
  );

  fastify.get('/anime/:id', async (request: FastifyRequest<{ Params: FastifyParams }>, reply: FastifyReply) => {
    reply.header('Cache-Control', `public, s-maxage=${1 * 60 * 60}, stale-while-revalidate=300`);
    const id = request.params.id;
    if (!id) return reply.status(400).send({ error: `Missing required path paramater: 'id'` });

    const cacheKey = `wajik-animeinfo-${id}`;
    const cachedData = await redisGetCache(cacheKey);
    if (cachedData) return reply.status(200).send(cachedData);
    try {
      const result = await wajik.fetchAnimeInfo(id);
      if (result.error) {
        return reply.status(result.status as number).send({ error: result.error });
      }
      if (!result || typeof result !== 'object') {
        return reply.status(502).send({ error: 'External provider returned an invalid response(null)' });
      }
      if (result.data !== null && Array.isArray(result.providerEpisodes) && result.providerEpisodes.length > 0) {
        const status = String(result.data.status ?? '').toLowerCase();
        const duration = status.includes('completed') || status.includes('finished') ? 0 : 4;
        await redisSetCache(cacheKey, result, duration);
      }
      return reply.status(200).send(result);
    } catch (error) {
      return reply.status(500).send(error);
    }
  });

  fastify.get(
    '/anime/:id/episodes',
    async (request: FastifyRequest<{ Params: FastifyParams }>, reply: FastifyReply) => {
      reply.header('Cache-Control', `public, s-maxage=${1 * 60 * 60}, stale-while-revalidate=300`);
      const id = request.params.id;
      if (!id) return reply.status(400).send({ error: `Missing required path paramater: 'id'` });

      const cacheKey = `wajik-episodes-${id}`;
      const cachedData = await redisGetCache(cacheKey);
      if (cachedData) return reply.status(200).send(cachedData);
      try {
        const result = await wajik.fetchEpisodes(id);
        if (result.error) {
          return reply.status(result.status as number).send({ error: result.error });
        }
        if (!result || typeof result !== 'object') {
          return reply.status(502).send({ error: 'External provider returned an invalid response(null)' });
        }
        if (Array.isArray(result.data) && result.data.length > 0) {
          await redisSetCache(cacheKey, result, 2);
        }
        return reply.status(200).send(result);
      } catch (error) {
        return reply.status(500).send(error);
      }
    },
  );

  fastify.get(
    '/sources/:episodeId',
    async (request: FastifyRequest<{ Params: FastifyParams }>, reply: FastifyReply) => {
      const episodeId = request.params.episodeId;
      if (!episodeId) {
        return reply.status(400).send({ error: `Missing required path paramater: 'episodeId'` });
      }
      const cacheKey = `wajik-sources-${episodeId}`;
      const cachedData = await redisGetCache(cacheKey);
      if (cachedData) return reply.status(200).send(cachedData);
      try {
        const result = await wajik.fetchSources(episodeId);
        if (!result || typeof result !== 'object') {
          return reply.status(502).send({ error: 'External provider returned an invalid response(null)' });
        }
        if (result.error) {
          return reply.status(result.status as number).send({ error: result.error });
        }
        if (result.data !== null && Array.isArray(result.data.sources) && result.data.sources.length > 0) {
          await redisSetCache(cacheKey, result, 1);
        }
        return reply.status(200).send(result);
      } catch (error) {
        return reply.status(500).send(error);
      }
    },
  );
}
