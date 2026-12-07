import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CoreDispatch } from '../core/dispatch.js';
import { createMcpServer, mcpCredentialFor } from './adapter.js';
import { createLogger } from '../config.js';

const log = createLogger('mcp-sse');

const MAX_SESSIONS = 10;

interface ActiveSession {
  transport: SSEServerTransport;
  server: Server;
  createdAt: string;
  owner: { userId: string; role: string; name: string };
}

export interface SseSessionManager {
  getSessionCount(): number;
  closeAll(): Promise<void>;
}

/**
 * Register SSE MCP transport routes on the Fastify server.
 *
 * GET /sse      , establish SSE stream (returns event stream with session ID)
 * POST /messages, receive JSON-RPC messages from client
 *
 * Each SSE connection gets its own MCP Server instance sharing the same
 * CoreDispatch. Sessions are tracked and cleaned up on disconnect.
 */
export function registerSseRoutes(app: FastifyInstance, dispatch: CoreDispatch): SseSessionManager {
  const sessions = new Map<string, ActiveSession>();

  // GET /sse, establish SSE connection
  app.get('/sse', async (req: FastifyRequest, reply: FastifyReply) => {
    if (sessions.size >= MAX_SESSIONS) {
      return reply.status(503).send({ error: 'Too many active SSE sessions' });
    }

    // Take over the response from Fastify
    reply.hijack();

    const raw: ServerResponse = reply.raw;
    const transport = new SSEServerTransport('/messages', raw);
    // B5: the credential the onRequest hook resolved decides which tools this
    // caller may use. A request that resolved no principal carries none into
    // the bind site, which refuses every tool that requires one, instead of
    // this route naming the system partition for it.
    const server = createMcpServer(dispatch, req.principal?.userId ?? '', mcpCredentialFor(req.principal));
    const sessionId = transport.sessionId;

    transport.onclose = () => {
      if (!sessions.has(sessionId)) return; // re-entry guard: server.close() triggers onclose again
      log.info({ sessionId }, 'SSE session closed');
      sessions.delete(sessionId);
      server.close().catch((err) => {
        log.error({ err, sessionId }, 'Error closing MCP server for session');
      });
    };

    transport.onerror = (error: Error) => {
      log.error({ err: error, sessionId }, 'SSE transport error');
    };

    sessions.set(sessionId, {
      transport,
      server,
      createdAt: new Date().toISOString(),
      // F29: who opened the session. The server above is bound to this
      // caller's user and role, so only this caller may post to it.
      owner: {
        userId: req.principal?.userId ?? '',
        role: mcpCredentialFor(req.principal).role,
        // D399-1: the name is which holder of the role this is, and the
        // server above writes it into audit details.
        name: mcpCredentialFor(req.principal).name ?? '',
      },
    });

    try {
      await server.connect(transport);
      log.info({ sessionId, activeSessions: sessions.size }, 'SSE session established');
    } catch (err) {
      log.error({ err, sessionId }, 'Failed to connect MCP server to SSE transport');
      sessions.delete(sessionId);
      if (!raw.headersSent) {
        raw.writeHead(500, { 'Content-Type': 'application/json' });
      }
      raw.end(JSON.stringify({ error: 'Failed to establish MCP session' }));
    }
  });

  // POST /messages?sessionId=xxx, receive JSON-RPC messages
  app.post('/messages', async (req: FastifyRequest, reply: FastifyReply) => {
    const sessionId = (req.query as Record<string, string>).sessionId;

    if (!sessionId) {
      return reply.status(400).send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Missing sessionId query parameter' },
        id: null,
      });
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return reply.status(404).send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Unknown session' },
        id: null,
      });
    }

    // F29: a session is its creator's. The MCP server behind it was bound to
    // the creator's user and role when the stream opened, so a request that
    // names the session id acts as the creator whoever sends it. Before this
    // check any authenticated credential that learned a session id (it is
    // logged) could call tools as the session's owner, another tenant or a
    // reviewer included.
    const posterCredential = mcpCredentialFor(req.principal);
    const poster = {
      userId: req.principal?.userId ?? '',
      role: posterCredential.role,
      name: posterCredential.name ?? '',
    };
    if (
      poster.userId !== session.owner.userId ||
      poster.role !== session.owner.role ||
      poster.name !== session.owner.name
    ) {
      return reply.status(403).send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Session belongs to another credential' },
        id: null,
      });
    }

    // Let the transport handle the response directly
    reply.hijack();

    await session.transport.handlePostMessage(req.raw as IncomingMessage, reply.raw, req.body);
  });

  return {
    getSessionCount: () => sessions.size,
    closeAll: async () => {
      const closing = [...sessions.values()].map(async (s) => {
        try {
          await s.transport.close();
        } catch (err) {
          log.error({ err }, 'Error closing SSE session during shutdown');
        }
      });
      await Promise.allSettled(closing);
      sessions.clear();
    },
  };
}
