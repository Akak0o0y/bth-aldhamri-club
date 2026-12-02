// Streamer accounts: anyone with an account may broadcast and invite more
// streamers. One small JSON file (on a Railway volume in production) holds
// every account and pending invite — a friends' majlis has dozens, not
// millions. Passwords are scrypt-hashed; sessions are HMAC-signed tokens, so
// checking one needs no lookup beyond "does this account still exist".
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const DIR = process.env.DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url));
const FILE = join(DIR, 'accounts.json');
const INVITE_TTL = 7 * 24 * 60 * 60 * 1000;
// Letters/digits in any script plus _ . - and @ + so an email works as a name.
const NAME = /^[\p{L}\p{N}_.@+-]{3,64}$/u;
// Logins last until logout, so the key signing them must outlive a restart: set
// AUTH_SECRET wherever the disk is wiped. Elsewhere one is kept next to the accounts.
const SECRET = process.env.AUTH_SECRET || savedSecret();

function savedSecret() {
  const file = join(DIR, 'auth-secret');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved) return saved;
  } catch {
    // First boot: made below.
  }
  console.warn('AUTH_SECRET is not set: logins last only as long as this data folder');
  const secret = randomBytes(32).toString('hex');
  mkdirSync(DIR, { recursive: true });
  writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

// Null-prototype maps: a name like "__proto__" is just another key.
const dict = (obj) => Object.assign(Object.create(null), obj);
const db = load();

function load() {
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'));
    return { users: dict(raw.users), invites: dict(raw.invites) };
  } catch {
    return { users: dict(), invites: dict() };
  }
}

function save() {
  mkdirSync(DIR, { recursive: true });
  // Write-then-rename: a crash mid-write never leaves half a file.
  writeFileSync(`${FILE}.tmp`, JSON.stringify(db));
  renameSync(`${FILE}.tmp`, FILE);
}

const keyOf = (name) => name.normalize('NFKC').toLowerCase();
const hashOf = async (pass, salt) => (await scryptAsync(pass, salt, 32)).toString('base64');

export const validName = (name) => typeof name === 'string' && NAME.test(name);
export const validPass = (pass) => typeof pass === 'string' && pass.length >= 8 && pass.length <= 128;

// --- channels ----------------------------------------------------------------
// Every streamer broadcasts to a room of their own: their MediaMTX path, their
// chat room and their watch link (?room=). The owner keeps "majlis", the room a
// plain link opens. The rest get one made from their name — ASCII only, as
// MediaMTX paths are — with a random tail when that's empty or taken.

const MAIN_ROOM = 'majlis';

function newRoom(name) {
  const base = keyOf(name)
    .split('@')[0]
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 24)
    .replace(/^-|-$/g, '');
  const taken = new Set([MAIN_ROOM, ...Object.values(db.users).map((u) => u.room)]);
  let room = base.length >= 3 ? base : '';
  // "...-voice-<8 hex>" paths skip MediaMTX's publish check: never hand one out.
  while (!room || taken.has(room) || /-voice-[0-9a-f]{8}$/.test(room)) room = `${base || MAIN_ROOM}-${randomBytes(2).toString('hex')}`;
  return room;
}

// Accounts from before channels get theirs on first boot.
if (Object.values(db.users).some((u) => !u.room)) {
  for (const user of Object.values(db.users)) user.room ||= user.by === null ? MAIN_ROOM : newRoom(user.name);
  save();
}

export const roomOf = (name) => db.users[keyOf(name)]?.room ?? null;

async function createUser(name, pass, by = null) {
  const salt = randomBytes(16).toString('base64');
  const hash = await hashOf(pass, salt);
  const key = keyOf(name);
  if (db.users[key]) return null;
  const now = Date.now();
  const room = by === null ? MAIN_ROOM : newRoom(name);
  db.users[key] = { name, salt, hash, created: now, since: now, by, room };
  save();
  return name;
}

export async function checkPassword(name, pass) {
  if (typeof name !== 'string' || typeof pass !== 'string') return null;
  const user = db.users[keyOf(name)];
  if (!user) return null;
  const got = Buffer.from(await hashOf(pass, user.salt), 'base64');
  return timingSafeEqual(got, Buffer.from(user.hash, 'base64')) ? user.name : null;
}

// Needs the current password. Moving `since` forward signs out every other
// device; the caller hands this one a fresh token.
export async function changePassword(name, current, pass) {
  if (!(await checkPassword(name, current))) return false;
  const salt = randomBytes(16).toString('base64');
  const hash = await hashOf(pass, salt);
  const user = db.users[keyOf(name)];
  if (!user) return false; // removed while we were hashing
  Object.assign(user, { salt, hash, since: Date.now(), changed: true });
  save();
  return true;
}

