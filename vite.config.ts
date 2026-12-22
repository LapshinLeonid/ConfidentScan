// Root Vite entry point.
//
// The application owns its Vite configuration in the
// `apps/medical-parser` workspace. This thin root file only delegates to it so
// that invoking `vite` from the repository root keeps working during and after
// the monorepo migration; the configuration itself is never duplicated here.
export { default } from './apps/medical-parser/vite.config.ts'
