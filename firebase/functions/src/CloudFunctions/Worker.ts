// The background worker's HTTP surface lives in the kernel-owned
// Services/Worker/WorkerHttpApi.ts (docs/worker.md), so kernel fixes reach
// it by refresh; keep this file a re-export.
export * from "../Services/Worker/WorkerHttpApi.js"
