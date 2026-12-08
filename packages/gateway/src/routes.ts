import { withModelUsageSource } from '@hh/model-usage';
import { isPrivateTempDirectoryError } from '@hh/fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ApplicationError,
  assertDataScope,
  ChannelError,
  channelIdentitySchema,
  channelSettingsChangeSchema,
  channelDiscoverySchema,
  type JsonValue,
} from '@hh/contracts';
import { createHostStorageHandler, hostStoragePath } from './host-storage.js';
import { routeRuntime } from './runtime-routes.js';
import { routeMemoryStore } from './memory-routes.js';
import type { GatewayServices } from './ports.js';
import { requestContext, type GatewayRequest } from './nest-context.js';
import { featureRouteTemplate } from './route-template.js';

const digest = (value: string) => createHash('sha256').update(value).digest();
export function createApplicationHandler(services: GatewayServices, origin: () => string) {
  if (!services.authenticate && (!services.token || services.token.length < 32))
    throw new Error('Gateway token must contain at least 32 characters');
  const token = digest(`Bearer ${services.token}`);
  const hostStorage = services.hostStorage
    ? createHostStorageHandler(services.hostStorage)
    : undefined;
  return async (request: GatewayRequest, response: ServerResponse): Promise<void> => {
    if ((request.url ?? '').split('?', 1)[0] === hostStoragePath) {
      if (hostStorage) {
        request.routeTemplate = hostStoragePath;
        await hostStorage(request, response);
      } else {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'not_found' }));
      }
      return;
    }
    const template = featureRouteTemplate(
      request.method ?? '',
      new URL(request.url ?? '/', 'http://localhost').pathname,
    );
    if (template) request.routeTemplate = template;
    const send = (status: number, value: unknown) => {
      if (
        status >= 400 &&
        value &&
        typeof value === 'object' &&
        'error' in value &&
        typeof value.error === 'string'
      )
        request.httpErrorCode = value.error;
      response.writeHead(status);
      response.end(JSON.stringify(value));
    };
    const host = request.headers.host;
    if (!host) {
      send(400, { error: 'invalid_host' });
      return;
    }
    try {
      const url = new URL(request.url ?? '/', `http://${host}`);
      // A receiving URL authorizes only this POST. Never promote it to a session.
      const ingress =
        request.method === 'POST' &&
        /^\/v1\/connections\/([a-zA-Z0-9_-]+)\/ingest$/.exec(url.pathname);
      if (ingress && url.searchParams.has('key')) {
        if (!services.channels || !services.events || request.headers.origin)
          throw new ChannelError('unauthorized');
        const id = ingress[1]!;
        const owner = services.channels.resolveIngress(id, url.searchParams.get('key')!);
        request.context = requestContext(owner, request.requestId);
        send(200, await services.channels.receive(request.context, id, await body(request)));
        return;
      }
      // Desktop WebView calls the native bridge; browser pages never receive this bearer token.
      if (
        !services.authenticate &&
        (request.headers.origin ||
          !timingSafeEqual(token, digest(request.headers.authorization ?? '')))
      ) {
        send(401, { error: 'unauthenticated' });
        return;
      }
      let identity = services.context;
      const auth = request.headers.authorization;
      if (services.authenticate) {
        if (!auth?.startsWith('Bearer ')) {
          send(401, { error: 'unauthenticated' });
          return;
        }
        const agentId = request.headers['x-agent-id'];
        if (
          agentId !== undefined &&
          (typeof agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(agentId))
        ) {
          send(400, { error: 'invalid_agent_id' });
          return;
        }
        try {
          try {
            identity = await services.authenticate(auth.slice(7), agentId);
          } catch (error) {
            if (
              (error instanceof ApplicationError && error.code === 'unavailable') ||
              !services.authenticateNative ||
              !/^\/v1\/(runtime-extension|runtime-tools\/invoke|runtime-hook)$/.test(url.pathname)
            )
              throw error;
            identity = await services.authenticateNative(auth.slice(7), agentId);
          }
          if (agentId !== undefined && identity.scope.agentId !== agentId)
            throw new Error('agent_scope_mismatch');
        } catch (error) {
          if (error instanceof ApplicationError && error.code === 'unavailable') {
            send(503, { error: 'unavailable' });
            return;
          }
          send(401, { error: 'unauthenticated' });
          return;
        }
      }
      if (
        !identity ||
        typeof identity.principalId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,160}$/.test(identity.principalId)
      ) {
        send(401, { error: 'unauthenticated' });
        return;
      }
      assertDataScope(identity.scope);
      const context = requestContext(identity, request.requestId);
      request.context = context;
      if (
        (url.pathname === '/v1/browser/pairing' &&
          (request.method === 'GET' || request.method === 'POST')) ||
        (request.method === 'POST' && url.pathname === '/v1/browser/revoke')
      ) {
        const peer = request.socket.remoteAddress;
        if (
          !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer ?? '') ||
          !auth?.startsWith('Bearer ')
        )
          throw new ApplicationError('forbidden', 'Local desktop session required');
        if (!services.browserPairing) {
          if (request.method !== 'GET')
            throw new ApplicationError('unavailable', 'Browser extension not installed');
          send(200, { available: false, waiting: false, ready: false, connected: false });
          return;
        }
        if (request.method === 'GET') {
          send(200, await services.browserPairing.state(context));
          return;
        }
        if (url.pathname.endsWith('/revoke')) {
          const value =
            Number(request.headers['content-length'] ?? 0) > 0 ||
            request.headers['transfer-encoding']
              ? await body(request)
              : {};
          if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            ('repair' in value && typeof value.repair !== 'boolean')
          )
            throw new ApplicationError('invalid_request', 'Invalid browser pairing reset');
          await services.browserPairing.revoke(context, 'repair' in value && value.repair === true);
          send(200, { revoked: true });
        } else {
          const value = await body(request);
          if (
            !value ||
            typeof value !== 'object' ||
            !('language' in value) ||
            (value.language !== 'en' && value.language !== 'zh-CN')
          )
            throw new ApplicationError('invalid_request', 'Invalid display language');
          send(200, await services.browserPairing.issue(context, auth.slice(7), value.language));
        }
        return;
      }
      if (
        url.pathname === '/v1/background-budget' &&
        ['GET', 'POST'].includes(request.method ?? '')
      ) {
        if (!services.backgroundBudget)
          throw new ApplicationError('unavailable', 'Background budget unavailable');
        send(
          200,
          request.method === 'POST'
            ? await services.backgroundBudget.update(
                context,
                (await body(request)) as import('@hh/contracts').BackgroundBudgetUpdate,
              )
            : await services.backgroundBudget.snapshot(context),
        );
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/background-budget/notification') {
        if (!services.backgroundBudget)
          throw new ApplicationError('unavailable', 'Background budget unavailable');
        const input = (await body(request)) as { cycleStart?: unknown };
        if (
          !input ||
          typeof input.cycleStart !== 'string' ||
          !Number.isFinite(Date.parse(input.cycleStart))
        )
          throw new ApplicationError('invalid_request', 'Valid budget cycle required');
        send(200, {
          claimed: await services.backgroundBudget.claimPauseNotification(
            context,
            input.cycleStart,
          ),
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/model-usage') {
        if (!services.modelUsage)
          throw new ApplicationError('unavailable', 'Model usage unavailable');
        send(
          200,
          await services.modelUsage.report(context, {
            startDate: url.searchParams.get('startDate') ?? '',
            endDate: url.searchParams.get('endDate') ?? '',
            utcOffsetMinutes: Number(url.searchParams.get('utcOffsetMinutes') ?? NaN),
            ...(url.searchParams.has('source')
              ? {
                  source: url.searchParams.get(
                    'source',
                  ) as import('@hh/contracts').ModelUsageSource,
                }
              : {}),
          }),
        );
        return;
      }
      if (url.pathname.startsWith('/v1/model-usage/') && services.modelObservation) {
        const observation = services.modelObservation;
        response.setHeader('Cache-Control', 'no-store');
        if (request.method === 'POST' && url.pathname === '/v1/model-usage/operations') {
          send(
            200,
            await observation.operations(
              context,
              (await body(request)) as unknown as Parameters<typeof observation.operations>[1],
            ),
          );
          return;
        }
        if (url.pathname === '/v1/model-usage/prompt-settings') {
          if (request.method === 'GET') {
            send(200, await observation.settings(context));
            return;
          }
          if (request.method === 'POST') {
            const input = await body(request);
            if (
              !input ||
              typeof input !== 'object' ||
              !('enabled' in input) ||
              typeof input.enabled !== 'boolean'
            )
              throw new ApplicationError('invalid_request', 'Invalid prompt capture setting');
            send(200, await observation.settings(context, input.enabled));
            return;
          }
        }
        const prompt = /^\/v1\/model-usage\/prompts\/([a-f0-9-]{36})$/.exec(url.pathname);
        if (request.method === 'GET' && prompt) {
          send(200, await observation.prompt(context, prompt[1]!));
          return;
        }
      }
      if (request.method === 'GET' && url.pathname === '/v1/debug/traces') {
        if (!services.debugTraces) {
          send(404, { error: 'not_found' });
          return;
        }
        send(200, await services.debugTraces.list(context));
        return;
      }
      if (url.pathname === '/v1/diagnostics/reports') {
        if (!services.authenticate) {
          send(401, { error: 'unauthenticated' });
          return;
        }
        if (request.method === 'GET') {
          send(200, {
            available: Boolean(services.diagnosticReports),
            scope: context.scope,
            principalId: context.principalId,
          });
        } else if (request.method === 'POST' && services.diagnosticReports) {
          send(
            202,
            await services.diagnosticReports.accept(context, await body(request, 5 * 1024 * 1024)),
          );
        } else {
          send(404, { error: 'not_found' });
        }
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/diagnostics/export') {
        if (!services.diagnostics) {
          send(404, { error: 'not_found' });
          return;
        }
        send(200, await services.diagnostics.export(context, await body(request)));
        return;
      }
      if (
        url.pathname === '/v1/diagnostics/upload' &&
        ['GET', 'POST'].includes(request.method ?? '')
      ) {
        if (!services.diagnostics) {
          send(404, { error: 'not_found' });
          return;
        }
        if (request.method === 'GET') send(200, services.diagnostics.status(context));
        else send(202, services.diagnostics.startUpload(context, await body(request)));
        return;
      }
      url.pathname = url.pathname.replace(/^\/v1\/chat\//, '/v1/');
      const parts = url.pathname.split('/').filter(Boolean);
      if (
        await withModelUsageSource(context, 'user', () =>
          routeMemoryStore(services, context, url, request, response),
        )
      )
        return;
      if (await routeRuntime(services, context, url, request, response, body)) return;
      if (!services.channels || !services.events) {
        send(404, { error: 'not_found' });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/delivery') {
        const model = await services.decisions?.get(context);
        send(200, {
          configured: services.events.deliveryConfigured(),
          decisionConfigured: model?.enabled ?? (await services.events.decisionConfigured(context)),
          ...(model?.processing && {
            processing: model.processing,
            ...(model.mainUnavailable && { mainUnavailable: model.mainUnavailable }),
          }),
        });
        return;
      }
      if (url.pathname === '/v1/channel-applications' && request.method === 'GET') {
        const search = url.searchParams.get('search') ?? '';
        const category = url.searchParams.get('category') ?? '';
        const cursor = url.searchParams.get('cursor') ?? '';
        if (search.length > 256 || category.length > 256 || cursor.length > 8192)
          throw new ChannelError('invalid_input');
        send(
          200,
          await services.channels.applications(context, {
            search,
            category,
            ...(cursor ? { cursor } : {}),
          }),
        );
        return;
      }
      if (url.pathname === '/v1/connections' && request.method === 'POST') {
        const value = await body(request);
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          !('pluginId' in value) ||
          !('applicationId' in value) ||
          typeof value.pluginId !== 'string' ||
          typeof value.applicationId !== 'string' ||
          value.applicationId.length > 256
        )
          throw new ChannelError('invalid_input');
        const identity = channelIdentitySchema
          .optional()
          .safeParse('identity' in value ? value.identity : undefined);
        if (!identity.success) throw new ChannelError('invalid_input');
        send(
          201,
          await services.channels.add(context, value.pluginId, value.applicationId, identity.data),
        );
        return;
      }
      if (
        parts.length === 4 &&
        parts[1] === 'connections' &&
        parts[3] === 'capabilities' &&
        request.method === 'POST'
      ) {
        const query = channelDiscoverySchema.safeParse(await body(request));
        if (!query.success) throw new ChannelError('invalid_input');
        send(200, await services.channels.discover(context, parts[2]!, query.data));
        return;
      }
      if (parts.length === 4 && parts[1] === 'connections' && parts[3] === 'settings') {
        if (request.method === 'GET') {
          send(200, await services.channels.settings(context, parts[2]!));
          return;
        }
        if (request.method === 'POST') {
          const result = channelSettingsChangeSchema.safeParse(await body(request));
          if (!result.success) throw new ChannelError('invalid_input');
          await services.channels.configure(context, parts[2]!, result.data);
          send(200, {});
          return;
        }
      }
      if (request.method === 'GET' && url.pathname === '/v1/connections') {
        send(200, await services.channels.list(context));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/connections/catalog') {
        send(200, await services.channels.catalog(context));
        return;
      }
      if (
        parts.length === 4 &&
        parts[0] === 'v1' &&
        parts[1] === 'connections' &&
        request.method === 'POST'
      ) {
        const id = parts[2]!;
        switch (parts[3]) {
          case 'start': {
            const input =
              !request.headers['transfer-encoding'] && !Number(request.headers['content-length'])
                ? {}
                : await body(request);
            const choice =
              input && typeof input === 'object' && 'choice' in input ? input.choice : undefined;
            if (choice !== undefined && (typeof choice !== 'string' || choice.length > 256))
              throw new ChannelError('invalid_input');
            send(200, await services.channels.beginConnection(context, id, choice));
            return;
          }
          case 'connect':
            send(200, await services.channels.connect(context, id));
            return;
          case 'disconnect':
            await services.channels.disconnect(context, id);
            send(200, { status: 'disconnected' });
            return;
          case 'sync':
            await services.channels.sync(context, id);
            send(200, { status: 'synced' });
            return;
          case 'ingest-url': {
            const secret = services.channels.ingressKey(context, id);
            const endpoint = new URL('/v1/connections/' + id + '/ingest', origin());
            endpoint.searchParams.set('key', secret);
            response.setHeader('Cache-Control', 'no-store');
            send(200, { url: endpoint.href });
            return;
          }
          case 'ingest':
            send(200, await services.channels.receive(context, id, await body(request)));
            return;
          case 'authorize':
            send(
              200,
              await (services.authorization
                ? services.authorization.begin(context, id)
                : services.channels.authorize(context, id)),
            );
            return;
          case 'revoke':
            if (services.authorization) {
              await services.channels.disconnect(context, id);
              await services.authorization.revoke(context, id);
            } else await services.channels.revoke(context, id);
            send(200, { status: 'revoked' });
            return;
        }
      }
      if (
        parts.length === 3 &&
        parts[0] === 'v1' &&
        parts[1] === 'authorization' &&
        request.method === 'GET'
      ) {
        send(200, {
          status: await (services.authorization
            ? services.authorization.status(context, parts[2]!)
            : services.channels.authorizationStatus(context, parts[2]!)),
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/events') {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200)
          throw new ChannelError('invalid_input');
        const cursor = url.searchParams.get('cursor');
        send(200, await services.events.list(context, { limit, ...(cursor ? { cursor } : {}) }));
        return;
      }
      // The decided events behind one Run trigger, so the Run can show what it received.
      if (
        request.method === 'GET' &&
        parts.length === 4 &&
        parts[0] === 'v1' &&
        parts[1] === 'events' &&
        parts[2] === 'batches'
      ) {
        const delivery = await services.events.getDelivery(context, parts[3]!);
        const result =
          delivery?.batch ?? (await services.events.getBatch(context, parts[3]!))?.result;
        send(result ? 200 : 404, result ?? { error: 'not_found' });
        return;
      }
      if (parts[0] === 'v1' && parts[1] === 'events' && parts[2]) {
        if (parts.length === 4 && parts[3] === 'request' && request.method === 'GET') {
          if (!(await services.events.get(context, parts[2]))) {
            send(404, { error: 'not_found' });
            return;
          }
          const batchId = url.searchParams.get('batchId') ?? undefined;
          if (batchId !== undefined && !/^[a-zA-Z0-9_-]{1,200}$/.test(batchId))
            throw new ChannelError('invalid_input');
          send(200, await services.events.getRequest(context, parts[2], batchId));
          return;
        }
        if (parts.length === 4 && parts[3] === 'deliver' && request.method === 'POST') {
          if (!(await services.events.get(context, parts[2]))) {
            send(404, { error: 'not_found' });
            return;
          }
          send(200, await services.events.deliver(context, parts[2]));
          return;
        }
        if (parts.length === 3 && request.method === 'GET') {
          const event = await services.events.get(context, parts[2]);
          send(event ? 200 : 404, event ?? { error: 'not_found' });
          return;
        }
        if (parts.length === 4 && parts[3] === 'retry' && request.method === 'POST') {
          if (!(await services.events.get(context, parts[2]))) {
            send(404, { error: 'not_found' });
            return;
          }
          send(200, await services.events.evaluate(context, parts[2]));
          return;
        }
      }
      send(404, { error: 'not_found' });
    } catch (error) {
      request.httpError = error;
      const code =
        error instanceof ChannelError || error instanceof ApplicationError
          ? error.code
          : isPrivateTempDirectoryError(error)
            ? error.code
            : 'unavailable';
      send(
        code === 'invalid_input' || code === 'invalid_request'
          ? 400
          : code === 'unauthorized' || code === 'unauthenticated'
            ? 401
            : code === 'not_found'
              ? 404
              : code === 'forbidden'
                ? 403
                : code === 'rate_limited' && template === '/v1/diagnostics/reports'
                  ? 429
                  : code === 'too_large'
                    ? 413
                    : code === 'unavailable' ||
                        code === 'unknown_outcome' ||
                        code === 'cli_install_failed' ||
                        code === 'temp_dir_unavailable'
                      ? 503
                      : 409,
        { error: code },
      );
    }
  };
}

async function body(request: IncomingMessage, reportLimit?: number): Promise<JsonValue> {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new ChannelError('invalid_input');
  const chunks: Buffer[] = [];
  let size = 0;
  // 为旧队列的可选回执预留小段空间，解析后核对扣除真实回执大小的报告字节数。
  const transportLimit = reportLimit ? reportLimit + 256 : 1024 * 1024;
  if (reportLimit && Number(request.headers['content-length']) > transportLimit)
    throw new ApplicationError('too_large', 'Diagnostic report too large');
  for await (const chunk of request.iterator({ destroyOnReturn: !reportLimit })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > transportLimit) {
      if (reportLimit) throw new ApplicationError('too_large', 'Diagnostic report too large');
      throw new ChannelError('invalid_input');
    }
    chunks.push(bytes);
  }
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonValue;
  } catch {
    throw new ChannelError('invalid_input');
  }
  if (reportLimit && size > reportLimit) {
    const metadata =
      parsed && typeof parsed === 'object' && 'delivery' in parsed ? parsed.delivery : undefined;
    if (
      !metadata ||
      size - Buffer.byteLength(',"delivery":' + JSON.stringify(metadata)) > reportLimit
    )
      throw new ApplicationError('too_large', 'Diagnostic report too large');
  }
  return parsed;
}
