import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import {
    SignedDownloadUrlRequest,
    SignedUploadUrl,
    SignedUploadUrlRequest,
    StorageObjectMetadata,
    StorageWrapper,
    UploadObjectRequest,
    UploadObjectStreamRequest,
} from "./StorageWrapper.js"

/**
 * Real GCS implementation on the Cloud Storage client bundled with
 * firebase-admin, authenticated as the deployed runtime's default service
 * account (Application Default Credentials — no key files). V4 signed URLs
 * are minted via the IAM signBlob API, which requires the runtime service
 * account to hold roles/iam.serviceAccountTokenCreator on itself; inline
 * object writes (uploadObject) ride the same account's storage.objectAdmin
 * grant on the bucket. The platform's STORAGE_BUCKET provisioning step
 * grants both.
 */
export class GcsStorageWrapper implements StorageWrapper {
    // firebase-admin loads on first use, not at function cold start.
    private async bucketHandle(bucket: string) {
        const [{ getApps, initializeApp }, { getStorage }] = await Promise.all([
            import("firebase-admin/app"),
            import("firebase-admin/storage"),
        ])
        if (getApps().length === 0) {
            initializeApp()
        }
        return getStorage().bucket(bucket)
    }

    async createSignedUploadUrl(request: SignedUploadUrlRequest): Promise<SignedUploadUrl> {
        const [url] = await (await this.bucketHandle(request.bucket)).file(request.key).getSignedUrl({
            version: "v4",
            action: "write",
            expires: Date.now() + request.expiresInSeconds * 1000,
            contentType: request.contentType,
        })
        // The signature covers Content-Type: the client must send it verbatim.
        return { url, headers: { "Content-Type": request.contentType } }
    }

    async createSignedDownloadUrl(request: SignedDownloadUrlRequest): Promise<string> {
        const [url] = await (await this.bucketHandle(request.bucket)).file(request.key).getSignedUrl({
            version: "v4",
            action: "read",
            expires: Date.now() + request.expiresInSeconds * 1000,
        })
        return url
    }

    async uploadObject(request: UploadObjectRequest): Promise<void> {
        // Single-shot (non-resumable) upload: the kernel's size cap keeps
        // these bodies small enough that a resumable session buys nothing.
        await (await this.bucketHandle(request.bucket)).file(request.key).save(request.bytes, {
            contentType: request.contentType,
            resumable: false,
        })
    }

    async uploadObjectStream(request: UploadObjectStreamRequest): Promise<void> {
        // Resumable: the bytes go up in chunks as they arrive, and an aborted
        // stream never finalizes the object.
        const destination = (await this.bucketHandle(request.bucket)).file(request.key).createWriteStream({
            contentType: request.contentType,
            resumable: true,
        })
        await pipeline(request.source, destination)
    }

    async getObjectMetadata(bucket: string, key: string): Promise<StorageObjectMetadata | undefined> {
        try {
            const [metadata] = await (await this.bucketHandle(bucket)).file(key).getMetadata()
            return {
                sizeBytes: Number(metadata.size ?? 0),
                contentType: metadata.contentType ?? undefined,
            }
        } catch (error) {
            if (isNotFound(error)) {
                return undefined
            }
            throw error
        }
    }

    async downloadObject(bucket: string, key: string): Promise<Buffer | undefined> {
        try {
            const [bytes] = await (await this.bucketHandle(bucket)).file(key).download()
            return bytes
        } catch (error) {
            if (isNotFound(error)) {
                return undefined
            }
            throw error
        }
    }

    async openObjectReadStream(bucket: string, key: string): Promise<Readable | undefined> {
        const file = (await this.bucketHandle(bucket)).file(key)
        // Existence first: a read stream only reports a missing object once
        // it is consumed, after the caller has started answering.
        const [exists] = await file.exists()
        return exists ? file.createReadStream() : undefined
    }

    async deleteObject(bucket: string, key: string): Promise<void> {
        // eslint-disable-next-line drizzle/enforce-delete-with-where -- GCS file delete, not a drizzle table.
        await (await this.bucketHandle(bucket)).file(key).delete({ ignoreNotFound: true })
    }
}

function isNotFound(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code: unknown }).code === 404
    )
}
