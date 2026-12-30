'use client';

import { useEffect } from 'react';

/** Home motion from the v8 mockup. Reduced motion is handled inside the scripts. */
export function Jan1Motion() {
  useEffect(() => {
    document.documentElement.classList.add('js');
    const scripts = ['/jan1/home.js', '/jan1/motion.js'].map((src) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      document.body.appendChild(script);
      return script;
    });
    return () => {
      for (const script of scripts) script.remove();
    };
  }, []);
  return null;
}
