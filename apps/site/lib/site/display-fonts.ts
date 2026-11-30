import localFont from 'next/font/local';

// Latin only: the subsets and files Google served for these faces (SIL OFL, app/fonts/).
// A build must not depend on a third party serving a font: app/[locale]/layout.tsx.
// Each keeps the family name Google gave it. --font-ios in redesign.css asks for Inter by
// name, and off Apple devices that is the face the phone mocks are drawn in.

/** One Caveat Brush load, shared by the hero and the Black Friday sticker. */
export const heroBrush = localFont({
  src: [
    { path: '../../app/fonts/caveat-brush-latin-400-normal.woff2', weight: '400', style: 'normal' },
  ],
  declarations: [{ prop: 'font-family', value: 'Caveat Brush' }],
  display: 'swap',
});

/** Price, clock digits, the See prices pill, and the close mark. */
export const bfInter = localFont({
  src: [
    { path: '../../app/fonts/inter-latin-wght-normal.woff2', weight: '300', style: 'normal' },
    { path: '../../app/fonts/inter-latin-wght-normal.woff2', weight: '500', style: 'normal' },
    { path: '../../app/fonts/inter-latin-wght-normal.woff2', weight: '600', style: 'normal' },
  ],
  declarations: [{ prop: 'font-family', value: 'Inter' }],
  display: 'swap',
});

/** Clock unit labels. */
export const bfMono = localFont({
  src: [{ path: '../../app/fonts/dm-mono-latin-400-normal.woff2', weight: '400', style: 'normal' }],
  declarations: [{ prop: 'font-family', value: 'DM Mono' }],
  display: 'swap',
});
