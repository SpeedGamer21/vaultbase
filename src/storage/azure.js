import { BlobServiceClient, StorageSharedKeyCredential } from '@azure/storage-blob';

export default function azure(cfg) {
  const cred = new StorageSharedKeyCredential(cfg.account_name, cfg.account_key);
  const url = cfg.blob_endpoint || `https://${cfg.account_name}.blob.${cfg.endpoint_suffix || 'core.windows.net'}`;
  const container = new BlobServiceClient(url, cred).getContainerClient(cfg.container);
  const k = (key) => [cfg.prefix?.replace(/^\/|\/$/g, ''), key].filter(Boolean).join('/');
  return {
    async put(file, key) { await container.getBlockBlobClient(k(key)).uploadFile(file, { blockSize: 8 * 1024 * 1024, concurrency: 4 }); },
    async get(key, file) { await container.getBlobClient(k(key)).downloadToFile(file); },
    async getStream(key) { return (await container.getBlobClient(k(key)).download()).readableStreamBody; },
    async del(key) { await container.getBlobClient(k(key)).deleteIfExists(); },
    async exists(key) { return container.getBlobClient(k(key)).exists(); },
  };
}
