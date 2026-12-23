const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const path = require('path');

const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
const BUCKET = process.env.UPLOADS_BUCKET;

// Keys are `uploads/{tenantSlug}/{prefix}/{timestamp}.ext` so a tenant's
// files are both visibly and physically isolated inside the bucket.
// CloudFront `/uploads/*` behaviour continues to serve them unchanged.
async function uploadFile(tenantSlug, fileBuffer, originalName, prefix) {
  if (!tenantSlug) throw new Error('tenantSlug is required for upload');
  const ext = path.extname(originalName);
  const key = `uploads/${tenantSlug}/${prefix}/${Date.now()}${ext}`;

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: fileBuffer,
      ContentType: getMimeType(ext),
    })
  );

  return `/${key}`;
}

function getMimeType(ext) {
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
  };
  return map[ext.toLowerCase()] || 'application/octet-stream';
}

module.exports = { uploadFile };
