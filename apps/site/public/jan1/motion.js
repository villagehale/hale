/* v3 scroll motion: entrance reveals via IntersectionObserver, light scroll parallax via rAF. */
(() => {
  const root = document.documentElement;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (reduce.matches || !('IntersectionObserver' in window)) return;
  root.classList.add('motion');

  // Maggie: stagger words and inline photos in reading order
  const maggie = document.querySelector('.maggie-statement');
  if (maggie) {
    const bits = maggie.querySelectorAll('.mw, .inline-pic');
    bits.forEach((el, i) => {
      el.style.setProperty('--d', `${(i * 0.075).toFixed(3)}s`);
    });
  }
  document.querySelectorAll('.week-row').forEach((el, i) => {
    el.style.setProperty('--i', i);
  });
  const slip = document.getElementById('classSlip');
  if (slip) {
    const lines = [].slice.call(slip.children).filter((c) => !c.classList.contains('slip-tape'));
    let k = 0;
    for (const c of lines) {
      if (c.classList.contains('slip-rows')) {
        for (const r of c.children) {
          r.style.setProperty('--i', k++);
          r.style.transitionDelay = '';
        }
        c.style.opacity = '';
      } else {
        c.style.setProperty('--i', k++);
      }
    }
  }

  function reveal(target, cls, threshold, host) {
    if (!target) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            (host || target).classList.add(cls);
            io.disconnect();
          }
        }
      },
      { threshold: threshold, rootMargin: '0px 0px -8% 0px' },
    );
    io.observe(target);
  }
  reveal(maggie, 'maggie-in', 0.35);
  reveal(document.querySelector('.fridge-layout'), 'fridge-in', 0.18);
  reveal(document.querySelector('.stamp-collage'), 'closing-in', 0.25);
  reveal(document.querySelector('.plan-grid'), 'pricing-in', 0.2);
  // hero is in view on load
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      root.classList.add('hero-in');
    });
  });

  // safety: if anything is still hidden after 6s and on screen, show it
  setTimeout(() => {
    for (const s of ['.maggie-band', '.fridge-layout', '.closing-band', '.plan-grid']) {
      const el = document.querySelector(s);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.top < innerHeight && r.bottom > 0) {
        const map = {
          '.maggie-band': 'maggie-in',
          '.fridge-layout': 'fridge-in',
          '.closing-band': 'closing-in',
          '.plan-grid': 'pricing-in',
        };
        el.classList.add(map[s]);
        if (s === '.maggie-band') maggie.classList.add('maggie-in');
      }
    }
  }, 6000);

  // parallax: subtle, transform-free (translate property), only while section is near viewport
  const items = [];
  function add(sel, speed) {
    for (const el of document.querySelectorAll(sel)) {
      items.push({ el: el, speed: speed });
    }
  }
  add('.pin-flyer', -0.05);
  add('.pin-email', 0.04);
  add('.pin-photo', -0.07);
  add('.pin-chat', 0.035);
  add('.pin-sticky', -0.045);
  add('.stamp.s1', -0.05);
  add('.stamp.s2', 0.035);
  add('.stamp.s3', -0.03);
  add('.stamp.s4', 0.05);
  add('.stamp.s5', -0.06);
  add('.polaroid', 0.06);
  add('.tearoff', -0.04);
  let ticking = false;
  function update() {
    ticking = false;
    const vh = innerHeight;
    for (const it of items) {
      const r = it.el.getBoundingClientRect();
      if (r.bottom < -100 || r.top > vh + 100) continue;
      const center = r.top + r.height / 2;
      let off = (center - vh / 2) * it.speed;
      off = Math.max(-22, Math.min(22, off));
      it.el.style.setProperty('--py', `${off.toFixed(1)}px`);
    }
  }
  function onScroll() {
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(update);
    }
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  update();

  reduce.addEventListener?.('change', (e) => {
    if (e.matches) {
      root.classList.remove('motion');
    }
  });
})();
