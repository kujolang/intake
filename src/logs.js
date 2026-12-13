import { open } from "node:fs/promises";

// Read from the tail so a small page does not parse or retain the entire audit log.
export async function readLogPage(path, { limit = 200, offset = 0 } = {}) {
  limit = Number(limit);
  offset = Number(offset);
  if (Number.isNaN(limit) || !Number.isFinite(offset)) return [];
  limit = Math.max(0, Math.trunc(limit));
  offset = Math.max(0, Math.trunc(offset));
  if (!limit) return [];
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  try {
    let position = (await file.stat()).size;
    let fragments = [];
    const rows = [];
    let skipped = 0;
    const accept = (prefix) => {
      const tail = fragments[0] ?? prefix;
      const blank = fragments.length === 0
        ? prefix.length === 0 || (prefix.length === 1 && prefix[0] === 13)
        : fragments.length === 1 && prefix.length === 0 && tail.length === 1 && tail[0] === 13;
      if (!blank && skipped++ >= offset) {
        const buffer = fragments.length
          ? Buffer.concat([prefix, ...fragments.reverse()])
          : prefix;
        const line = buffer.toString("utf8").replace(/\r$/, "");
        try {
          rows.push(JSON.parse(line));
        } catch {
          rows.push({ parse_error: true, line });
        }
      }
      fragments = [];
    };
    while (position > 0 && rows.length < limit) {
      const size = Math.min(position, 64 * 1024);
      position -= size;
      const chunk = Buffer.allocUnsafe(size);
      const { bytesRead } = await file.read(chunk, 0, size, position);
      let end = bytesRead;
      while (end > 0 && rows.length < limit) {
        const index = chunk.lastIndexOf(10, end - 1);
        if (index < 0) break;
        accept(chunk.subarray(index + 1, end));
        end = index;
      }
      if (end > 0) fragments.push(chunk.subarray(0, end));
    }
    if (position === 0 && rows.length < limit) accept(Buffer.alloc(0));
    return rows;
  } finally {
    await file.close();
  }
}
