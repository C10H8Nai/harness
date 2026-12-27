import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY = 256 * 1024;

export interface RpcRequest {
  method: string;
  params: any;
  /** Answers it once. False: the CLI is not listening any more. */
  send(body: object): boolean;
}

/**
 * Reads a JSON-RPC request to one of Harness's own MCP servers, which listen on this computer under a random path.
 * Undefined when it was answered here: it came from elsewhere (a page sends an Origin, a rebound name another Host), it
 * is a notification, or it is malformed.
 */
export async function readRpc(req: IncomingMessage, res: ServerResponse, at: { host: string; path: string }): Promise<RpcRequest | undefined> {
  const refuse = (status: number) => void res.writeHead(status).end();
  if (req.url !== at.path || req.headers.host !== at.host || req.headers.origin !== undefined) return refuse(404);
  if (req.method !== 'POST') return refuse(405);
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return refuse(415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > MAX_BODY) return refuse(413);
    chunks.push(chunk);
  }
  let m: any;
  try {
    m = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return refuse(400);
  }
  if (m?.jsonrpc !== '2.0') return refuse(400);
  if (m.id === undefined) return refuse(202);
  if (!(typeof m.id === 'string' && m.id.trim()) && !Number.isSafeInteger(m.id)) return refuse(400);
  return {
    method: m.method,
    params: m.params,
    send: (body) => {
      if (res.destroyed || res.writableEnded) return false;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...body }));
      return true;
    },
  };
}
