// Node type stripping still requires explicit file extensions in import specifiers
// (`import './file.ts'`, not `import './file'`), including in Node v26:
// https://nodejs.org/api/typescript.html#determining-module-system
// App modules under src/ currently use extensionless imports, so npm test loads
// this hook to append `.ts` for those relative specifiers.
// TODO: add explicit .ts extensions in src/ imports, update tsconfig if needed,
// and remove this hook.

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (err) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../')
    const hasExt = /\.[a-zA-Z0-9]+$/.test(specifier)
    if (relative && !hasExt) {
      return nextResolve(`${specifier}.ts`, context)
    }
    throw err
  }
}
