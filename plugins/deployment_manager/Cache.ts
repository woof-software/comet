import * as fs from 'fs/promises';
import * as nodepath from 'path';
import { inspect } from 'util';
import { randomUUID } from 'crypto';
import lockfile from 'proper-lockfile';
import { fileExists, objectFromMap, objectToMap, stringifyJson } from './Utils';

export type FileSpec = string | string[] | { rel: string | string[] } | { top: string | string[] };

function compose<A, B, C>(f: (a: A) => B, g: (b: B) => C): (a: A) => C {
  return (x) => g(f(x));
}

function deepClone(c: CacheMap): CacheMap {
  let res = new Map();
  for (let [name, entry] of c.entries()) {
    if (entry instanceof Map) {
      res.set(name, deepClone(entry));
    } else {
      res.set(name, entry);
    }
  }
  return res;
}

function parseJson<K>(x: string | undefined): K | undefined {
  if (x === undefined) {
    return undefined;
  } else {
    try {
      return JSON.parse(x);
    } catch (e) {
      console.warn(`Ignoring unparseable cache content: ${(e as Error).message}`);
      return undefined;
    }
  }
}

type CacheMap = Map<string, any | CacheMap>;

export class Cache {
  cache: CacheMap;
  network: string;
  deployment: string;
  deploymentDir: string;
  writeCacheToDisk: boolean;

  constructor(network: string, deployment: string, writeCacheToDisk?: boolean, deploymentDir?: string) {
    this.cache = new Map(); // todo cache config?
    this.network = network;
    this.deployment = deployment;
    this.deploymentDir = deploymentDir ?? nodepath.join(process.cwd(), 'deployments');
    this.writeCacheToDisk = writeCacheToDisk ?? false;
  }

  asDeployment(network: string, deployment: string): Cache {
    const cache = new Cache(network, deployment, this.writeCacheToDisk, this.deploymentDir);
    cache.cache = this.cache;
    return cache;
  }

  private getPath(spec: FileSpec): string[] {
    if (typeof spec === 'string') {
      return [spec.toLowerCase()];
    } else if (Array.isArray(spec)) {
      return spec.map((s) => s.toLowerCase());
    } else if (spec.hasOwnProperty('rel')) {
      return [this.network, this.deployment, ...this.getPath(spec['rel'])];
    } else if (spec.hasOwnProperty('top')) {
      return this.getPath(spec['top']);
    }
    throw new Error('Invalid cache file specification');
  }

  getFilePath(spec: FileSpec): string {
    let path = this.getPath(spec);
    path[path.length - 1] = path[path.length - 1];
    return nodepath.join(this.deploymentDir, ...path);
  }

  private getMemory<T>(spec: FileSpec): T | undefined {
    let c = this.cache;
    for (let path of this.getPath(spec)) {
      if (c instanceof Map && c.has(path)) {
        c = c.get(path);
      } else {
        return undefined;
      }
    }
    return c as unknown as T; // Since we don't really know what "values" are.
  }

  private putMemory<T>(spec: FileSpec, data: T) {
    let c = this.cache;
    let paths = this.getPath(spec);
    for (let [i, path] of paths.entries()) {
      if (i === paths.length - 1) {
        c.set(path, data);
        return;
      } else {
        if (c instanceof Map && c.has(path)) {
          c = c.get(path);
        } else {
          // If we're an intermediate key, we want to build an object to iterate on
          // But if we're the last key, we want to store the object here.
          c.set(path, new Map());
          c = c.get(path);
        }
      }
    }
    throw new Error('unreachable');
  }

  private async putDisk<T>(spec: FileSpec, data: T, transformer: (T) => string) {
    let path = this.getFilePath(spec);
    let dir = nodepath.dirname(path);
    // TODO: Fix this logic
    if (!(await fileExists(dir))) {
      await fs.mkdir(dir, { recursive: true });
    }

    // Some cache files are shared across concurrently-running processes (e.g. a per-network
    // .contracts/<address>.json cache shared by every deployment on that network — see
    // ContractMap.ts's getFileSpec). Writing straight to `path` would let a concurrent reader
    // observe a truncated file mid-write; write to a temp file and rename instead, since rename
    // is atomic on the same filesystem (true for deploymentDir, which is always local disk).
    const tmpPath = `${path}.tmp.${randomUUID()}`;
    await fs.writeFile(tmpPath, transformer(data));
    await fs.rename(tmpPath, path);
  }

  private async getDisk<T>(spec: FileSpec, transformer: (x: string | undefined) => T): Promise<T> {
    let filePath = this.getFilePath(spec);
    if (await fileExists(filePath)) {
      return transformer(await fs.readFile(filePath, 'utf8'));
    } else {
      return transformer(undefined);
    }
  }

  async readCache<T>(
    spec: FileSpec,
    diskTransformer: (x: string | undefined) => T | undefined = parseJson
  ): Promise<T | undefined> {
    let cached = this.getMemory<T>(spec);
    if (cached) {
      return cached;
    } else {
      return await this.getDisk(spec, diskTransformer);
    }
  }

  async storeCache<T>(spec: FileSpec, data: T, diskTransformer: (T) => string = stringifyJson) {
    this.putMemory<T>(spec, data);
    if (this.writeCacheToDisk) {
      await this.putDisk<T>(spec, data, diskTransformer);
    }
  }

  async readMap<V>(spec: FileSpec, fromDisk = false): Promise<Map<string, V>> {
    const decode = (json: string | undefined) => objectToMap<V>(parseJson<Record<string, V>>(json));
    const map = fromDisk && this.writeCacheToDisk
      ? await this.getDisk(spec, decode)
      : await this.readCache(spec, decode);
    return new Map(map);
  }

  async storeMap<K, V>(spec: FileSpec, map: Map<K, V>) {
    // make sure we have our own copy of the map so others don't modify the memory version
    await this.storeCache(spec, new Map(map), compose(objectFromMap, stringifyJson));
  }

  async updateMap<V>(spec: FileSpec, update: (map: Map<string, V>) => void) {
    if (!this.writeCacheToDisk) {
      const loaded = await this.readMap<V>(spec);
      const current = new Map(this.getMemory<Map<string, V>>(spec) ?? loaded);
      update(current);
      await this.storeMap(spec, current);
      return;
    }

    const file = this.getFilePath(spec);
    await fs.mkdir(nodepath.dirname(file), { recursive: true });
    const release = await lockfile.lock(file, {
      realpath: false,
      retries: { retries: 10, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      const current = await this.readMap<V>(spec, true);
      update(current);
      await this.putDisk(spec, current, compose(objectFromMap, stringifyJson));
      this.putMemory(spec, current);
    } finally {
      await release();
    }
  }

  clearMemory() {
    this.cache = new Map();
  }

  storeMemory(): object {
    return deepClone(this.cache);
  }

  loadMemory(cache: CacheMap) {
    this.cache = deepClone(cache);
  }

  cloneMemory() {
    this.cache = deepClone(this.cache);
  }

  show() {
    console.log('Cache', inspect(this.cache, { depth: Infinity }));
  }
}
