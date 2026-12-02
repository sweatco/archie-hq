// SPDX-License-Identifier: AGPL-3.0-or-later
/** Incoming events receiver: authenticates a JSON webhook and commits its receipt before replying. */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Application, NextFunction, Request, Response } from 'express';

import { logger } from '../system/logger.js';
import { getIsShuttingDown } from '../system/shutdown.js';
import {
  bearerTokenMatches,
  signatureMatches,
  tokenMatches,
  type SignatureHeaders,
} from './authenticate.js';
import { passesFilter } from './filter.js';
import { noteRefusedDelivery } from './refusals.js';
import type { InputSecrets } from './secrets.js';
import type { IncomingStore, MatchedConsumer, ReceiveResult } from './store.js';
import type { IncomingConsumer, Input } from './types.js';

const require = createRequire(import.meta.url);
const express = require('express') as typeof import('express');

export const INCOMING_ROUTE = '/webhooks/incoming/:inputId';
/** The same callback with the input's key as its last segment, for a sender that takes only a URL. */
const INCOMING_ROUTE_WITH_KEY = `${INCOMING_ROUTE}/:token`;
export const MAX_BODY_BYTES = 1024 * 1024;

/** Where a sender posts to an input: the full URL when the deployment's public URL is configured, else the path alone. */
export function inputCallback(inputId: string): { url: string } | { path: string } {
  const path = INCOMING_ROUTE.replace(':inputId', inputId);
  const publicUrl = process.env.ARCHIE_PUBLIC_URL?.replace(/\/+$/, '');
  return publicUrl ? { url: `${publicUrl}${path}` } : { path };
}
const GENERIC_BINDING = 'generic';

export interface ReceiverServices {
  store: IncomingStore;
  secrets: InputSecrets;
  consumers: readonly IncomingConsumer[];
  maxBodyBytes?: number;
}

interface Reply {
  status: number;
  body: Record<string, string>;
}
type RawBodyParser = ReturnType<typeof express.raw>;
type BodyRead = { ok: true; body: Buffer } | { ok: false; reply: Reply };

const rejected = (status: number, error: string): Reply => ({ status, body: { error } });

/** Express refuses a malformed path before any handler runs, and its own error page carries a stack. Mounted after the route. */
export function answerIncomingRouteErrors(app: Application): void {
  app.use(
    INCOMING_ROUTE.replace('/:inputId', ''),
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const status: unknown =
        typeof error === 'object' && error !== null && 'status' in error ? error.status : null;
      if (typeof status === 'number' && status >= 400 && status < 500)
        res.status(status).json({ error: 'invalid_request' });
      else res.status(500).json({ error: 'unavailable' });
    },
  );
}

export function mountIncomingReceiver(app: Application, services: ReceiverServices): void {
  logger.plain(`Incoming events: POST ${INCOMING_ROUTE}`);
  const parseRawJson = express.raw({
    type: 'application/json',
    // A compressed body would be signed in its compressed form and could expand past the limit.
    inflate: false,
    limit: services.maxBodyBytes ?? MAX_BODY_BYTES,
  });

  app.post([INCOMING_ROUTE, INCOMING_ROUTE_WITH_KEY], async (req: Request, res: Response) => {
    let reply: Reply;
    try {
      reply = await receiveDelivery(req, res, services, parseRawJson);
    } catch (error) {
      // Storage, vault and consumer failures arrive here; their messages are safe to log.
      logger.error('incoming', 'Delivery could not be recorded', error);
      reply = rejected(503, 'unavailable');
    }
    res.status(reply.status).json(reply.body);
  });
  answerIncomingRouteErrors(app);
}

async function receiveDelivery(
  req: Request,
  res: Response,
  services: ReceiverServices,
  parseRawJson: RawBodyParser,
): Promise<Reply> {
  if (getIsShuttingDown()) return rejected(503, 'shutting_down');

  const input = services.store.input(String(req.params.inputId));
  if (!input) return rejected(404, 'unknown_input');
  if (input.state === 'deleted') return rejected(410, 'input_deleted');
  const secrets = await readSecrets(services.secrets, input);

  const proof = keyProof(req, secrets);
  if (!proof) return unauthorized(input);

  const read = await readBody(parseRawJson, req, res);
  if (!read.ok) return read.reply;

  if (proof.auth === 'signature' && !signatureMatches(read.body, proof.headers, secrets))
    return unauthorized(input);

  const text = decodeUtf8(read.body);
  if (text === null) return rejected(400, 'invalid_encoding');
  const event = parseJsonObject(text);
  if (!event) return rejected(400, 'invalid_json');
  const eventKey = req.get(proof.auth === 'signature' ? 'webhook-id' : 'idempotency-key');
  if (eventKey !== undefined && !/^[\x20-\x7e]{1,255}$/.test(eventKey))
    return rejected(400, 'invalid_event_key');

  // Shutdown may have begun while the body was still arriving.
  if (getIsShuttingDown()) return rejected(503, 'shutting_down');

  // Matching and the commit run in the same tick, so the matches are current when recorded.
  const result = services.store.receive(
    {
      inputId: input.id,
      binding: GENERIC_BINDING,
      eventKey: eventKey ?? null,
      auth: proof.auth,
      digest: createHash('sha256').update(read.body).digest('hex'),
      body: read.body,
      receivedAt: Date.now(),
    },
    matchConsumers(services.consumers, input, event),
  );
  return replyTo(input, result);
}

