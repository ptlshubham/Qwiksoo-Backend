// The nightly database backup: pg_dump, encrypted with BACKUP_KEY, kept in the R2 bucket in use.
// Without R2 it stays in BACKUP_DIR on this server. Getting one back: src/db/backup.ts (npm run db:backup).
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { spawn } from "child_process";
import crypto from "crypto";
import { createReadStream, createWriteStream } from "fs";
import { copyFile, mkdir, open, readdir, rename, rm, stat } from "fs/promises";
import path from "path";
import { Transform, type Readable } from "stream";
import { pipeline } from "stream/promises";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import * as redisService from "../redis/redis.service";
import { storageBucket, type Bucket } from "../storage/storage.service";

export type BackupPlace = "R2" | "SERVER";

export interface BackupFile {
  name: string;
  size: number;
  at: Date;
}

export interface LastBackup {
  name: string;
  size: number;
  at: string;
  place: BackupPlace;
}

interface Store {
  place: BackupPlace;
  save: (name: string, file: string, size: number) => Promise<void>;
  list: () => Promise<BackupFile[]>;
  remove: (name: string) => Promise<void>;
  download: (name: string, file: string) => Promise<void>;
}

const DIR = path.resolve(env.BACKUP_DIR);
const R2_FOLDER = "database-backups/";
const LAST_KEY = "backup:last";
const LAST_TTL = 90 * redisService.TTL.DAY;
const DAY_MS = 86_400_000;
/** One upload can't be larger than 5 GB. */
const MAX_UPLOAD = 4.9 * 1024 ** 3;

// The file: MAGIC, 12 bytes IV, the encrypted dump, 16 bytes tag (AES-256-GCM).
const MAGIC = Buffer.from("QWBKUP01");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;

const NAME_START = `qwiksoo-${env.NODE_ENV}-`;
const NAME = new RegExp(`^${NAME_START}(\\d{4}-\\d{2}-\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})Z\\.dump\\.enc$`);

const newName = () => `${NAME_START}${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}Z.dump.enc`;

/** null for a file that is not a backup of this environment, so clean-up never touches it. */
function dateOf(name: string): Date | null {
  const match = NAME.exec(name);
  return match && new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
}

function encryptionKey(): Buffer {
  if (!env.BACKUP_KEY) throw new Error("BACKUP_KEY is not set, so no backup can be made or opened.");
  return crypto.createHash("sha256").update(env.BACKUP_KEY).digest();
}

// ---------------------------------------------------------------- where backups are kept

const toFiles = (found: { name: string; size: number }[]): BackupFile[] =>
  found
    .flatMap(({ name, size }) => {
      const at = dateOf(name);
      return at ? [{ name, size, at }] : [];
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());

const serverStore: Store = {
  place: "SERVER",
  save: (name, file) => rename(file, path.join(DIR, name)),
  list: async () => {
    const names = await readdir(DIR).catch(() => []);
    return toFiles(await Promise.all(names.filter(dateOf).map(async (name) => ({ name, size: (await stat(path.join(DIR, name))).size }))));
  },
  remove: (name) => rm(path.join(DIR, name), { force: true }),
  download: (name, file) => copyFile(path.join(DIR, name), file),
};

const r2Store = ({ client, name: Bucket }: Bucket): Store => ({
  place: "R2",
  save: async (name, file, size) => {
    if (size > MAX_UPLOAD) throw new Error("The backup is larger than 5 GB, so it has to be uploaded in parts. backup.service.ts doesn't do that yet.");
    const Key = R2_FOLDER + name;
    await client.send(new PutObjectCommand({ Bucket, Key, Body: createReadStream(file), ContentLength: size, ContentType: "application/octet-stream" }));
    const { ContentLength } = await client.send(new HeadObjectCommand({ Bucket, Key }));
    if (ContentLength !== size) throw new Error(`The uploaded backup has ${ContentLength} bytes instead of ${size}.`);
  },
  list: async () => {
    const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket, Prefix: R2_FOLDER + NAME_START }));
    return toFiles(Contents.map(({ Key = "", Size = 0 }) => ({ name: Key.slice(R2_FOLDER.length), size: Size })));
  },
  remove: async (name) => {
    await client.send(new DeleteObjectCommand({ Bucket, Key: R2_FOLDER + name }));
  },
  download: async (name, file) => {
    const { Body } = await client.send(new GetObjectCommand({ Bucket, Key: R2_FOLDER + name }));
    await pipeline(Body as Readable, createWriteStream(file, { mode: 0o600 }));
  },
});

async function openStore(): Promise<Store> {
  const bucket = await storageBucket();
  return bucket ? r2Store(bucket) : serverStore;
}

// ---------------------------------------------------------------- making one

