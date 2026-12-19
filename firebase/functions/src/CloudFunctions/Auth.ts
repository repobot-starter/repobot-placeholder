/**
 * The built-in auth API (auth__request__api in src/index.ts). The kernel owns
 * it: Services/Identity/BuiltinAuth/AuthHttpApi.ts, which kernel refreshes
 * keep current. Keep this file a re-export.
 */
export * from "../Services/Identity/BuiltinAuth/AuthHttpApi.js"