type KeyProof = { auth: 'url' | 'bearer' } | { auth: 'signature'; headers: SignatureHeaders };

/** How the request shows the input's key. A token is settled here, before the body is read; a signature waits for the body. */
function keyProof(req: Request, secrets: readonly string[]): KeyProof | null {
  const urlToken: unknown = req.params.token;
  if (typeof urlToken === 'string' && tokenMatches(urlToken, secrets)) return { auth: 'url' };
  if (bearerTokenMatches(req.get('authorization'), secrets)) return { auth: 'bearer' };

  const signature = req.get('webhook-signature');
  if (signature === undefined) return null;
  return {
    auth: 'signature',
    headers: {
      'webhook-id': req.get('webhook-id') ?? '',
      'webhook-timestamp': req.get('webhook-timestamp') ?? '',
      'webhook-signature': signature,
    },
  };
}

async function readSecrets(vault: InputSecrets, input: Input): Promise<string[]> {
  const stored = await Promise.all(input.secretRefs.map((ref) => vault.read(ref)));
  const secrets = stored.filter((secret) => secret !== null);
  if (secrets.length === 0) throw new Error(`Input ${input.id} has no readable secret`);
  return secrets;
}

function unauthorized(input: Input): Reply {
  noteRefusedDelivery(input.id, Date.now());
  logger.warn('incoming', `Rejected an unauthenticated delivery for input ${input.id}`);
  return rejected(401, 'unauthorized');
}

function readBody(parseRawJson: RawBodyParser, req: Request, res: Response): Promise<BodyRead> {
  return new Promise((resolve) => {
    parseRawJson(req, res, (error?: unknown) => {
      if (error !== undefined) return resolve({ ok: false, reply: bodyRejection(error) });
      const body: unknown = req.body;
      if (Buffer.isBuffer(body) && body.length > 0) return resolve({ ok: true, body });
      // The parser passes a request with no body or another media type through untouched, and reads `Content-Length: 0` as an empty buffer.
      const reply =
        Buffer.isBuffer(body) || req.is('application/json') === null
          ? rejected(400, 'empty_body')
          : rejected(415, 'unsupported_media_type');
      resolve({ ok: false, reply });
    });
  });
}

function bodyRejection(error: unknown): Reply {
  const type = typeof error === 'object' && error !== null && 'type' in error ? error.type : null;
  if (type === 'entity.too.large') return rejected(413, 'body_too_large');
  if (type === 'encoding.unsupported') return rejected(415, 'unsupported_encoding');
  return rejected(400, 'unreadable_body');
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeUtf8(body: Buffer): string | null {
  try {
    return utf8.decode(body);
  } catch {
    return null;
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message can quote the body, so only the failure itself is reported.
    return null;
  }
  return isJsonObject(value) ? value : null;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchConsumers(
  consumers: readonly IncomingConsumer[],
  input: Input,
  event: Record<string, unknown>,
): MatchedConsumer[] {
  if (!passesFilter(input.filter, event)) return [];
  return consumers.flatMap((consumer) =>
    consumer.match(input, event).map((match) => ({ kind: consumer.kind, ...match })),
  );
}

function replyTo(input: Input, result: ReceiveResult): Reply {
  switch (result.status) {
    case 'accepted':
      logger.system(`Incoming event accepted: input=${input.id} receipt=${result.receiptId}`);
      return { status: 202, body: { receipt_id: result.receiptId, status: 'accepted' } };
    case 'duplicate':
      return { status: 200, body: { receipt_id: result.receiptId, status: 'duplicate' } };
    case 'ignored':
      return {
        status: 200,
        body: { receipt_id: result.receiptId, status: 'ignored', reason: result.reason },
      };
    case 'conflict':
      logger.warn(
        'incoming',
        `Event key reused with different content: input=${input.id} receipt=${result.receiptId}`,
      );
      return { status: 409, body: { error: 'event_key_conflict', receipt_id: result.receiptId } };
    case 'full':
      logger.warn('incoming', `Inbox is full; refused a delivery for input ${input.id}`);
      return rejected(429, 'inbox_full');
    case 'deleted':
      return rejected(410, 'input_deleted');
  }
}
