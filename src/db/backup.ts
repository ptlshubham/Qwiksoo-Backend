// Run: npm run db:backup -- now | list | get <name> [folder]
import { connectPrisma, disconnectPrisma } from "../config/dbPrisma";
import { connectRedis, disconnectRedis } from "../config/redis";
import { fetchBackup, listBackups, runBackup } from "../services/backup/backup.service";

const print = (text: string): void => void process.stdout.write(`${text}\n`);
const megabytes = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MB`;

async function main([command, name, folder = "."]: string[]): Promise<void> {
  await connectPrisma();
  await connectRedis();
  if (command === "now") {
    const { name: made, size, place } = await runBackup();
    return print(`Saved ${made} (${megabytes(size)}) ${place === "R2" ? "in R2" : "on this server"}.`);
  }
  if (command === "list") {
    const { place, items } = await listBackups();
    print(`${items.length} backup(s) ${place === "R2" ? "in R2" : "on this server"}`);
    for (const item of items) print(`  ${item.name}  ${megabytes(item.size)}`);
    return;
  }
  if (command === "get" && name) {
    const file = await fetchBackup(name, folder);
    return print(`Decrypted to ${file}\nIt is not encrypted any more: delete it when you are done.`);
  }
  print("Use: npm run db:backup -- now | list | get <name> [folder]");
  process.exitCode = 1;
}

main(process.argv.slice(2))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => Promise.all([disconnectPrisma(), disconnectRedis()]));
