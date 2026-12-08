import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import User from "../models/User.js";
import { requireAuth } from "../middleware/auth.js";

const secret = "test-only-project-manager-secret-with-more-than-32-bytes";
const originalFindById = User.findById;

afterEach(() => {
  User.findById = originalFindById;
  delete process.env.JWT_SECRET;
});

function makeToken(overrides = {}, options = {}) {
  return jwt.sign(
    { sub: "507f1f77bcf86cd799439011", ver: 0, ...overrides },
    secret,
    {
      algorithm: "HS256",
      issuer: "project-manager-api",
      audience: "project-manager-web",
      expiresIn: "5m",
      ...options
    }
  );
}

async function runAuth(token, user) {
  process.env.JWT_SECRET = secret;
  User.findById = async () => user;
  const req = { cookies: token ? { pm_token: token } : {}, get: () => undefined };
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
  let nextCalled = false;
  await requireAuth(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

const activeUser = () => ({
  _id: "507f1f77bcf86cd799439011",
  active: true,
  tokenVersion: 0,
  role: "manager"
});

test("rejects requests without a session token", async () => {
  const result = await runAuth(null, activeUser());
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.nextCalled, false);
});

test("accepts a valid session and attaches the current database user", async () => {
  const user = activeUser();
  const result = await runAuth(makeToken(), user);
  assert.equal(result.nextCalled, true);
  assert.equal(result.req.user, user);
});

test("rejects a session after its token version has been revoked", async () => {
  const user = activeUser();
  user.tokenVersion = 1;
  const result = await runAuth(makeToken({ ver: 0 }), user);
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.nextCalled, false);
});

test("rejects disabled accounts even when their token signature is valid", async () => {
  const user = activeUser();
  user.active = false;
  const result = await runAuth(makeToken(), user);
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.nextCalled, false);
});

test("rejects tokens signed for another issuer or audience", async () => {
  const user = activeUser();
  const result = await runAuth(makeToken({}, { issuer: "untrusted-issuer" }), user);
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.nextCalled, false);
});
