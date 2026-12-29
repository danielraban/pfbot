import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Write `file` whole (a .tmp, then a rename), one save per file at a time: two at once raced on the same .tmp
 * file. The queue is on globalThis, as the server's boot code and its routes are bundled apart and would each
 * have their own. `text` is read when the save runs, so a queued save writes the latest state.
 */
export function saveFile(file: string, text: () => string): Promise<void> {
  const g = globalThis as typeof globalThis & { __pfbotSaves?: Map<string, Promise<void>> };
  const saves = (g.__pfbotSaves ??= new Map());
  const next = (saves.get(file) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, text());
      await rename(`${file}.tmp`, file);
    });
  saves.set(file, next);
  return next;
}
