let time = 1000;
const missing = (name) =>
  new DOMException(`Not found: ${name}`, "NotFoundError");
const mismatch = (name) =>
  new DOMException(`Wrong type: ${name}`, "TypeMismatchError");
export class MemoryFileHandle {
  kind = "file";
  constructor(name, data = "") {
    this.name = name;
    this.data = new Blob([data]);
    this.modified = ++time;
    this.failWrite = false;
    this.failClose = false;
  }
  async getFile() {
    return new File([this.data], this.name, { lastModified: this.modified });
  }
  async isSameEntry(other) {
    return this === other;
  }
  async createWritable() {
    const handle = this;
    let chunks = [],
      aborted = false;
    return {
      async write(chunk) {
        if (handle.failWrite) throw new Error("Synthetic disk write failure");
        if (aborted) throw new Error("Aborted");
        chunks.push(
          chunk instanceof Blob
            ? new Uint8Array(await chunk.arrayBuffer())
            : new Uint8Array(chunk),
        );
      },
      async close() {
        if (handle.failClose) throw new Error("Synthetic close failure");
        if (aborted) throw new Error("Aborted");
        handle.data = new Blob(chunks);
        handle.modified = ++time;
        chunks = [];
      },
      async abort() {
        aborted = true;
        chunks = [];
      },
    };
  }
}
export class MemoryDirectoryHandle {
  kind = "directory";
  constructor(name = "Test library") {
    this.name = name;
    this.children = new Map();
    this.permission = "granted";
  }
  async queryPermission() {
    return this.permission;
  }
  async requestPermission() {
    this.permission = "granted";
    return "granted";
  }
  async isSameEntry(other) {
    return this === other;
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.children.has(name)) {
      if (!create) throw missing(name);
      this.children.set(name, new MemoryDirectoryHandle(name));
    }
    const handle = this.children.get(name);
    if (handle.kind !== "directory") throw mismatch(name);
    return handle;
  }
  async getFileHandle(name, { create = false } = {}) {
    if (!this.children.has(name)) {
      if (!create) throw missing(name);
      this.children.set(name, new MemoryFileHandle(name));
    }
    const handle = this.children.get(name);
    if (handle.kind !== "file") throw mismatch(name);
    return handle;
  }
  async removeEntry(name, { recursive = false } = {}) {
    const handle = this.children.get(name);
    if (!handle) throw missing(name);
    if (handle.kind === "directory" && handle.children.size && !recursive)
      throw new DOMException("Not empty", "InvalidModificationError");
    this.children.delete(name);
  }
  async *entries() {
    yield* this.children.entries();
  }
}
export async function seed(root, path, data = "") {
  const parts = path.split("/"),
    name = parts.pop();
  let dir = root;
  for (const part of parts)
    dir = await dir.getDirectoryHandle(part, { create: true });
  const handle = new MemoryFileHandle(name, data);
  dir.children.set(name, handle);
  return handle;
}
export async function read(root, path) {
  const parts = path.split("/"),
    name = parts.pop();
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  return (await (await dir.getFileHandle(name)).getFile()).text();
}
export async function paths(root, prefix = "") {
  const result = [];
  for await (const [name, handle] of root.entries()) {
    const path = prefix ? prefix + "/" + name : name;
    if (handle.kind === "directory")
      result.push(...(await paths(handle, path)));
    else result.push(path);
  }
  return result.sort();
}

// Synthetic empty macOS resource fork paired with a Chrome download.
export function blankSidecar() {
  const bytes = new Uint8Array(4096);
  const v = new DataView(bytes.buffer);
  const put = (p, s) => bytes.set(new TextEncoder().encode(s), p);
  for (const [p, n] of [
    [0, 0x51607],
    [4, 0x20000],
    [26, 9],
    [30, 50],
    [34, 3760],
    [38, 2],
    [42, 3810],
    [46, 286],
    [92, 3810],
    [96, 184],
    [100, 32],
    [120, 184],
    [124, 11],
    [152, 195],
    [156, 21],
    [4092, 0x001effff],
  ])
    v.setUint32(p, n);
  v.setUint16(24, 2);
  v.setUint16(118, 2);
  v.setUint16(4090, 28);
  put(8, "Mac OS X        ");
  put(84, "ATTR");
  put(130, "\x15com.apple.provenance");
  put(162, "\x15com.apple.quarantine");
  put(195, "0081;00000000;Chrome;");
  for (const p of [3810, 4066]) {
    v.setUint32(p, 256);
    v.setUint32(p + 4, 256);
    v.setUint32(p + 12, 30);
  }
  put(3826, "This resource fork intentionally left blank   ");
  return bytes;
}
