// A login lasts until the streamer logs out. Importing accounts.js again with a
// new query string loads a fresh copy, which is what a server restart does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSession, saveSession, sessionPath } from '../tools/dhamri/auth.mjs';

const OWNER = 'unit-owner';
const PASS = 'synthetic-owner-password';
let boots = 0;

async function boot({ dir, secret, pass = PASS }) {
  process.env.DATA_DIR = dir;
  if (secret) process.env.AUTH_SECRET = secret;
  else delete process.env.AUTH_SECRET;
  const accounts = await import(`../server/accounts.js?boot=${++boots}`);
  await accounts.seedAdmin(OWNER, pass);
  return accounts;
}

const newDir = () => mkdtemp(join(tmpdir(), 'dhamri-accounts-unit-'));
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function addStreamer(accounts, name = 'unit-streamer') {
  const { code } = accounts.createInvite(OWNER);
  assert.equal((await accounts.redeemInvite(code, name, 'synthetic-streamer-password')).name, name);
  return accounts.issueToken(name);
}

test('a login does not expire with time', async (t) => {
  const accounts = await boot({ dir: await newDir(), secret: 'unit-secret' });
  const token = accounts.issueToken(OWNER);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000 });
  assert.equal(accounts.readToken(token), OWNER);
});

test('restarting the server keeps everyone logged in', async () => {
  for (const secret of ['unit-secret', undefined]) {
    const dir = await newDir();
    const before = await boot({ dir, secret });
    const owner = before.issueToken(OWNER);
    const streamer = await addStreamer(before);
    await tick();
    const after = await boot({ dir, secret });
    assert.equal(after.readToken(owner), OWNER, `owner, AUTH_SECRET ${secret ? 'set' : 'unset'}`);
    assert.equal(after.readToken(streamer), 'unit-streamer', `streamer, AUTH_SECRET ${secret ? 'set' : 'unset'}`);
  }
});

test('the owner stays logged in when the host wipes the disk on restart', async () => {
  const owner = (await boot({ dir: await newDir(), secret: 'unit-secret' })).issueToken(OWNER);
  await tick();
  assert.equal((await boot({ dir: await newDir(), secret: 'unit-secret' })).readToken(owner), OWNER);
});

test('a new ADMIN_PASS still ends old owner logins, with or without the old disk', async () => {
  const dir = await newDir();
  const owner = (await boot({ dir, secret: 'unit-secret' })).issueToken(OWNER);
  await tick();
  for (const next of [dir, await newDir()]) {
    const after = await boot({ dir: next, secret: 'unit-secret', pass: 'rotated-owner-password' });
    assert.equal(after.readToken(owner), null);
    assert.equal(after.readToken(after.issueToken(OWNER)), OWNER);
  }
});

test('changing a password or removing an account still ends its logins', async () => {
  const accounts = await boot({ dir: await newDir(), secret: 'unit-secret' });
  const owner = accounts.issueToken(OWNER);
  const streamer = await addStreamer(accounts);
  await tick();
  assert.equal(await accounts.changePassword(OWNER, PASS, 'replacement-owner-password'), true);
  assert.equal(accounts.readToken(owner), null);
  assert.equal(accounts.readToken(accounts.issueToken(OWNER)), OWNER);
  assert.equal(accounts.readToken(streamer), 'unit-streamer');
  accounts.removeUser('unit-streamer');
  assert.equal(accounts.readToken(streamer), null);
});

test('a password the owner set on the site survives a restart, and so does that login', async () => {
  const dir = await newDir();
  const before = await boot({ dir, secret: 'unit-secret' });
  const old = before.issueToken(OWNER);
  await tick();
  await before.changePassword(OWNER, PASS, 'replacement-owner-password');
  const current = before.issueToken(OWNER);
  await tick();
  const after = await boot({ dir, secret: 'unit-secret' });
  assert.equal(after.readToken(current), OWNER);
  assert.equal(after.readToken(old), null);
  assert.equal(await after.checkPassword(OWNER, 'replacement-owner-password'), OWNER);
  assert.equal(await after.checkPassword(OWNER, PASS), null);
});

test('forged and altered tokens are refused', async () => {
  const accounts = await boot({ dir: await newDir(), secret: 'unit-secret' });
  const [, mac] = accounts.issueToken(OWNER).split('.');
  const body = Buffer.from(JSON.stringify({ u: OWNER, iat: Date.now() + 1000 })).toString('base64url');
  for (const token of [`${body}.${mac}`, `${body}.`, body, '', null]) assert.equal(accounts.readToken(token), null);
  const other = await boot({ dir: await newDir(), secret: 'another-secret' });
  assert.equal(accounts.readToken(other.issueToken(OWNER)), null);
});

test('the CMD tool only asks for a new login when the server refuses the saved one', { skip: process.platform !== 'win32' }, async () => {
  const previous = process.env.LOCALAPPDATA;
  const dir = await mkdtemp(join(tmpdir(), 'dhamri-login-unit-'));
  process.env.LOCALAPPDATA = dir;
  let status = 503;
  const relay = createServer((req, res) => res.writeHead(status, { 'Content-Type': 'application/json' }).end('{"name":"unit","room":"unit-room"}'));
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${relay.address().port}`;
  try {
    await saveSession({ name: 'unit', room: 'unit-room', token: 'synthetic-unit-session' }, { relay: url, server: 'https://media.example' });
    const saved = await readFile(sessionPath(), 'utf8');
    await assert.rejects(loadSession({}), (error) => /still saved/.test(error.message) && !/dhamri login/.test(error.message));
    status = 401;
    await assert.rejects(loadSession({}), /dhamri login/);
    status = 200;
    assert.equal((await loadSession({})).room, 'unit-room');
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
    await assert.rejects(loadSession({}), (error) => /still saved/.test(error.message) && !/dhamri login/.test(error.message));
    assert.equal(await readFile(sessionPath(), 'utf8'), saved);
  } finally {
    relay.close();
    process.env.LOCALAPPDATA = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
