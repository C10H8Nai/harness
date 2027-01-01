import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { listenLocal } from '../proc';
import type { MemberName, MemberTool } from '../types';
import { readRpc, type RpcRequest } from './localMcp';
import { memberInstructions, memberName, offered } from './memberTools';

/** agy gives a tool 180 seconds, whatever its server asks for (1.6.4, seen live): the answer to each call comes before that. */
export const RELAY_MS = 150_000;
/** The same on every turn: another name changes the tools agy tells the model, and the whole conversation is read uncached. */
const SERVER = 'harness';

const waitTool = {
  name: 'wait_member',
  description: 'Go on waiting after ask_member, reply_member or wait_member returned status waiting. Pass its wait_id. Call it again until the result arrives.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['wait_id'], properties: { wait_id: { type: 'string' } } },
};
const tools = (names?: MemberName[]) => [...offered(names), waitTool].map((tool) => ({
  ...tool,
  annotations: { readOnlyHint: tool.name.endsWith('_member'), destructiveHint: false, openWorldHint: false },
  // Otherwise agy only lists the name, and the model has to look the tool up first.
  _meta: { 'antigravity/alwaysLoad': true },
}));

/** A call the registry holds, however many calls of agy it takes to wait for its result. */
interface Wait {
  id: string;
  /** Tells the registry whether the result has reached the model. */
  received?: (ok: boolean) => void;
  /** The result, from when it is there. */
  result?: string;
  /** The call of agy that waits now. */
  slot?: { rpc: RpcRequest; timer: NodeJS.Timeout };
  /** The result went out; agy has yet to report the tool as done. */
  sent?: boolean;
}

/**
 * Teammate questions for one turn of `agy acp` (P01S15C09 D4–D6): a private MCP server on this computer, named to agy
 * when the session opens and gone with the turn. Nothing is written to the user's settings.
 */
export class GeminiMembers {
  private readonly path = '/' + randomUUID();
  private readonly http = createServer((req, res) => {
    res.on('error', () => res.destroy());
    void this.receive(req, res).catch(() => res.destroy());
  });
  private readonly waits = new Map<string, Wait>();
  private host = '';
  /** The conversation whose agent may use the tools. A subagent works in one of its own. */
  session?: string;
  /** The model has used the tools in this turn. */
  used = false;

  constructor(
    private readonly member: MemberTool,
    private readonly relayMs = RELAY_MS,
    private readonly names?: MemberName[],
  ) {}

  /** The server as `session/new` and `session/resume` take it. */
  async open(): Promise<object> {
    this.host = '127.0.0.1:' + (await listenLocal(this.http));
    return { type: 'http', name: SERVER, url: `http://${this.host}${this.path}`, headers: [] };
  }

  /** Whether agy speaks of one of these tools. */
  readonly has = (call: any): boolean => tools(this.names).some(t => call?.name === `mcp_${SERVER}_${t.name}`);

  /**
   * agy is done with one of the tools. The result has reached the model when it reports the very text that was sent;
   * that the request was answered doesn't tell.
   */
  readonly done = (call: any): void => {
    if (call?.status !== 'completed') return;
    for (const wait of this.waits.values()) if (wait.sent && wait.result === call.rawOutput) return this.end(wait, true);
  };

  /** The turn is over: whatever has not reached the model never will. */
  close(): void {
    for (const wait of [...this.waits.values()]) this.end(wait, false);
    this.http.close();
    this.http.closeAllConnections();
  }

  private end(wait: Wait, ok: boolean): void {
    if (!this.waits.delete(wait.id)) return;
    clearTimeout(wait.slot?.timer);
    wait.received?.(ok);
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rpc = await readRpc(req, res, { host: this.host, path: this.path });
    if (!rpc) return;
    const { method, params: p } = rpc;
    if (method === 'initialize') {
      rpc.send({ result: { protocolVersion: p?.protocolVersion, capabilities: { tools: {} }, instructions: memberInstructions, serverInfo: { name: SERVER, version: '1' } } });
    } else if (method === 'tools/list') rpc.send({ result: { tools: tools(this.names) } });
    else if (method === 'ping') rpc.send({ result: {} });
    else if (method !== 'tools/call') rpc.send({ error: { code: -32601, message: 'Unsupported method' } });
    else if (!this.session || p?._meta?.['antigravity.google/conversation_id'] !== this.session) reply(rpc, { error: 'Only the main agent of this chat can use this tool. Do not retry.' });
    else if (p.name === waitTool.name) this.goOn(rpc, res, p.arguments?.wait_id);
    else if (memberName(p.name, this.names)) {
      this.used = true;
      const wait: Wait = { id: randomUUID() };
      this.waits.set(wait.id, wait);
      this.hold(wait, rpc, res);
      wait.received = this.member(p.name, p.arguments, (result) => {
        if (!this.waits.has(wait.id)) return false;
        wait.result = JSON.stringify(result);
        // Between two calls it stays here for the next one.
        return !wait.slot || this.hand(wait);
      });
    } else reply(rpc, { error: 'Unknown tool' });
  }

  private goOn(rpc: RpcRequest, res: ServerResponse, id: unknown): void {
    const wait = typeof id === 'string' ? this.waits.get(id) : undefined;
    if (!wait || wait.sent) return void reply(rpc, { error: 'Nothing is waiting under this wait_id. Do not ask again.' });
    // Asked for twice, the later call gets the result.
    if (wait.slot) this.relay(wait);
    this.hold(wait, rpc, res);
    if (wait.result !== undefined) this.hand(wait);
  }

  /** Keeps a call of agy open until the result is there or its time is nearly up. */
  private hold(wait: Wait, rpc: RpcRequest, res: ServerResponse): void {
    const slot = { rpc, timer: setTimeout(() => this.relay(wait), this.relayMs) };
    wait.slot = slot;
    // agy gave the call up: the model never learns where to go on waiting.
    res.on('close', () => {
      if (!res.writableEnded && wait.slot === slot) this.end(wait, false);
    });
  }

  /** Not a result: the registry hears nothing of it, and the card goes on waiting. */
  private relay(wait: Wait): void {
    reply(this.release(wait), { status: 'waiting', wait_id: wait.id, next: 'Your teammate is still working on it. Call wait_member with this wait_id now. Do not end your turn and do not ask again.' });
  }

  private hand(wait: Wait): boolean {
    wait.sent = true;
    return say(this.release(wait), wait.result!);
  }

  private release(wait: Wait): RpcRequest {
    const { rpc, timer } = wait.slot!;
    clearTimeout(timer);
    delete wait.slot;
    return rpc;
  }
}

const say = (rpc: RpcRequest, text: string) => rpc.send({ result: { content: [{ type: 'text', text }] } });
const reply = (rpc: RpcRequest, value: object) => say(rpc, JSON.stringify(value));
