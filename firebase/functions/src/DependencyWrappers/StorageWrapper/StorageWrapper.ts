import type { Readable } from "node:stream"

/**
 * The storage kernel's boundary with Google Cloud Storage — the ONLY GCS
 * call site in the kernel. Only the operations the kernel needs are wrapped:
 * minting V4 signed URLs for client-direct upload (PUT) and private
 * download (GET), writing an object inline for server-side writes,
 * streaming one in and out (media), verifying an uploaded object, and
 * deleting one.
 *
 * Local mode (STORAGE_MODE=local) never touches this wrapper: file bytes
 * live on disk and are served by the storage function (see
 * Services/Storage/LocalStorageStore.ts).
 */

export interface SignedUploadUrlRequest {
    bucket: string
    /** Full object key including any STORAGE_PREFIX. */
    key: string
    /** The exact content type the client must send on the PUT. */
    contentType: string
    expiresInSeconds: number
}

export interface SignedUploadUrl {
    /** The V4 signed PUT URL the client uploads bytes to. */
    url: string
    /** Headers the client must send verbatim (the signature covers them). */
    headers: Record<string, string>
}

export interface SignedDownloadUrlRequest {
    bucket: string
    key: string
    expiresInSeconds: number
}

export interface UploadObjectRequest {
    bucket: string
    /** Full object key including any STORAGE_PREFIX. */
    key: string
    contentType: string
    /** The full object bytes; callers stay under the kernel's size cap. */
    bytes: Buffer
}

export interface UploadObjectStreamRequest {
    bucket: string
    /** Full object key including any STORAGE_PREFIX. */
    key: string
    contentType: string
    /**
     * The object bytes as a stream, written as they arrive (resumable
     * upload), so a large render never sits in memory. The caller enforces
     * its size cap on the stream; an error on it aborts the write.
     */
    source: Readable
}

export interface StorageObjectMetadata {
    sizeBytes: number
    contentType: string | undefined
}

export interface StorageWrapper {
    createSignedUploadUrl(request: SignedUploadUrlRequest): Promise<SignedUploadUrl>
    createSignedDownloadUrl(request: SignedDownloadUrlRequest): Promise<string>
    /**
     * Writes an object server-side (the writeFile mutation's gcs path), as
     * the runtime service account — no signed URL round-trip.
     */
    uploadObject(request: UploadObjectRequest): Promise<void>
    /**
     * Writes an object server-side from a stream (writeFileStream's gcs
     * path): resolves once the object is complete, rejects if the source
     * errors (no object is left complete in that case). Optional so a
     * project's own test double from before streams still satisfies the
     * interface; without it StorageService buffers the stream and calls
     * uploadObject.
     */
    uploadObjectStream?(request: UploadObjectStreamRequest): Promise<void>
    /** Metadata for an object, or undefined when it does not exist. */
    getObjectMetadata(bucket: string, key: string): Promise<StorageObjectMetadata | undefined>
    /**
     * Reads an object's bytes server-side (the document-intake read path),
     * or undefined when it does not exist. The kernel's upload size cap
     * keeps these bodies small enough to buffer whole.
     */
    downloadObject(bucket: string, key: string): Promise<Buffer | undefined>
    /**
     * Opens an object for streamed reading (readFileStream: media too large
     * to buffer), or undefined when it does not exist. Optional like
     * uploadObjectStream; without it StorageService streams downloadObject's
     * bytes.
     */
    openObjectReadStream?(bucket: string, key: string): Promise<Readable | undefined>
    /** Deletes an object; succeeding when it is already gone. */
    deleteObject(bucket: string, key: string): Promise<void>
}
