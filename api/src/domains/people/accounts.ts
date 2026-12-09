import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Db } from '../../db/adapter/types';

export interface Person {
  id: number;
  tenant_id: number;
  name: string;
  email: string;
  owner: boolean;
  tenant_operator: boolean;
}
declare global {
  namespace Express {
    interface Request {
      person?: Person;
      /** Set only after the parsed request passes the tenant console authorization policy. */
      tenantOperatorAuthorized?: boolean;
    }
  }
}

export const sessionPrefix = 'hq_person_';
export function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}
export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
export function secret() {
  return randomBytes(32).toString('base64url');
}
export function normalizeEmail(value: unknown) {
  const email = String(value ?? '')
    .trim()
    .toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    fail(400, 'Enter a valid email address');
  return email;
}
function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}
export async function authenticatePerson(db: Db, token: string) {
  return db.get<Person>(
    `SELECT p.id,p.tenant_id,p.name,p.email,p.owner,p.tenant_operator FROM people p
    JOIN person_sessions s ON s.person_id=p.id WHERE s.token_hash=? AND s.expires_at>now() AND NOT p.disabled`,
    digest(token),
  );
}
export async function login(db: Db, email: string, password: string, invite?: string) {
  if (!password || Buffer.byteLength(password) > 1024) fail(400, 'Enter a valid password');
  if (invite && (password.length < 12 || invite.length !== 43))
    fail(400, 'Use a valid invitation and a password of at least 12 characters');
  return db.withTransaction(async (tx) => {
    const row = await tx.get<Person & { password_hash: string | null }>(
      `SELECT id,name,email,tenant_id,owner,tenant_operator,password_hash FROM people
      WHERE email=? AND NOT disabled ${invite ? 'AND invite_hash=? AND invite_expires_at>now()' : ''} FOR UPDATE`,
      email,
      ...(invite ? [digest(invite)] : []),
    );
    if (invite) {
      if (!row) fail(401, 'Invalid or expired invitation');
      const salt = secret();
      const hash = await derive(password, salt);
      await tx.run(
        'UPDATE people SET password_hash=?,invite_hash=NULL,invite_expires_at=NULL WHERE id=?',
        salt + '.' + hash.toString('hex'),
        row.id,
      );
      await tx.run('DELETE FROM person_sessions WHERE person_id=?', row.id);
    } else {
      const [salt, hash] = row?.password_hash?.split('.') ?? ['missing-account', '00'.repeat(64)];
      const candidate = await derive(password, salt);
      if (!timingSafeEqual(candidate, Buffer.from(hash, 'hex')) || !row?.password_hash)
        fail(401, 'Invalid email or password');
    }
    const token = sessionPrefix + secret();
    await tx.run('DELETE FROM person_sessions WHERE person_id=? AND expires_at<=now()', row!.id);
    await tx.run(
      "INSERT INTO person_sessions(token_hash,person_id,expires_at) VALUES(?,?,now()+interval '12 hours') RETURNING person_id",
      digest(token),
      row!.id,
    );
    return token;
  });
}