/** Through the environment: on the command line anyone on the server could read the password. */
function pgDumpEnv(): NodeJS.ProcessEnv {
  const url = new URL(env.DATABASE_URL);
  const { PATH, SystemRoot, HOME, TEMP } = process.env;
  return {
    PATH,
    SystemRoot,
    HOME,
    TEMP,
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get("sslmode") ?? undefined,
    PGCONNECT_TIMEOUT: "15",
  };
}

function encrypting(): Transform {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  let started = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!started) this.push(Buffer.concat([MAGIC, iv]));
      started = true;
      done(null, cipher.update(chunk));
    },
    flush(done) {
      this.push(cipher.final());
      done(null, cipher.getAuthTag());
    },
  });
}

async function dumpTo(file: string, signal?: AbortSignal): Promise<void> {
  const child = spawn(env.PG_DUMP_PATH, ["--format=custom", "--no-owner", "--no-privileges"], { env: pgDumpEnv(), stdio: ["ignore", "pipe", "pipe"], signal });
  let reason = "";
  child.stderr.on("data", (text: Buffer) => {
    reason = (reason + text.toString()).slice(-1000);
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new Error("pg_dump was not found. Install the PostgreSQL client, or set PG_DUMP_PATH.") : error)
    );
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`pg_dump stopped with code ${code}: ${reason.trim()}`))));
  });
  // Both are waited for, so the file is closed before anyone deletes it. pg_dump's own reason comes first.
  const [ended, written] = await Promise.allSettled([exited, pipeline(child.stdout, encrypting(), createWriteStream(file, { mode: 0o600 }))]);
  if (ended.status === "rejected") throw ended.reason;
  if (written.status === "rejected") throw written.reason;
}

async function removeOld(store: Store): Promise<number> {
  const before = Date.now() - env.BACKUP_KEEP_DAYS * DAY_MS;
  const old = (await store.list()).filter((file) => file.at.getTime() < before);
  for (const { name } of old) await store.remove(name);
  return old.length;
}

/** Makes a backup, then deletes the ones older than BACKUP_KEEP_DAYS. */
export async function runBackup(signal?: AbortSignal): Promise<LastBackup> {
  encryptionKey();
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  const name = newName();
  const file = path.join(DIR, `${name}.partial`);
  try {
    await dumpTo(file, signal);
    const { size } = await stat(file);
    const store = await openStore();
    await store.save(name, file, size);
    const last: LastBackup = { name, size, at: new Date().toISOString(), place: store.place };
    await redisService.set(LAST_KEY, last, LAST_TTL);
    logger.info("[backup] done", { name, size, place: store.place });
    if (store.place === "SERVER") logger.warn("[backup] kept on this server only: put the R2 integration in use to keep it somewhere else");

    // The new backup is safe, so a problem here must not run it again.
    await removeOld(store).then(
      (count) => count && logger.info(`[backup] removed ${count} old backup(s)`),
      (error: unknown) => logger.error("[backup] old backups not removed", { error })
    );
    return last;
  } finally {
    await rm(file, { force: true });
  }
}

export const getLastBackup = () => redisService.get<LastBackup>(LAST_KEY);

// ---------------------------------------------------------------- getting one back

export async function listBackups(): Promise<{ place: BackupPlace; items: BackupFile[] }> {
  const store = await openStore();
  return { place: store.place, items: await store.list() };
}

async function decrypt(from: string, to: string): Promise<void> {
  const { size } = await stat(from);
  const header = Buffer.alloc(HEADER_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  const handle = await open(from);
  try {
    await handle.read(header, 0, HEADER_BYTES, 0);
    await handle.read(tag, 0, TAG_BYTES, Math.max(0, size - TAG_BYTES));
  } finally {
    await handle.close();
  }
  if (size <= HEADER_BYTES + TAG_BYTES || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("This file is not a Qwiksoo backup.");

  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), header.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  await pipeline(createReadStream(from, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }), decipher, createWriteStream(to, { mode: 0o600 })).catch((error: unknown) => {
    // The tag doesn't match: another BACKUP_KEY, or a damaged file.
    if (!(error as NodeJS.ErrnoException).code?.startsWith("E") || (error as NodeJS.ErrnoException).code === "ERR_CRYPTO_INVALID_AUTH_TAG") {
      throw new Error("This backup can't be opened: BACKUP_KEY is not the one it was made with, or the file is damaged.");
    }
    throw error;
  });
}

/** Writes the decrypted dump into `folder`, ready for pg_restore. Returns its path. */
export async function fetchBackup(name: string, folder: string): Promise<string> {
  if (!dateOf(name)) throw new Error("That is not the name of a backup. Run the list first.");
  const target = path.resolve(folder, name.replace(/\.enc$/, ""));
  const sealed = `${target}.enc.partial`;
  const partial = `${target}.partial`;
  try {
    await (await openStore()).download(name, sealed);
    await decrypt(sealed, partial);
    await rename(partial, target);
    return target;
  } finally {
    await Promise.all([rm(sealed, { force: true }), rm(partial, { force: true })]);
  }
}
