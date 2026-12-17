// Annotated fixture for manifests/opengrep-classes/mock-in-prod.yaml (JavaScript rules).
// A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
import express from 'express';
import Fastify from 'fastify';
import Router from '@koa/router';

// --- cw-mock-import-in-source-js ---

// ruleid: cw-mock-import-in-source-js
import { fakeUsers } from './mocks/users.js';
// mutation: cw-mock-import-in-source-js
// ok: cw-mock-import-in-source-js
import { users } from './data/users.js';
// ruleid: cw-mock-import-in-source-js
import { faker } from '@faker-js/faker';
// ruleid: cw-mock-import-in-source-js
const gateway = require('../payments/gateway.mock');
import {
  orderFixture,
  // ruleid: cw-mock-import-in-source-js
} from '../test/fixtures/orders';
// A package whose name only starts with "mock".
// ok: cw-mock-import-in-source-js
import mockingbird from 'mockingbird';

const app = express();
const fastify = Fastify();
const router = new Router();

// --- cw-mock-route-constant-success-js ---

app.post('/api/transfer', (req, res) => {
  // ruleid: cw-mock-route-constant-success-js
  res.json({ ok: true });
});

app.post('/api/transfer-fixed', async (req, res) => {
  const { from, to, amount } = req.body;
  await ledger.transfer(from, to, amount);
  // mutation: cw-mock-route-constant-success-js
  // ok: cw-mock-route-constant-success-js
  res.json({ ok: true });
});

// ruleid: cw-mock-route-constant-success-js
app.put('/api/profile', (_req, res) => res.status(201).json({ success: true }));

fastify.post('/api/orders', async (request, reply) => {
  // ruleid: cw-mock-route-constant-success-js
  return { success: true };
});

router.delete('/api/account', async (ctx) => {
  // ruleid: cw-mock-route-constant-success-js
  ctx.body = { ok: true };
});

router.delete('/api/account-fixed', async (ctx) => {
  await accounts.remove(ctx.state.user.id);
  // mutation: cw-mock-route-constant-success-js
  // ok: cw-mock-route-constant-success-js
  ctx.body = { ok: true };
});

// A liveness probe answers without reading anything.
app.post('/healthz', (req, res) => {
  // ok: cw-mock-route-constant-success-js
  res.json({ status: 'ok' });
});

// A read-only route.
app.get('/api/flags', (req, res) => {
  // ok: cw-mock-route-constant-success-js
  res.json({ ok: true });
});

export async function POST() {
  // ruleid: cw-mock-route-constant-success-js
  return Response.json({ ok: true });
}

export async function PUT(request) {
  const body = await request.json();
  await save(body);
  // mutation: cw-mock-route-constant-success-js
  // ok: cw-mock-route-constant-success-js
  return Response.json({ ok: true });
}

// --- cw-hardcoded-request-user-js ---

export function devAuth(req, res, next) {
  // ruleid: cw-hardcoded-request-user-js
  req.user = { id: 1, role: 'admin' };
  next();
}

export function realAuth(req, res, next) {
  const claims = verifyJwt(req.headers.authorization);
  // mutation: cw-hardcoded-request-user-js
  // ok: cw-hardcoded-request-user-js
  req.user = { id: claims.sub, role: claims.role };
  next();
}

export function anonymous(req, res, next) {
  // ok: cw-hardcoded-request-user-js
  req.user = { role: 'guest' };
  next();
}

export function impersonate(req, res) {
  // ruleid: cw-hardcoded-request-user-js
  req.session.user = 'admin';
  res.redirect('/');
}
