// What this page was built as: the package version and, when the build could tell, the git commit.
// Both are filled in by Vite (`define` in vite.config.ts); outside a build (tests) they are empty.
declare const __APP_VERSION__: string | undefined;
declare const __APP_COMMIT__: string | undefined;

export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "";
export const APP_COMMIT: string = typeof __APP_COMMIT__ === "string" ? __APP_COMMIT__ : "";
