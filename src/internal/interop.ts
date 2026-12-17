// Read one export off a module loaded with `import()`.
//
// The database packages are CommonJS. Loaded from the ES-module build, Node
// puts their `module.exports` on `default` and exposes a member as a named
// export only when its static analysis of the package happens to find it
// (it does for `pg` and `mysql2/promise`, not for `mssql`). Loaded from the
// CommonJS build, the bundler's wrapper supplies both. So look in both places.
export function moduleExport<M extends object, K extends keyof M & string>(
  mod: M,
  name: K,
): M[K] {
  const named = mod[name];
  if (named !== undefined) return named;

  const viaDefault = (mod as { default?: Partial<M> }).default?.[name];
  if (viaDefault !== undefined) return viaDefault;

  throw new TypeError(`altacore: driver package has no export "${name}".`);
}
