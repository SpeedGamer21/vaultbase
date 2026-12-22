import fs from 'node:fs';
import { S3Client, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { streamToFile } from './index.js';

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
      await new Upload({ client, params: { Bucket, Key: k(key), Body: fs.createReadStream(file) }, partSize: 16 * 1024 * 1024, queueSize: 4 }).done();
    },
    async getStream(key) { return (await client.send(new GetObjectCommand({ Bucket, Key: k(key) }))).Body; },
    async get(key, file) { await streamToFile(await this.getStream(key), file); },
    async del(key) { await client.send(new DeleteObjectCommand({ Bucket, Key: k(key) })); },
    async exists(key) {
      try { await client.send(new HeadObjectCommand({ Bucket, Key: k(key) })); return true; }
      catch (e) { if (e.$metadata?.httpStatusCode === 404 || e.name === 'NotFound') return false; throw e; }
    },
    close() { client.destroy(); },
  };
}
