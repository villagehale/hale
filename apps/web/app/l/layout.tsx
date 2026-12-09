import type { Viewport } from 'next';

/**
 * Phone pages. `resizes-content` lets the soft keyboard shrink the page,
 * including an iframe, instead of covering it. Zoom stays on: pinch and
 * focus-zoom are part of paying on a phone.
 */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  interactiveWidget: 'resizes-content',
};

export default function LoginLinkLayout({ children }: { children: React.ReactNode }) {
  return children;
}
