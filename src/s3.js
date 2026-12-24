const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const sharp = require('sharp');
const path = require('path');

const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
const BUCKET = process.env.UPLOADS_BUCKET;

// Max dimensions per upload type. Images are scaled down to fit inside these
// bounds (aspect preserved, no enlargement of already-smaller images).
const MAX_DIMS = {
  beers: { width: 1200, height: 800 },
  logo:  { width: 400,  height: 200 },
};

const WEBP_QUALITY = 85;

async function uploadFile(tenantSlug, fileBuffer, originalName, prefix) {
  if (!tenantSlug) throw new Error('tenantSlug is required for upload');

  const originalExt = path.extname(originalName).toLowerCase();
  const isSvg = originalExt === '.svg';
  const isRaster = /^\.(png|jpe?g|gif|webp)$/i.test(originalExt);

  let body = fileBuffer;
  let outputExt = originalExt;
  let contentType = getMimeType(originalExt);

  if (isRaster) {
    // Resize, strip metadata, convert to WebP. WebP is universally supported
    // and typically 30-80% smaller than the source JPEG/PNG. Prevents a
    // tenant uploading a 10MB phone photo from blowing up every kiosk's
    // GPU budget (see the Raspberry Pi OOM saga).
    const dims = MAX_DIMS[prefix] || MAX_DIMS.beers;
    body = await sharp(fileBuffer)
      .rotate()
      .resize(dims.width, dims.height, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
    outputExt = '.webp';
    contentType = 'image/webp';
  }
  // SVGs pass through untouched — they're vector, resize is lossless anyway.

  const key = `uploads/${tenantSlug}/${prefix}/${Date.now()}${outputExt}`;

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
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
