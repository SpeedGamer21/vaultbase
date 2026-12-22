import express from 'express';
import { repo } from '../db.js';
import { DB_TYPES, VOLUME_TYPES, NOTIFY_TYPES } from '../schemas.js';

export const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Router that also records route metadata for the OpenAPI document. */
export function docRouter(prefix, tag, docs) {
  const router = express.Router();
  router.vbPrefix = prefix;
  const reg = (method) => (path, meta, ...handlers) => {
    if (typeof meta === 'function') { handlers.unshift(meta); meta = {}; }
    docs.push({ method, path: prefix + path, tag, ...meta });
    router[method](path, ...handlers);
  };
  return { router, get: reg('get'), post: reg('post'), put: reg('put'), patch: reg('patch'), delete: reg('delete') };
}

// Request bodies are untrusted JSON: these turn a wrong shape into a 422 instead of a crash further down.
/** A list field: missing means empty, anything but an array is rejected. */
export function list(v, label) {
  if (v === undefined || v === null || v === '') return [];
  if (!Array.isArray(v)) throw httpError(422, `${label} must be a list`);
  return v;
}
/** A plain object field (options, retention…): missing means empty. */
export function obj(v, label) {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw httpError(422, `${label} must be an object`);
  return v;
}
/** A list of plain objects. */
export const objList = (v, label) => list(v, label).map((x) => { if (!x || typeof x !== 'object' || Array.isArray(x)) throw httpError(422, `Each entry of ${label} must be an object`); return x; });
/** A text field: numbers are accepted as text, objects and lists are not. Missing stays undefined. */
export function text(v, label, max = 1000) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' && typeof v !== 'number') throw httpError(422, `${label} must be text`);
  const s = String(v);
  if (s.length > max) throw httpError(422, `${label} is too long (max ${max})`);
  return s;
}

export function owned(table, req, id = req.params.id) {
  if (typeof id !== 'string' || !id) throw httpError(404, 'Not found');
  const row = repo.get(table, id, { org_id: req.org.id });
  if (!row) throw httpError(404, 'Not found');
  return row;
}

const secretFlags = (fields, secret) => Object.fromEntries(fields.filter((f) => f.secret).map((f) => [f.key, !!secret?.[f.key]]));

export function serializeServer(s) {
  if (!s) return null;
  const def = DB_TYPES[s.type] || { fields: [] };
  const { secret, ...rest } = s;
  return { ...rest, secrets_set: secretFlags(def.fields, secret) };
}
export function serializeVolume(v) {
  if (!v) return null;
  const def = VOLUME_TYPES[v.type] || { fields: [] };
  const { secret, ...rest } = v;
  return { ...rest, secrets_set: secretFlags(def.fields, secret) };
}
export function serializeChannel(c) {
  if (!c) return null;
  const def = NOTIFY_TYPES[c.type] || { fields: [] };
  const { secret, ...rest } = c;
  return { ...rest, secrets_set: secretFlags(def.fields, secret) };
}
export function serializeSsh(s) {
  if (!s) return null;
  const { secret, ...rest } = s;
  return { ...rest, has_password: !!secret?.password, has_private_key: !!secret?.private_key };
}
export const serializeUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, is_super_admin: u.is_super_admin, totp_enabled: u.totp_enabled, last_login_at: u.last_login_at, created_at: u.created_at, has_password: !!u.password_hash });

export function page(req, def = 50) {
  const per = Math.min(500, Math.max(1, Number(req.query.per_page) || def));
  const p = Math.max(1, Number(req.query.page) || 1);
  return { limit: per, offset: (p - 1) * per, page: p, per_page: per };
}
