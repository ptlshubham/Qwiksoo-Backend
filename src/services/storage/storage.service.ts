// EDIT ONLY TO: change where files are kept. FILE_STORAGE=local writes under UPLOAD_DIR; r2 writes
// to the private bucket of the storage integration in use. Every file has one stable link,
// <API_PUBLIC_URL>/files/<key> (files-api.ts): it serves a local file, or redirects to a signed R2
// link cached in Redis. Store the key in the database and build the link with fileUrl(s).
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import crypto from "crypto";
import { mkdir, rm, stat, writeFile } from "fs/promises";
import path from "path";
import { env } from "../../config/env";
import { ApiError, NotFoundError, ValidationError } from "../../utils/api-errors";
import { getActiveIntegration } from "../integrations/integration.service";
import * as redisService from "../redis/redis.service";

export type FileKind = "image" | "pdf";

export interface UploadInput {
  /** The file's bytes, e.g. req.file.buffer from multer's memoryStorage. */
  data: Buffer;
  /** Where it goes, e.g. "profile-photos" or "invoices/2026". Lowercase letters, numbers, hyphens. */
  folder: string;
  /** What the caller accepts. The type comes from the bytes, never the file name. */
  kinds: FileKind[];
  maxBytes?: number;
}

export interface StoredFile {
  key: string;
  url: string;
  contentType: string;
  size: number;
}

/** Where /files/<key> sends the browser: a signed R2 link, or a file on this server's disk. */
export type FileTarget = { redirect: string; maxAgeSeconds: number } | { localPath: string };

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const URL_SECONDS = 24 * 60 * 60;
// Cached an hour less than a signed link lasts, so a redirect always lands on a link with an hour left.
const URL_CACHE_SECONDS = URL_SECONDS - 60 * 60;
const REDIRECT_MAX_AGE = 60 * 60;
const FOLDER = /^[a-z0-9-]+(\/[a-z0-9-]+)*$/;
const KEY = /^[a-z0-9-]+(\/[a-z0-9-]+)*\/[a-f0-9-]{36}\.(jpg|png|webp|pdf)$/;
const LOCAL_ROOT = path.resolve(env.UPLOAD_DIR);

