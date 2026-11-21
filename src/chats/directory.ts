import { readFile, writeFile } from "node:fs/promises";
import { ensurePrivateFile } from "../permissions.js";

/** JID to display name. Routing rules name a chat; this file is the saved resolution. */
export class ChatDirectory {
  private constructor(
    private readonly filePath: string,
    private readonly byId: Map<string, string>,
  ) {}

  static async load(filePath: string): Promise<ChatDirectory> {
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, string>;
      return new ChatDirectory(filePath, new Map(Object.entries(parsed)));
    } catch (error) {
      if (isMissing(error)) return new ChatDirectory(filePath, new Map());
      throw error;
    }
  }

  nameOf(chatId: string): string | undefined {
    return this.byId.get(chatId);
  }

  idsNamed(name: string): string[] {
    const matches: string[] = [];
    for (const [id, chatName] of this.byId) {
      if (chatName === name) matches.push(id);
    }
    return matches;
  }

  entries(): { chatId: string; name: string }[] {
    return [...this.byId.entries()].map(([chatId, name]) => ({ chatId, name }));
  }

  remember(chatId: string, name: string): void {
    this.byId.set(chatId, name);
  }

  async save(): Promise<void> {
    await writeFile(this.filePath, `${JSON.stringify(Object.fromEntries(this.byId), null, 2)}\n`);
    await ensurePrivateFile(this.filePath);
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
