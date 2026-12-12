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
