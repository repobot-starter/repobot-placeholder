import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, Server } from "node:http"
import { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { expect } from "chai"
import { eq } from "drizzle-orm"
import { buildStorageExpressApp } from "../../src/CloudFunctions/Storage.js"
import { storageDb } from "../../src/Data/StorageDatabase.js"
import { uploadsTable } from "../../src/Data/Storage/Upload.js"
import { setStorageWrapperForTests } from "../../src/DependencyWrappers/StorageWrapper/index.js"
import { storageConfig } from "../../src/Services/Storage/StorageConfig.js"
import { storageService } from "../../src/Services/Storage/StorageService.js"
import { resetValidatedEnvForTests } from "../../src/Utils/Env.js"
import { RpcError } from "../../src/Utils/RpcError.js"
import { asUser, executeGql, executeGqlAt, firstGqlError } from "../Utils/Gql/GqlUtils.js"
import { FakeStorageWrapper } from "../Utils/Helpers/FakeStorageWrapper.js"
import { addDefaults } from "../Utils/TestContext.js"
import { buildCreateUserFields, buildCreateUserInput } from "../Utils/Factories/UserFactory.js"

const createUploadMutation = `
    mutation CreateUpload($input: CreateUploadInput!) {
        createUpload(input: $input) {
            uploadId
            upload { id contentType sizeBytes status }
        }
    }
`

// A few bytes standing in for an MP4 (the kernel admits by declared type).
const VIDEO_BYTES = Buffer.from("\x00\x00\x00\x18ftypmp42 fake video frames", "binary")
const MiB = 1024 * 1024

async function rejection(promise: Promise<unknown>): Promise<RpcError> {
    try {
        await promise
    } catch (error) {
        expect(error).to.be.instanceOf(RpcError)
        return error as RpcError
    }
    throw new Error("Expected a rejection.")
}

async function collect(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
        chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks)
}

async function rowsForUser(userId: string) {
    return await storageDb.select().from(uploadsTable).where(eq(uploadsTable.userId, userId))
}

/** `count` chunks of `chunkBytes` zero bytes, streamed lazily. */
function zeroStream(count: number, chunkBytes: number): Readable {
    return Readable.from(
        (function* () {
            for (let i = 0; i < count; i++) yield Buffer.alloc(chunkBytes)
        })(),
    )
}

