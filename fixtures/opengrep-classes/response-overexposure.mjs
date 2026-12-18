// Annotated fixture for manifests/opengrep-classes/response-overexposure.yaml (JavaScript rules).
// A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
import _ from 'lodash';
import bcrypt from 'bcrypt';

// --- cw-response-sensitive-field-js ---

export async function getMe(req, res) {
  const user = await User.findById(req.params.id);
  // ruleid: cw-response-sensitive-field-js
  res.json(user);
}

export async function getMeFixed(req, res) {
  const user = await User.findById(req.params.id);
  // mutation: cw-response-sensitive-field-js
  // ok: cw-response-sensitive-field-js
  res.json(_.pick(user, ['id', 'email', 'name']));
}

export async function getMeSelected(req, res) {
  const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, email: true } });
  // ok: cw-response-sensitive-field-js
  res.json(user);
}

export async function getMeFields(req, res) {
  const user = await User.findById(req.params.id);
  // ok: cw-response-sensitive-field-js
  res.json({ id: user.id, email: user.email });
}

export async function getProfile(req, res) {
  const user = await User.findById(req.params.id).select('-password');
  // ok: cw-response-sensitive-field-js
  res.json(user);
}

export async function debugAccount(req, reply) {
  const account = await accountRepository.findOneBy({ id: req.params.id });
  // ruleid: cw-response-sensitive-field-js
  reply.send({ id: account.id, hash: account.passwordHash });
}

export async function login(req, res) {
  const user = await User.findOne({ email: req.body.email });
  const matched = await bcrypt.compare(req.body.password, user.passwordHash);
  // ok: cw-response-sensitive-field-js
  res.json({ matched });
}

export async function getCurrent(req, res) {
  const currentUser = await AdminUser.findById(req.params.id);
  // ruleid: cw-response-sensitive-field-js
  res.json(currentUser);
}

export async function myKey(req, res) {
  // ruleid: cw-response-sensitive-field-js
  res.json({ key: req.currentUser.apiKey });
}

// --- cw-response-stack-trace-js ---

export function onError(err, req, res, next) {
  // ruleid: cw-response-stack-trace-js
  res.status(500).json({ error: 'Something went wrong.', stack: err.stack });
}

export function onErrorFixed(err, req, res, next) {
  console.error(err.stack);
  // mutation: cw-response-stack-trace-js
  // ok: cw-response-stack-trace-js
  res.status(500).json({ error: 'Something went wrong.' });
}

export async function GET() {
  try {
    return Response.json(await work());
  } catch (e) {
    const detail = e.stack;
    // ruleid: cw-response-stack-trace-js
    return new Response(detail, { status: 500 });
  }
}
