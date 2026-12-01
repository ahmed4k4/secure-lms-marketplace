import { S3Client, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const env = process.env;
for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) {
  if (!env[name]) throw new Error(`Missing ${name}; load .env.local before running cleanup.`);
}
const apply = process.argv.includes('--apply');
if (apply && !process.argv.includes('--confirm=DELETE-LEGACY-HLS')) {
  throw new Error('Destructive operation blocked. Add --confirm=DELETE-LEGACY-HLS after ensuring the new transcoder is stopped.');
}
const client = new S3Client({
  region: 'auto', endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, forcePathStyle: true,
  credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
});
const prefix = 'hls/';
let token;
let count = 0;
let bytes = 0;
let page = 0;
do {
  const result = await client.send(new ListObjectsV2Command({ Bucket: env.R2_BUCKET, Prefix: prefix, ContinuationToken: token }));
  const entries = (result.Contents ?? []).filter((item) => item.Key && item.Key.startsWith(prefix));
  for (let offset = 0; offset < entries.length; offset += 1000) {
    const batch = entries.slice(offset, offset + 1000);
    count += batch.length;
    bytes += batch.reduce((total, item) => total + Number(item.Size ?? 0), 0);
    if (apply && batch.length) {
      const deleted = await client.send(new DeleteObjectsCommand({ Bucket: env.R2_BUCKET, Delete: { Objects: batch.map((item) => ({ Key: item.Key })), Quiet: true } }));
      if (deleted.Errors?.length) throw new Error(`R2 refused to delete ${deleted.Errors.length} object(s); first key: ${deleted.Errors[0]?.Key ?? '(unknown)'}`);
    }
  }
  page += 1;
  token = result.IsTruncated ? result.NextContinuationToken : undefined;
} while (token);
const human = bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(2)} MiB` : `${bytes} bytes`;
console.log(`${apply ? 'Deleted' : 'Dry run: found'} ${count} object(s) under ${prefix} (${human}), scanned ${page} page(s).`);
if (!apply && count) console.log('After verifying that no legacy transcoder is running, run again with --apply --confirm=DELETE-LEGACY-HLS to permanently delete these derived HLS/DASH objects. Original uploads are stored outside hls/ and are not touched.');
