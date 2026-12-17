import { describe, expect, it } from 'vitest';

import { moduleExport } from './interop.js';

describe('moduleExport', () => {
  type Pkg = { createPool: () => string };
  const createPool = () => 'pool';

  it('reads a named export', () => {
    const mod: Pkg = { createPool };
    expect(moduleExport(mod, 'createPool')).toBe(createPool);
  });

  it('falls back to the default export when the name is not exposed', () => {
    // The shape Node gives a CommonJS package whose members it could not
    // detect statically: everything sits on `default`.
    const mod = { default: { createPool } } as unknown as Pkg;
    expect(moduleExport(mod, 'createPool')).toBe(createPool);
  });

  it('prefers the named export when both are present', () => {
    const other = () => 'other';
    const mod = { createPool, default: { createPool: other } } as Pkg;
    expect(moduleExport(mod, 'createPool')).toBe(createPool);
  });

  it('throws when the export is in neither place', () => {
    const mod = { default: {} } as unknown as Pkg;
    expect(() => moduleExport(mod, 'createPool')).toThrow(
      'altacore: driver package has no export "createPool".',
    );
  });
});
