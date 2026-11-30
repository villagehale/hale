/** Vitest stand-in for next/font/local. The Next compiler replaces that import
 * at build time; this runner does not, and the package file is empty. */
export default function localFont() {
  return { className: 'font-local', style: { fontFamily: 'local' }, variable: 'font-local-var' };
}