const TYPES: { kind: FileKind; ext: string; contentType: string; matches: (b: Buffer) => boolean }[] = [
  { kind: "image", ext: "jpg", contentType: "image/jpeg", matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { kind: "image", ext: "png", contentType: "image/png", matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { kind: "image", ext: "webp", contentType: "image/webp", matches: (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP" },
  { kind: "pdf", ext: "pdf", contentType: "application/pdf", matches: (b) => b.toString("latin1", 0, 5) === "%PDF-" },
];

const contentTypeOf = (key: string) => TYPES.find((t) => key.endsWith(`.${t.ext}`))?.contentType ?? "application/octet-stream";

function checkKey(key: string): void {
  if (!KEY.test(key)) throw new ValidationError("Invalid file", "key");
}

export interface Bucket {
  /** Account, bucket and access key, hashed: a new bucket or key never gets an old cached link. */
  tag: string;
  name: string;
  client: S3Client;
}

let current: Bucket | null = null;

/** The R2 bucket in use, with one client kept until the settings change. null when storage isn't set up. */
export async function storageBucket(): Promise<Bucket | null> {
  const config = await getActiveIntegration("storage");
  if (!config) return null;

  const { accountId, accessKeyId, bucket: name } = config.values;
  const secret = config.secrets.secretAccessKey;
  const tag = crypto.createHash("sha256").update(`${accountId}/${name}/${accessKeyId}/${secret}`).digest("hex").slice(0, 12);
  if (current?.tag === tag) return current;

  current?.client.destroy();
  current = {
    tag,
    name,
    client: new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId, secretAccessKey: secret },
      // Sends a backup as one plain stream: R2 may refuse the checksum the SDK would add at its end.
      requestChecksumCalculation: "WHEN_REQUIRED",
    }),
  };
  return current;
}

async function bucket(): Promise<Bucket> {
  const found = await storageBucket();
  if (!found) throw new ApiError(503, "File storage is not set up yet. Please try again later.", "STORAGE_NOT_CONFIGURED");
  return found;
}

const urlCacheKey = (b: Bucket, key: string) => `file-url:${b.tag}:${key}`;

/** Checks the bytes, saves the file under a random name and returns its key and a link. */
/** Creates the local upload folder (public/) at startup, so a fresh checkout works without setup. */
export async function ensureLocalStorage(): Promise<void> {
  if (env.FILE_STORAGE === "local") await mkdir(LOCAL_ROOT, { recursive: true });
}

export async function uploadFile(input: UploadInput): Promise<StoredFile> {
  if (!FOLDER.test(input.folder)) throw new Error(`uploadFile: invalid folder "${input.folder}"`);
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!input.data.length) throw new ValidationError("The file is empty.", "file");
  if (input.data.length > maxBytes) throw new ValidationError(`The file is too big. The limit is ${Math.floor(maxBytes / 1024 / 1024)} MB.`, "file");

  const type = TYPES.find((t) => input.kinds.includes(t.kind) && t.matches(input.data));
  if (!type) {
    const allowed = input.kinds.map((k) => (k === "image" ? "a JPG, PNG or WebP image" : "a PDF")).join(" or ");
    throw new ValidationError(`Upload ${allowed}.`, "file");
  }

  const key = `${input.folder}/${crypto.randomUUID()}.${type.ext}`;
  if (env.FILE_STORAGE === "local") {
    const target = path.join(LOCAL_ROOT, key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, input.data);
  } else {
    const b = await bucket();
    // Keys are never reused, so a browser may keep the file; "private" keeps it out of shared caches.
    await b.client.send(new PutObjectCommand({ Bucket: b.name, Key: key, Body: input.data, ContentType: type.contentType, CacheControl: "private, max-age=31536000, immutable" }));
  }
  return { key, url: fileUrl(key), contentType: type.contentType, size: input.data.length };
}

/** The stable link to a file, or null for no file (e.g. a row with no photo). */
export function fileUrl(key: string): string;
export function fileUrl(key: string | null | undefined): string | null;
export function fileUrl(key: string | null | undefined): string | null {
  if (!key) return null;
  checkKey(key);
  return `${env.API_PUBLIC_URL}/files/${key}`;
}

/** For GET /files/<key>: where the file is. On R2, a link signed for 24 hours and reused from Redis. */
export async function fileTarget(key: string): Promise<FileTarget> {
  checkKey(key);
  if (env.FILE_STORAGE === "local") {
    const localPath = path.join(LOCAL_ROOT, key);
    const found = await stat(localPath).catch(() => null);
    if (!found?.isFile()) throw new NotFoundError("File not found");
    return { localPath };
  }

  const b = await bucket();
  const cached = await redisService.get<string>(urlCacheKey(b, key));
  if (cached) return { redirect: cached, maxAgeSeconds: REDIRECT_MAX_AGE };
  const url = await getSignedUrl(b.client, new GetObjectCommand({ Bucket: b.name, Key: key, ResponseContentType: contentTypeOf(key) }), { expiresIn: URL_SECONDS });
  await redisService.set(urlCacheKey(b, key), url, URL_CACHE_SECONDS);
  return { redirect: url, maxAgeSeconds: REDIRECT_MAX_AGE };
}

/** Deletes the file and its cached link. A file that is already gone is not an error. */
export async function deleteFile(key: string): Promise<void> {
  checkKey(key);
  if (env.FILE_STORAGE === "local") {
    await rm(path.join(LOCAL_ROOT, key), { force: true });
    return;
  }
  const b = await bucket();
  await b.client.send(new DeleteObjectCommand({ Bucket: b.name, Key: key }));
  await redisService.del(urlCacheKey(b, key));
}