// --- sessions ----------------------------------------------------------------
// A login has no end date. It stops at logout (the device drops its token), a
// password change or the account's removal.

const sign = (data) => createHmac('sha256', SECRET).update(data).digest('base64url');

// Marks which ADMIN_PASS the owner's password came from. It is the same after
// every restart, even on a wiped disk where `since` starts over, so a login
// carrying it stays good until ADMIN_PASS or the password changes.
const seedOf = (name, pass) => sign(`seed\0${keyOf(name)}\0${pass}`);
const liveSeed = (user) => (user?.seed && !user.changed ? user.seed : undefined);

export function issueToken(name) {
  const body = Buffer.from(JSON.stringify({ u: name, iat: Date.now(), seed: liveSeed(db.users[keyOf(name)]) })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readToken(token) {
  if (typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = sign(body);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    // Tokens from before `iat` existed count as issued at 0.
    const { u, iat = 0, seed } = JSON.parse(Buffer.from(body, 'base64url').toString());
    // A removed account loses its sessions too, and a session older than the
    // account's `since` (last password change, or a removed name signed up
    // again) is void, unless it carries the owner's current seed.
    const user = typeof u === 'string' ? db.users[keyOf(u)] : null;
    return user && (iat >= (user.since ?? 0) || (seed && seed === liveSeed(user))) ? user.name : null;
  } catch {
    return null;
  }
}

// --- invites -----------------------------------------------------------------

function pruneInvites() {
  const now = Date.now();
  for (const code in db.invites) if (db.invites[code].expires < now) delete db.invites[code];
}

export function createInvite(by) {
  pruneInvites();
  const code = randomBytes(9).toString('base64url');
  db.invites[code] = { by, expires: Date.now() + INVITE_TTL };
  save();
  return { code, expires: db.invites[code].expires };
}

export function getInvite(code) {
  const invite = typeof code === 'string' ? db.invites[code] : null;
  return invite && invite.expires > Date.now() ? invite : null;
}

// Single use: the invite is spent before the slow hash so two tabs can't both
// redeem it, and handed back if the name turns out to be taken.
export async function redeemInvite(code, name, pass) {
  const invite = getInvite(code);
  if (!invite) return { error: 'invite' };
  delete db.invites[code];
  const created = await createUser(name, pass, invite.by);
  if (!created) {
    db.invites[code] = invite;
    return { error: 'taken' };
  }
  return { name: created };
}

// --- owner -------------------------------------------------------------------
// The owner is the first account, the one nobody invited. Only it sees every
// account and pending invite, and only it can remove them.

export const isOwner = (name) => db.users[keyOf(name)]?.by === null;

export const listUsers = () =>
  Object.values(db.users)
    .map(({ name, by, created }) => ({ name, by, created }))
    .sort((a, b) => a.created - b.created);

// The owner stays. A removed streamer's sessions die with the account (see
// readToken), and so do the invites they handed out.
export function removeUser(name) {
  const key = keyOf(name);
  const user = db.users[key];
  if (!user || user.by === null) return false;
  delete db.users[key];
  for (const code in db.invites) if (db.invites[code].by === user.name) delete db.invites[code];
  save();
  return true;
}

export function listInvites() {
  pruneInvites();
  return Object.entries(db.invites)
    .map(([code, { by, expires }]) => ({ code, by, expires }))
    .sort((a, b) => a.expires - b.expires);
}

export function revokeInvite(code) {
  if (!getInvite(code)) return false;
  delete db.invites[code];
  save();
  return true;
}

// First boot or config update: the owner account comes from ADMIN_USER / ADMIN_PASS.
// A new ADMIN_PASS resets the owner's password and ends their logins. An ordinary
// restart changes nothing: not the logins, nor a password set on the site since.
export async function seedAdmin(name, pass) {
  if (!validName(name) || !validPass(pass)) return;
  const key = keyOf(name);
  const existingOwner = Object.values(db.users).find((u) => u.by === null);
  if (!existingOwner) {
    if (!(await createUser(name, pass))) return;
    db.users[key].seed = seedOf(name, pass);
    save();
    console.log(`created the first account: ${name}`);
    return;
  }
  const target = db.users[key] || existingOwner;
  const seed = seedOf(target.name, pass);
  if (target.seed === seed) return;
  if (!(await checkPassword(target.name, pass))) {
    const salt = randomBytes(16).toString('base64');
    const hash = await hashOf(pass, salt);
    Object.assign(target, { salt, hash, since: Date.now() });
    console.log(`synced admin password for: ${target.name}`);
  }
  Object.assign(target, { seed, changed: false });
  save();
}
