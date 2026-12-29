import { LocalChunkStorage } from './local-chunk-storage.js';

/**
 * Storage factory.
 * The service layer depends only on the StorageAdapter methods:
 *   init(), writePartStream(), assembleParts(), statObject(),
 *   createObjectReadStream(), deleteStaging(), deleteObject(),
 *   listStagingIds(), getStagingMtimeMs()
 *
 * Swapping to Amazon S3 / MinIO Multipart Upload only requires adding an
 * S3MultipartStorage implementation matching this interface.
 */
export function createStorage(config) {
  return new LocalChunkStorage({
    stagingDir: config.stagingDir,
    objectsDir: config.objectsDir,
  });
}
