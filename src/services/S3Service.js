import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";

import { v4 as uuid } from "uuid";


export default class S3Service {

  async upload(file, prefix = "products") {
    const s3 = new S3Client({
  region: "sa-east-1",
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY,
    secretAccessKey:process.env.AWS_SECRET_KEY
  }
});

const BUCKET ="onces3";

    const key = `${prefix}/${uuid()}-${file.originalname}`;

    await s3.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype
    }));

    return key;
  }

  async delete(key) {
    const s3 = new S3Client({
  region: "sa-east-1",
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY,
    secretAccessKey:process.env.AWS_SECRET_KEY
  }
});

const BUCKET = "onces3";
    await s3.send(new DeleteObjectCommand({
      Bucket: BUCKET,
      Key: key
    }));
  }

  // Guarda un archivo con la clave exacta y el cache que se le pida (se usa para el logo y el banner de las tiendas)
  async putObject({ key, body, contentType, cacheControl }) {
    const s3 = new S3Client({
      region: "sa-east-1",
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY,
        secretAccessKey: process.env.AWS_SECRET_KEY
      }
    });
    await s3.send(new PutObjectCommand({
      Bucket: "onces3",
      Key: key,
      Body: body,
      ContentType: contentType,
      ...(cacheControl ? { CacheControl: cacheControl } : {}),
    }));
    return key;
  }

  getPublicUrl(key) {
    return `https://${process.env.CLOUDFRONT_DOMAIN}/${key}`;
  }
}