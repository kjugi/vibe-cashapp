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