describe("Storage: MEDIA profile and streamed server-side writes", function () {
    let workDir: string

    beforeEach(function () {
        workDir = mkdtempSync(join(tmpdir(), "media-storage-test-"))
    })

    afterEach(function () {
        rmSync(workDir, { recursive: true, force: true })
    })

    describe("MEDIA admission (createUpload)", function () {
        it("admits audio and video up to 1 GiB and refuses documents and larger files", async function () {
            await addDefaults(this, ["account", "user"])
            const principal = asUser(this.defaults.user!)
            const fields = { visibility: "PRIVATE", profile: "MEDIA" }

            const video = await executeGqlAt<{ upload: { status: string; sizeBytes: number } }>(
                this.apolloServer,
                createUploadMutation,
                {
                    input: {
                        idempotencyKey: randomUUID(),
                        fields: { ...fields, contentType: "video/mp4", sizeBytes: 600 * MiB },
                    },
                },
                "createUpload",
                principal,
            )
            expect(video.upload.status).to.equal("PENDING")
            expect(video.upload.sizeBytes).to.equal(600 * MiB)

            const overCap = await executeGql(
                this.apolloServer,
                createUploadMutation,
                {
                    input: {
                        idempotencyKey: randomUUID(),
                        fields: { ...fields, contentType: "video/mp4", sizeBytes: 1024 * MiB + 1 },
                    },
                },
                principal,
            )
            expect(firstGqlError(overCap).code).to.equal("INVALID_ARGUMENT")

            // MEDIA is media only: documents and SVG stay on DEFAULT/DRIVE.
            for (const contentType of ["application/pdf", "image/svg+xml", "text/html"]) {
                const refused = await executeGql(
                    this.apolloServer,
                    createUploadMutation,
                    {
                        input: {
                            idempotencyKey: randomUUID(),
                            fields: { ...fields, contentType, sizeBytes: 10 },
                        },
                    },
                    principal,
                )
                expect(firstGqlError(refused).code).to.equal("INVALID_ARGUMENT")
            }
            expect(storageConfig.profiles.MEDIA.maxSizeBytes).to.be.below(2 ** 31)
        })
    })

    describe("writeFileStream and readFileStream (STORAGE_MODE=local)", function () {
        let server: Server
        let baseUrl: string

        beforeEach(function (done) {
            server = createServer(buildStorageExpressApp())
            server.listen(0, "127.0.0.1", () => {
                baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
                done()
            })
        })

        afterEach(function (done) {
            server.close(() => done())
        })

        it("files a render from a file path as MEDIA, serves it and reads it back as a stream", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            const path = join(workDir, "reel.mp4")
            writeFileSync(path, VIDEO_BYTES)

            const upload = await storageService.writeFileStream({
                idempotencyKey: randomUUID(),
                userId,
                contentType: "video/mp4",
                source: path,
                visibility: "PUBLIC",
                profile: "MEDIA",
                fileName: "reel.mp4",
            })
            expect(upload.status).to.equal("READY")
            expect(upload.profile).to.equal("MEDIA")
            expect(upload.sizeBytes).to.equal(VIDEO_BYTES.length)
            expect(upload.fileName).to.equal("reel.mp4")

            const served = await fetch(`${baseUrl}/file/${upload.id}`)
            expect(served.status).to.equal(200)
            expect(served.headers.get("content-type")).to.contain("video/mp4")
            expect(served.headers.get("content-length")).to.equal(String(VIDEO_BYTES.length))
            expect(Buffer.from(await served.arrayBuffer())).to.deep.equal(VIDEO_BYTES)

            const read = await storageService.readFileStream({ userId, uploadId: upload.id })
            expect(read.upload.id).to.equal(upload.id)
            expect(await collect(read.stream)).to.deep.equal(VIDEO_BYTES)
        })

        it("streams more than the DEFAULT cap under MEDIA, and stops a DEFAULT stream at its cap", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            const chunks = storageConfig.maxSizeBytes / MiB + 1 // one MiB over the 20 MB DEFAULT cap

            const media = await storageService.writeFileStream({
                idempotencyKey: randomUUID(),
                userId,
                contentType: "audio/wav",
                source: zeroStream(chunks, MiB),
                visibility: "PRIVATE",
                profile: "MEDIA",
            })
            expect(media.status).to.equal("READY")
            expect(media.sizeBytes).to.equal(chunks * MiB)

            const error = await rejection(
                storageService.writeFileStream({
                    idempotencyKey: randomUUID(),
                    userId,
                    contentType: "image/png",
                    source: zeroStream(chunks, MiB),
                    visibility: "PRIVATE",
                }),
            )
            expect(error.status).to.equal("INVALID_ARGUMENT")
            expect(error.message).to.contain(`maximum of ${storageConfig.maxSizeBytes} bytes`)
            // The refused write leaves no row behind; only the MEDIA file remains.
            expect((await rowsForUser(userId)).map((row) => row.id)).to.deep.equal([media.id])
        })

        it("refuses an empty stream, a missing file, a declared size over the cap and a type off the profile", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            const base = {
                userId,
                contentType: "video/mp4",
                visibility: "PRIVATE" as const,
                profile: "MEDIA" as const,
            }

            const empty = await rejection(
                storageService.writeFileStream({
                    ...base,
                    idempotencyKey: randomUUID(),
                    source: Readable.from([]),
                }),
            )
            expect(empty.status).to.equal("INVALID_ARGUMENT")

            const missing = await rejection(
                storageService.writeFileStream({
                    ...base,
                    idempotencyKey: randomUUID(),
                    source: join(workDir, "nope.mp4"),
                }),
            )
            expect(missing.status).to.equal("INVALID_ARGUMENT")

            const declared = await rejection(
                storageService.writeFileStream({
                    ...base,
                    idempotencyKey: randomUUID(),
                    source: Readable.from([VIDEO_BYTES]),
                    sizeBytes: 1024 * MiB + 1,
                }),
            )
            expect(declared.status).to.equal("INVALID_ARGUMENT")

            const html = await rejection(
                storageService.writeFileStream({
                    ...base,
                    idempotencyKey: randomUUID(),
                    contentType: "text/html",
                    source: Readable.from([Buffer.from("<script></script>")]),
                }),
            )
            expect(html.status).to.equal("INVALID_ARGUMENT")
            expect(await rowsForUser(userId)).to.have.length(0)
        })

        it("leaves a failed stream PENDING for a retry with the same key, and replays a READY key", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            const key = randomUUID()
            const base = {
                idempotencyKey: key,
                userId,
                contentType: "video/mp4",
                visibility: "PRIVATE" as const,
                profile: "MEDIA" as const,
            }

            const broken = new Readable({
                read() {
                    this.push(VIDEO_BYTES)
                    this.destroy(new Error("ffmpeg exited 1"))
                },
            })
            let failure: unknown
            await storageService.writeFileStream({ ...base, source: broken }).catch((error: unknown) => {
                failure = error
            })
            expect(String(failure)).to.contain("ffmpeg exited 1")
            const [pending] = await rowsForUser(userId)
            expect(pending.status).to.equal("PENDING")

            const retried = await storageService.writeFileStream({
                ...base,
                source: Readable.from([VIDEO_BYTES]),
            })
            expect(retried.id).to.equal(pending.id)
            expect(retried.status).to.equal("READY")

            // A replay of a READY key never reads (and releases) its source.
            const replaySource = Readable.from([Buffer.from("other bytes")])
            const replay = await storageService.writeFileStream({ ...base, source: replaySource })
            expect(replay.id).to.equal(pending.id)
            expect(replaySource.destroyed).to.equal(true)
            const { stream } = await storageService.readFileStream({ userId, uploadId: pending.id })
            expect(await collect(stream)).to.deep.equal(VIDEO_BYTES)
        })

        it("reads a PRIVATE file only for its owner", async function () {
            await addDefaults(this, ["account", "user"])
            const owner = this.defaults.user!.id
            const stranger = await this.identityHelper.createAndGetUser(
                buildCreateUserInput({
                    fields: buildCreateUserFields({ accountId: this.defaults.account!.id }),
                }),
            )
            const upload = await storageService.writeFileStream({
                idempotencyKey: randomUUID(),
                userId: owner,
                contentType: "audio/mpeg",
                source: Readable.from([VIDEO_BYTES]),
                visibility: "PRIVATE",
                profile: "MEDIA",
            })
            const denied = await rejection(
                storageService.readFileStream({ userId: stranger.id, uploadId: upload.id }),
            )
            expect(denied.status).to.equal("PERMISSION_DENIED")
        })
    })

    describe("STORAGE_MODE=gcs (stubbed wrapper)", function () {
        const gcsEnv: Record<string, string> = {
            STORAGE_MODE: "gcs",
            STORAGE_BUCKET: "test-bucket",
            STORAGE_PREFIX: "env-slug",
        }
        let originals: Record<string, string | undefined>

        beforeEach(function () {
            originals = Object.fromEntries(Object.keys(gcsEnv).map((name) => [name, process.env[name]]))
            Object.assign(process.env, gcsEnv)
            resetValidatedEnvForTests()
        })

        afterEach(function () {
            for (const [name, value] of Object.entries(originals)) {
                if (value === undefined) delete process.env[name]
                else process.env[name] = value
            }
            resetValidatedEnvForTests()
            setStorageWrapperForTests(undefined)
        })

        it("streams the object through the wrapper under the environment prefix and reads it back", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            const fake = new FakeStorageWrapper()
            setStorageWrapperForTests(fake)

            const upload = await storageService.writeFileStream({
                idempotencyKey: randomUUID(),
                userId,
                contentType: "video/webm",
                source: Readable.from([VIDEO_BYTES.subarray(0, 8), VIDEO_BYTES.subarray(8)]),
                visibility: "PRIVATE",
                profile: "MEDIA",
            })
            expect(upload.status).to.equal("READY")
            expect(upload.sizeBytes).to.equal(VIDEO_BYTES.length)
            expect(fake.streamedKeys).to.deep.equal([`test-bucket/env-slug/uploads/${upload.id}`])
            expect(fake.uploadedObjects).to.have.length(0)

            const { stream } = await storageService.readFileStream({ userId, uploadId: upload.id })
            expect(await collect(stream)).to.deep.equal(VIDEO_BYTES)
        })

        it("falls back to buffered writes and reads for a wrapper without stream methods", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            // A project's own fake from before streams (a kernel refresh never replaces test/).
            const fake = new FakeStorageWrapper()
            const legacy = fake as { uploadObjectStream?: unknown; openObjectReadStream?: unknown }
            legacy.uploadObjectStream = undefined
            legacy.openObjectReadStream = undefined
            setStorageWrapperForTests(fake)

            const upload = await storageService.writeFileStream({
                idempotencyKey: randomUUID(),
                userId,
                contentType: "video/mp4",
                source: Readable.from([VIDEO_BYTES]),
                visibility: "PRIVATE",
                profile: "MEDIA",
            })
            expect(upload.status).to.equal("READY")
            expect(fake.uploadedObjects).to.have.length(1)
            expect(fake.streamedKeys).to.have.length(0)
            const { stream } = await storageService.readFileStream({ userId, uploadId: upload.id })
            expect(await collect(stream)).to.deep.equal(VIDEO_BYTES)
        })

        it("removes the partial object and the row when a stream passes the cap", async function () {
            await addDefaults(this, ["account", "user"])
            const userId = this.defaults.user!.id
            const fake = new FakeStorageWrapper()
            setStorageWrapperForTests(fake)

            const error = await rejection(
                storageService.writeFileStream({
                    idempotencyKey: randomUUID(),
                    userId,
                    contentType: "image/jpeg",
                    source: zeroStream(storageConfig.maxSizeBytes / MiB + 1, MiB),
                    visibility: "PUBLIC",
                }),
            )
            expect(error.status).to.equal("INVALID_ARGUMENT")
            expect(fake.objects.size).to.equal(0)
            expect(fake.deletedKeys).to.have.length(1)
            expect(await rowsForUser(userId)).to.have.length(0)
        })
    })
})
