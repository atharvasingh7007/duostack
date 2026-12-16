/**
 * storage/migrator/archiver.ts
 *
 * Streams project event history into gzip-compressed cold archives (.jsonl.gz)
 * with SHA-256 verification manifests (ready for AWS S3 Glacier / S3 Standard).
 * Keeps hot RDS/EC2 databases compact so migrations and scaling stay fast.
 */

import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { IEventStore } from "../interfaces.js";

export interface ArchiveManifest {
  archiveId: string;
  projectId: string;
  eventCount: number;
  maxVersionArchived: number;
  archivePath: string;
  sha256: string;
  createdAt: string;
}

export async function exportProjectArchive(
  eventStore: IEventStore,
  projectId: string,
  outputDir: string,
  maxVersion?: number
): Promise<ArchiveManifest> {
  await fsPromises.mkdir(outputDir, { recursive: true });
  const archiveId = `arc_${projectId}_${Date.now()}`;
  const archivePath = path.join(outputDir, `${archiveId}.jsonl.gz`);
  const manifestPath = path.join(outputDir, `${archiveId}.manifest.json`);

  const hash = crypto.createHash("sha256");
  let count = 0;
  let maxVer = 0;

  async function* generateLines(): AsyncGenerator<string> {
    let cursor = 0;
    const batchSize = 500;

    while (true) {
      const batch = await eventStore.readStreamFromSeq(cursor, batchSize, projectId);
      if (batch.length === 0) break;

      for (const ev of batch) {
        cursor = ev.globalSeq;
        if (maxVersion !== undefined && ev.version > maxVersion) {
          return;
        }
        const line = JSON.stringify(ev) + "\n";
        hash.update(line);
        count++;
        if (ev.version > maxVer) maxVer = ev.version;
        yield line;
      }
    }
  }

  const gzip = zlib.createGzip({ level: 6 });
  const outStream = fs.createWriteStream(archivePath);
  await pipeline(Readable.from(generateLines()), gzip, outStream);

  const manifest: ArchiveManifest = {
    archiveId,
    projectId,
    eventCount: count,
    maxVersionArchived: maxVer,
    archivePath,
    sha256: hash.digest("hex"),
    createdAt: new Date().toISOString(),
  };

  await fsPromises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
  return manifest;
}
