// The only Pages routes are server-only API handlers; navigation hooks are
// used exclusively by the App Router. Omit Next's mixed-router nullable hook
// declarations, which otherwise apply to every App component.
/// <reference types="next" />
/// <reference types="next/image-types/global" />
import './.next/types/routes.d.ts'
import './.next/types/root-params.d.ts'
