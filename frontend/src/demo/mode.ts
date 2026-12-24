/**
 * The live demo of homelable.net: a standalone build (`VITE_STANDALONE=true`)
 * that shows the backend-only features instead of hiding them, each one
 * explaining what it does on a real installation.
 *
 * Every other build leaves `VITE_DEMO` unset, and the demo code is tree-shaken.
 */
export const DEMO = import.meta.env.VITE_DEMO === 'true'
