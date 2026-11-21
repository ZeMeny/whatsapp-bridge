import { chmod, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Create a directory and force mode 700. mkdir's mode is masked by umask, so chmod follows. */
export async function ensurePrivateDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

/** Force one file to mode 600. */
export async function ensurePrivateFile(file: string): Promise<void> {
  await chmod(file, 0o600);
}

/** Directories 700, files 600, including everything Baileys writes under the auth dir. */
export async function restrictTree(directory: string): Promise<void> {
  await chmod(directory, 0o700);
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await restrictTree(path);
        return;
      }
      await chmod(path, 0o600);
    }),
  );
}
