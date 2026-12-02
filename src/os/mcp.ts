/**
 * Company OS connector, the MCP messages (claude_code spec
 * docs/superpowers/specs/2026-12-02-company-os-connector.md § 3, package B).
 *
 * `handleMcpRequest` is a pure function from one parsed JSON-RPC body to the HTTP answer
 * (status + JSON body, or no body for 202). Streamable HTTP with JSON responses only: no SSE,
 * no session id. It does no authentication and reads no headers: package A's bearer check runs
 * first and package C mounts both at `POST /os/mcp` (`GET`/`DELETE` → 405 there, and a body that
 * is not JSON → `mcpParseError()`).
 */
import type Database from 'better-sqlite3';
import { isPlainObject } from '../spine/json-object.js';
import { callOsTool, OS_TOOLS } from './tools.js';

export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const MCP_DEFAULT_PROTOCOL_VERSION = '2025-06-18';
export const MCP_SERVER_INFO = { name: 'company-os', version: '1.0.0' } as const;

export interface McpContext {
  db: Database.Database;
  /** ISO time; injected so tests fix the clock. */
  now: () => string;
  /** Opaque id of the sign-in (token family) making the call; the write caps count by it. */
  caller: string;
}

export interface McpHttpAnswer {
  status: 200 | 202 | 400;
  /** null = no body (202). */
  body: Record<string, unknown> | null;
}

type Id = string | number;

function rpcError(id: Id | null, code: number, message: string, status: 200 | 400 = 200): McpHttpAnswer {
  return { status, body: { jsonrpc: '2.0', id, error: { code, message } } };
}

function rpcResult(id: Id, result: Record<string, unknown>): McpHttpAnswer {
  return { status: 200, body: { jsonrpc: '2.0', id, result } };
}

/** The answer for a body that did not parse as JSON. */
export function mcpParseError(): McpHttpAnswer {
  return rpcError(null, -32700, 'Parse error', 400);
}

function validId(v: unknown): v is Id {
  return (typeof v === 'string' && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v));
}

export function handleMcpRequest(body: unknown, ctx: McpContext): McpHttpAnswer {
  if (Array.isArray(body)) return rpcError(null, -32600, 'Batch requests are not supported', 400);
  if (!isPlainObject(body) || body.jsonrpc !== '2.0') return rpcError(null, -32600, 'Invalid Request', 400);
  const hasId = Object.prototype.hasOwnProperty.call(body, 'id');
  if (typeof body.method !== 'string') {
    // We never send requests, so a client response (or any method-less body) is invalid here.
    return rpcError(hasId && validId(body.id) ? body.id : null, -32600, 'Invalid Request', 400);
  }
  if (!hasId) return { status: 202, body: null }; // a notification: notifications/initialized and any other
  if (!validId(body.id)) return rpcError(null, -32600, 'Invalid Request', 400);
  const id = body.id;
  const params = body.params;
  if (params !== undefined && !isPlainObject(params)) return rpcError(id, -32602, 'Invalid params');

  try {
    switch (body.method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        const protocolVersion = typeof asked === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
          ? asked : MCP_DEFAULT_PROTOCOL_VERSION;
        return rpcResult(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { ...MCP_SERVER_INFO } });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: OS_TOOLS.map((t) => structuredClone(t)) });
      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string') return rpcError(id, -32602, 'Invalid params');
        const result = callOsTool(ctx.db, name, params?.arguments, ctx.now(), ctx.caller);
        if (!result) return rpcError(id, -32602, 'Unknown tool'); // the name is never echoed
        return rpcResult(id, result as unknown as Record<string, unknown>);
      }
      default:
        return rpcError(id, -32601, 'Method not found');
    }
  } catch (e) {
    console.error('[os-mcp] internal error:', e instanceof Error ? e.message : 'unknown');
    return rpcError(id, -32603, 'Internal error');
  }
}
