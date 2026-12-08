import { createServer, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createSchemaValidator } from './extension.js';
import type { Extension, DriverPort, Json, Snapshot, Tool } from './api.js';
import { canonical } from './extension.js';
export interface BridgeConnection {
  url: string;
  token: string;
}
type Declaration = Omit<Tool, 'execute'>;
type Invoke = Parameters<DriverPort['run']>[2];
interface Binding {
  nativeId: string;
  snapshot: Snapshot;
  aliases: string[];
  invoke?: Invoke;
  pending: number;
  receipts: Map<string, { key: string; result: Promise<Json> }>;
}
/** Authenticated loopback transport; consumers install the corresponding native plugin. */
export class ExtensionBridge {
  private readonly bindings = new Map<string, Binding>();
  private readonly aliases = new Map<string, string>();
  private readonly catalog: readonly Declaration[];
  private disposed = false;
  private connectionValue: BridgeConnection | undefined;
  private readonly server: Server;
  private constructor(tools: readonly Declaration[]) {
    const names = new Set<string>();
    const ajv = createSchemaValidator();
    this.catalog = tools.map(({ name, description, inputSchema }) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) || names.has(name))
        throw new Error('Invalid or conflicting bridge tool');
      if (inputSchema.type !== 'object') throw new Error('Bridge tool schema must be object');
      names.add(name);
      ajv.compile(inputSchema);
      return { name, description, inputSchema: structuredClone(inputSchema) };
    });
    this.server = createServer(async (req, res) => {
      const token = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from('Bearer ' + this.connectionValue?.token);
      if (token.length !== expected.length || !timingSafeEqual(token, expected)) {
        res.writeHead(401);
        res.end();
        return;
      }
      try {
        if (this.disposed) throw new Error('Bridge disposed');
        const path = new URL(req.url ?? '', 'http://127.0.0.1').pathname
          .split('/')
          .filter(Boolean)
          .map(decodeURIComponent);
        let result: unknown;
        if (req.method === 'GET' && path.length === 1 && path[0] === 'catalog')
          result = this.catalog;
        else {
          if (path[0] !== 'sessions' || !path[1]) throw new Error('Unknown bridge route');
          const binding = this.bindings.get(this.aliases.get(path[1]) ?? path[1]);
          if (!binding) {
            if (req.method === 'GET' && path.length === 2) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end('null');
              return;
            }
            throw new Error('Session not bound');
          }
          if (req.method === 'GET' && path.length === 2)
            result = { ...binding.snapshot, nativeId: binding.nativeId };
          else if (req.method === 'POST' && path.length === 4 && path[2] === 'tools') {
            const buffers: Buffer[] = [];
            let size = 0;
            for await (const bytes of req) {
              size += bytes.length;
              if (size > 1048576) throw new Error('Tool frame too large');
              buffers.push(Buffer.from(bytes));
            }
            const body = JSON.parse(Buffer.concat(buffers).toString()) as {
              callId?: unknown;
              input?: Json;
            };
            if (
              typeof body.callId !== 'string' ||
              !body.callId ||
              body.callId.length > 512 ||
              body.input === undefined
            )
              throw new Error('Invalid tool frame');
            const name = path[3]!;
            const key = canonical({ name, input: body.input });
            const previous = binding.receipts.get(body.callId);
            if (previous) {
              if (previous.key !== key) throw new Error('Tool identity collision');
              result = await previous.result;
            } else {
              if (!binding.invoke || !binding.snapshot.tools.some((t) => t.name === name))
                throw new Error('Tool not active for session');
              if (binding.receipts.size >= 10000) throw new Error('Tool receipt capacity reached');
              binding.pending++;
              const invoke = binding.invoke;
              const promise = Promise.resolve().then(() =>
                invoke(name, body.input!, body.callId as string),
              );
              binding.receipts.set(body.callId, { key, result: promise });
              try {
                result = await promise;
              } finally {
                binding.pending--;
              }
            }
          } else throw new Error('Unknown bridge route');
        }
        const serialized = JSON.stringify(result);
        if (serialized === undefined) throw new Error('Non-JSON bridge result');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(serialized);
      } catch {
        if (!res.headersSent) res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bridge request rejected' }));
      }
    });
    this.server.requestTimeout = 30000;
    this.server.headersTimeout = 10000;
  }
  static async listen(tools: readonly Declaration[]): Promise<ExtensionBridge> {
    const bridge = new ExtensionBridge(tools);
    await new Promise<void>((resolve, reject) => {
      bridge.server.once('error', reject);
      bridge.server.listen(0, '127.0.0.1', resolve);
    });
    const address = bridge.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing bridge address');
    bridge.connectionValue = {
      url: 'http://127.0.0.1:' + address.port,
      token: randomBytes(32).toString('base64url'),
    };
    return bridge;
  }
  connection(): BridgeConnection {
    if (!this.connectionValue || this.disposed) throw new Error('Bridge unavailable');
    return { ...this.connectionValue };
  }
  declarations(): Declaration[] {
    return structuredClone(this.catalog) as Declaration[];
  }
  validate(extension: { tools?: readonly Declaration[] }): void {
    if (this.disposed) throw new Error('Bridge disposed');
    for (const tool of extension.tools ?? []) {
      const declared = this.catalog.find((t) => t.name === tool.name);
      const definition = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
      if (!declared || canonical(declared) !== canonical(definition))
        throw new Error('Tool not declared in native bridge catalog');
    }
  }
  bind(nativeId: string, snapshot: Snapshot, aliases: string[] = []): void {
    this.validate(snapshot);
    if (!nativeId) throw new Error('Native identity required');
    const previous = this.bindings.get(nativeId);
    if (previous) {
      if (previous.snapshot.fingerprint !== snapshot.fingerprint)
        throw new Error('Bridge configuration mismatch');
      return;
    }
    for (const alias of [nativeId, ...aliases])
      if (this.aliases.has(alias)) throw new Error('Bridge identity collision');
    this.bindings.set(nativeId, {
      nativeId,
      snapshot: structuredClone(snapshot),
      aliases: [nativeId, ...aliases],
      pending: 0,
      receipts: new Map(),
    });
    for (const alias of [nativeId, ...aliases]) this.aliases.set(alias, nativeId);
  }
  activate(nativeId: string, invoke: Invoke): void {
    const binding = this.bindings.get(nativeId);
    if (!binding || binding.invoke || binding.pending) throw new Error('Bridge session not idle');
    binding.invoke = invoke;
  }
  deactivate(nativeId: string): void {
    const binding = this.bindings.get(nativeId);
    if (binding) delete binding.invoke;
  }
  release(nativeId: string): void {
    const binding = this.bindings.get(nativeId);
    if (!binding) return;
    if (binding.pending || binding.invoke) throw new Error('Bridge session in use');
    for (const alias of binding.aliases) this.aliases.delete(alias);
    this.bindings.delete(nativeId);
  }
  async dispose(options?: { force?: boolean }): Promise<void> {
    if (this.disposed) return;
    if (options?.force !== true && [...this.bindings.values()].some((b) => b.pending || b.invoke))
      throw new Error('Bridge in use');
    this.disposed = true;
    this.bindings.clear();
    this.aliases.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
export async function bridgeRequest<T>(
  connection: BridgeConnection,
  path: string,
  body?: unknown,
): Promise<T> {
  const url = new URL(connection.url);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Expected loopback bridge origin');
  const response = await fetch(connection.url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Native extension bridge rejected request');
  }
  return (await response.json()) as T;
}

export function createBridgeToolExtension(
  connection: BridgeConnection,
  tools: Snapshot['tools'],
): Extension {
  return {
    id: 'harness-control-bridge',
    version: '1',
    tools: tools.map((tool) => ({
      ...tool,
      execute: (input, context) =>
        bridgeRequest<Json>(
          connection,
          `/sessions/${encodeURIComponent(context.sessionId)}/tools/${encodeURIComponent(tool.name)}`,
          { input, callId: context.callId },
        ),
    })),
  };
}
