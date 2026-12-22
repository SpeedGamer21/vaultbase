import {
  S3Client, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, GetObjectLockConfigurationCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { streamToFile } from './index.js';
import { uploadStream } from './throttle.js';

/** Retain-until date for an object written now, or null when the volume does not use Object Lock. */
export function lockUntil(cfg, nowMs = Date.now()) {
  if (!cfg.object_lock_mode) return null;
  const days = Math.max(1, Number(cfg.object_lock_days) || 30);
  return new Date(nowMs + days * 86400000);
}

export default function s3(cfg) {
  const opts = { region: cfg.region || 'us-east-1', forcePathStyle: !!cfg.force_path_style };
  if (cfg.endpoint) opts.endpoint = cfg.endpoint;
  if (cfg.access_key_id && cfg.secret_access_key) opts.credentials = { accessKeyId: cfg.access_key_id, secretAccessKey: cfg.secret_access_key };
  if (cfg.role_arn) {
    opts.credentials = fromTemporaryCredentials({
      masterCredentials: opts.credentials,
      params: { RoleArn: cfg.role_arn, RoleSessionName: cfg.role_session_name || 'vaultbase' },
      clientConfig: { region: opts.region, ...(cfg.sts_endpoint ? { endpoint: cfg.sts_endpoint } : {}) },
    });
  }
  const client = new S3Client(opts);
  const Bucket = cfg.bucket;
  const k = (key) => [cfg.prefix?.replace(/^\/|\/$/g, ''), key].filter(Boolean).join('/');
  return {
    async put(file, key) {
      const until = lockUntil(cfg);
      const params = { Bucket, Key: k(key), Body: uploadStream(file, cfg) };
      if (until) Object.assign(params, { ObjectLockMode: cfg.object_lock_mode, ObjectLockRetainUntilDate: until, ChecksumAlgorithm: 'CRC32' });
      await new Upload({ client, params, partSize: 16 * 1024 * 1024, queueSize: 4 }).done();
      return { immutable_until: until ? until.toISOString() : null };
    },
    async getStream(key) { return (await client.send(new GetObjectCommand({ Bucket, Key: k(key) }))).Body; },
    async get(key, file) { await streamToFile(await this.getStream(key), file); },
    async del(key) { await client.send(new DeleteObjectCommand({ Bucket, Key: k(key) })); },
    async exists(key) {
      try { await client.send(new HeadObjectCommand({ Bucket, Key: k(key) })); return true; }
      catch (e) { if (e.$metadata?.httpStatusCode === 404 || e.name === 'NotFound') return false; throw e; }
    },
    /** Extra check for the volume test: Object Lock needs a bucket created with it enabled. */
    async check() {
      if (!cfg.object_lock_mode) return null;
      try {
        const r = await client.send(new GetObjectLockConfigurationCommand({ Bucket }));
        if (r.ObjectLockConfiguration?.ObjectLockEnabled !== 'Enabled') throw new Error('not enabled');
        return `Object Lock is enabled on the bucket (${cfg.object_lock_mode}, ${cfg.object_lock_days || 30} days)`;
      } catch (e) {
        throw new Error(`Object Lock is set on this volume but the bucket does not support it (${e.name || e.message}). Create the bucket with Object Lock enabled.`);
      }
    },
    close() { client.destroy(); },
  };
}
