// Annotated fixture for manifests/opengrep-classes/no-op-control.yaml (JavaScript rules).
// A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
import jwt from 'jsonwebtoken';

// --- cw-no-op-control-js ---

// ruleid: cw-no-op-control-js
export function sanitizeHtml(input) {
  return input;
}

// mutation: cw-no-op-control-js
// ok: cw-no-op-control-js
export function sanitizeHtmlFixed(input) {
  return String(input).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ruleid: cw-no-op-control-js
export function isAuthorized(user, action) {
  return true;
}

// ruleid: cw-no-op-control-js
export function verifyCsrfToken(req) {
}

// ruleid: cw-no-op-control-js
export const escapeShellArg = (arg) => arg;

// ruleid: cw-no-op-control-js
export const checkPermission = (user, perm) => {
  return true;
};

// mutation: cw-no-op-control-js
// ok: cw-no-op-control-js
export function isAuthorizedFixed(user, action) {
  return user.roles.includes(action);
}

// The name is not a control.
// ok: cw-no-op-control-js
export function identity(x) {
  return x;
}

// A control may return its argument once it has checked it.
// ok: cw-no-op-control-js
export function validateEmail(value) {
  if (!/^[^@\s]+@[^@\s]+$/.test(value)) throw new Error('invalid email');
  return value;
}

// --- cw-swallowed-verify-js ---

export function readSession(token, key) {
  let claims = null;
  try {
    // ruleid: cw-swallowed-verify-js
    claims = jwt.verify(token, key);
  } catch (e) {}
  return claims;
}

export function canEdit(user, doc) {
  try {
    // ruleid: cw-swallowed-verify-js
    authorizeEdit(user, doc);
  } catch {
    return true;
  }
  return true;
}

export function canEditFixed(user, doc) {
  try {
    // mutation: cw-swallowed-verify-js
    // ok: cw-swallowed-verify-js
    authorizeEdit(user, doc);
  } catch {
    return false;
  }
  return true;
}

export function readSessionFixed(token, key) {
  try {
    // ok: cw-swallowed-verify-js
    return jwt.verify(token, key);
  } catch (e) {
    return null;
  }
}

// The catch is empty, but nothing in the try is a check.
export function bestEffortCleanup(tmp) {
  try {
    // ok: cw-swallowed-verify-js
    tmp.removeSync();
  } catch (e) {}
}
