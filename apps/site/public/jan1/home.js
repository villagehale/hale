document.documentElement.classList.add('js');

(() => {
  const slip = document.getElementById('classSlip');
  if (!slip) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || !('IntersectionObserver' in window)) {
    slip.classList.add('is-printed');
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          slip.classList.add('is-printed');
          io.disconnect();
        }
      }
    },
    { threshold: 0.45 },
  );
  io.observe(slip);
})();

/* Hero iPhone chat: same pacing as the live villagehale.com hero.
     Step unit 1000ms desktop / 700ms mobile; enter 400ms; "yes" at 0.6, typing, reply at 1.6;
     hold 3s after the end, fade 280ms, replay. Starts when the phone is in view. */
(() => {
  const phone = document.querySelector('.iphone');
  if (!phone) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const steps = [].slice.call(phone.querySelectorAll('[data-hero-step]'));
  const typing = phone.querySelector('.ios-typing');
  const ease = 'cubic-bezier(.4,0,.2,1)';
  let anims = [];
  let timers = [];
  let visible = false;
  function clearAll() {
    for (const a of anims) {
      a.cancel();
    }
    anims = [];
    for (const t of timers) {
      clearTimeout(t);
    }
    timers = [];
    phone.classList.remove('hero-anim');
  }
  function later(fn, ms) {
    timers.push(setTimeout(fn, ms));
  }

  function play() {
    clearAll();
    if (reduce.matches || !visible) return;
    phone.classList.add('hero-anim');
    const mobile = window.matchMedia('(max-width: 640px)').matches;
    const unit = mobile ? 700 : 1000;
    const dist = mobile ? 4 : 8;
    let end = 0;
    for (const el of steps) {
      const delay = Number(el.dataset.heroStep) * unit;
      const parts = el.classList.contains('hale')
        ? [el.querySelector('.ios-sender'), el.querySelector('.ios-bubble, .ios-link')]
        : [el];
      for (const p of parts) {
        if (!p) continue;
        anims.push(
          p.animate(
            [
              { opacity: 0, transform: `translateY(${dist}px) scale(.96)` },
              { opacity: 1, transform: 'translateY(0) scale(1)' },
            ],
            { duration: 400, delay: delay, easing: ease, fill: 'both' },
          ),
        );
      }
      if (el.classList.contains('me')) {
        anims.push(
          el.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: 400,
            delay: delay,
            fill: 'both',
          }),
        );
      } else {
        const parentDelay =
          typing && el.contains(typing) ? delay - Math.min(delay, 0.7 * unit) : delay;
        anims.push(
          el.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: parentDelay < delay ? 1 : 400,
            delay: parentDelay,
            fill: 'both',
          }),
        );
      }
      if (typing && el.contains(typing)) {
        const tdur = Math.min(delay, 0.7 * unit);
        const tstart = delay - tdur;
        anims.push(
          typing.animate(
            [
              { opacity: 0 },
              { opacity: 1, offset: 0.08 },
              { opacity: 1, offset: 0.9 },
              { opacity: 0 },
            ],
            { duration: tdur, delay: tstart, fill: 'both' },
          ),
        );
        [].slice.call(typing.children).forEach((dot, i) => {
          anims.push(
            dot.animate(
              [
                { opacity: 0.35, transform: 'translateY(0)' },
                { opacity: 1, transform: 'translateY(-2px)' },
                { opacity: 0.35, transform: 'translateY(0)' },
              ],
              {
                duration: tdur / 2,
                delay: tstart + (i * tdur) / 8,
                iterations: 2,
                easing: ease,
                fill: 'both',
              },
            ),
          );
        });
      }
      end = Math.max(end, delay + 400);
    }
    later(() => {
      const fades = [].slice
        .call(phone.querySelectorAll('.ios-thread > *'))
        .map((el) =>
          el.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 280,
            easing: ease,
            fill: 'forwards',
          }),
        );
      anims = anims.concat(fades);
      later(() => {
        for (const a of fades) {
          a.cancel();
        }
        if (visible && !document.hidden) play();
      }, 280);
    }, end + 3000);
  }

  if (!('IntersectionObserver' in window)) return;
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const v = e.isIntersecting && e.intersectionRatio >= 0.28;
        if (v && !visible) {
          visible = true;
          play();
        } else if (!v && visible) {
          visible = false;
          clearAll();
        }
      }
    },
    { threshold: [0, 0.28] },
  );
  io.observe(phone);
  document.addEventListener('visibilitychange', () => {
    // The mockup leaves in-flight hero timers alone when the tab hides.
  });
  reduce.addEventListener?.('change', () => {
    if (reduce.matches) clearAll();
    else play();
  });
})();

/* Group chat shuffle: swipe / drag left or right, arrows, buttons, dots. */
(() => {
  const root = document.getElementById('chatShuffle');
  if (!root) return;
  const stage = document.getElementById('csStage');
  const cards = [].slice.call(stage.querySelectorAll('.cs-card'));
  const dots = [].slice.call(root.querySelectorAll('.cs-dot'));
  const live = root.querySelector('.cs-live');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  let order = cards.map((_, i) => i);
  const state = cards.map(() => ({ x: 0, y: 0, r: 0, s: 1, o: 1, z: 0 }));
  let anims = cards.map(() => null);
  let width = cards[0].offsetWidth || 236;
  let raf = 0;
  let gesture = null;
  let interacted = false;
  let autoTimer = null;
  let inView = false;
  const DURATION = 420;

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }
  function lerp(a, b, t) {
    return a + (b - a) * t;
  }
  function copy(a) {
    return { x: a.x, y: a.y, r: a.r, s: a.s, o: a.o, z: a.z };
  }
  function mix(a, b, t) {
    return {
      x: lerp(a.x, b.x, t),
      y: lerp(a.y, b.y, t),
      r: lerp(a.r, b.r, t),
      s: lerp(a.s, b.s, t),
      o: lerp(a.o, b.o, t),
      z: a.z,
    };
  }
  function measure() {
    width = cards[0].offsetWidth || width;
  }
  function rest(pos) {
    if (pos === 0) return { x: 0, y: 0, r: 0, s: 1, o: 1, z: 30 };
    // Only the front phone is visible at rest; the others sit directly behind it.
    return { x: 0, y: 0, r: 0, s: 0.95, o: 0, z: pos === 1 ? 20 : 10 };
  }
  function tilted(x) {
    return clamp((x / width) * 10, -12, 12);
  }

  // Damped spring. Velocity is the initial change in progress per normalized second.
  function spring(t) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    const z = 0.78;
    const om = 9.5;
    const wd = om * Math.sqrt(1 - z * z);
    return 1 - Math.exp(-z * om * t) * (Math.cos(wd * t) + ((z * om) / wd) * Math.sin(wd * t));
  }
  function springAxis(from, to, velocity, t, duration) {
    if (t <= 0) return from;
    if (t >= 1) return to;
    const z = 0.78;
    const om = 9.5;
    const wd = om * Math.sqrt(1 - z * z);
    const d0 = from - to;
    const v = (velocity * duration) / 1000;
    const d =
      Math.exp(-z * om * t) * (Math.cos(wd * t) + ((v + z * om * d0) / wd) * Math.sin(wd * t));
    return to + d;
  }
  function hermite(from, to, v0, v1, t, duration) {
    const t2 = t * t;
    const t3 = t2 * t;
    const sec = duration / 1000;
    return (
      (2 * t3 - 3 * t2 + 1) * from +
      (t3 - 2 * t2 + t) * sec * v0 +
      (-2 * t3 + 3 * t2) * to +
      (t3 - t2) * sec * v1
    );
  }

  const painted = cards.map(() => null);
  function paint(i) {
    const a = state[i];
    const c = cards[i];
    const p = painted[i];
    c.style.transform = `translate3d(${a.x.toFixed(2)}px,${a.y.toFixed(2)}px,0) rotate(${a.r.toFixed(3)}deg) scale(${a.s.toFixed(4)})`;
    if (!p || p.o !== a.o) c.style.opacity = String(a.o);
    if (!p || p.z !== a.z) c.style.zIndex = String(a.z);
    painted[i] = copy(a);
  }
  function paintAll() {
    cards.forEach((_, i) => {
      paint(i);
    });
  }
  function running() {
    return anims.some((a) => a !== null);
  }
  function schedule() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  // Accessibility and controls change only once, when a new chat is selected.
  function select() {
    order.forEach((ci, pos) => {
      cards[ci].dataset.pos = String(pos);
      cards[ci].setAttribute('aria-hidden', pos === 0 ? 'false' : 'true');
    });
    dots.forEach((d, i) => {
      d.setAttribute('aria-selected', i === order[0] ? 'true' : 'false');
    });
  }
  function announce() {
    if (live) live.textContent = cards[order[0]].getAttribute('aria-label');
  }

  function rotated(dir, steps) {
    const n = order.length;
    const k = steps || 1;
    const next = order.slice();
    if (dir > 0) return next.slice(k).concat(next.slice(0, k));
    return next.slice(n - k).concat(next.slice(0, n - k));
  }

  function frame(now) {
    raf = 0;
    cards.forEach((_, i) => {
      const a = anims[i];
      if (!a) return;
      const elapsed = Math.max(0, now - a.start);
      const t = clamp(elapsed / a.duration, 0, 1);
      state[i] = a.sample(elapsed, t);
      if (t >= 1) {
        state[i] = copy(state[i]);
        anims[i] = null;
      }
    });
    if (gesture?.horizontal) paintDrag(now);
    paintAll();
    if (running() || (gesture?.horizontal && gesture.recovering && now - gesture.start < 260))
      schedule();
  }

  function settle(velocity) {
    const now = performance.now();
    measure();
    order.forEach((ci, pos) => {
      const from = copy(state[ci]);
      const to = rest(pos);
      anims[ci] = {
        start: now,
        duration: DURATION,
        sample: (_, t) => {
          const a = mix(from, to, spring(t));
          if (pos === 0) a.x = springAxis(from.x, 0, velocity || 0, t, DURATION);
          const f = clamp(t / (pos === 0 ? 0.5 : 0.8), 0, 1);
          a.o = lerp(from.o, to.o, f * f * (3 - 2 * f));
          a.z = to.z;
          // Keep the dragged front card above the others while it returns.
          if (pos === 0) a.z = 60;
          return t >= 1 ? copy(to) : a;
        },
      };
    });
    if (reduce.matches) finishNow();
    schedule();
  }

  function finishNow() {
    order.forEach((ci, pos) => {
      state[ci] = rest(pos);
      anims[ci] = null;
    });
    paintAll();
  }

  function commit(dir, velocity, targetIndex) {
    measure();
    const now = performance.now();
    const outgoing = order[0];
    const n = order.length;
    let steps = 1;
    if (typeof targetIndex === 'number') {
      const k = order.indexOf(targetIndex);
      steps = dir > 0 ? k : n - k;
    }
    order = rotated(dir, steps);
    select();
    announce();

    if (reduce.matches) {
      finishNow();
      return;
    }

    const sign = dir > 0 ? -1 : 1;
    const topFrom = copy(state[outgoing]);
    const destination = rest(order.indexOf(outgoing));
    const exitDuration = 175;
    let v = (velocity || 0) * 1000; // px per second
    if (v * sign < 0) v = 0;

    let exitX = sign * Math.max(width * 1.28, Math.abs(topFrom.x) + width * 0.22);
    // If an interrupted card is already beyond the normal exit, keep moving outward.
    if ((exitX - topFrom.x) * sign < width * 0.1) exitX = topFrom.x + sign * width * 0.3;
    const distance = Math.abs(exitX - topFrom.x);
    v = sign * Math.min(Math.abs(v), (distance / (exitDuration / 1000)) * 2.2);
    const exitY = topFrom.y + 8;
    const exitR = sign * 12;
    const endV = ((sign * distance) / (exitDuration / 1000)) * 0.65;

    // Layering: outgoing card stays above the incoming card until it has left.
    const finalZ = cards.map(() => 0);
    order.forEach((ci, pos) => {
      finalZ[ci] = rest(pos).z;
    });

    order.forEach((ci, pos) => {
      if (ci === outgoing) return;
      const from = copy(state[ci]);
      const to = rest(pos);
      anims[ci] = {
        start: now,
        duration: DURATION,
        sample: (elapsed, t) => {
          const a = mix(from, to, spring(t));
          const f = clamp(elapsed / (pos === 0 ? 100 : 140), 0, 1);
          a.o = lerp(from.o, to.o, f * f * (3 - 2 * f));
          a.z = finalZ[ci];
          return t >= 1 ? copy(to) : a;
        },
      };
    });

    anims[outgoing] = {
      start: now,
      duration: DURATION,
      sample: (elapsed, _t) => {
        if (elapsed < exitDuration) {
          const u = elapsed / exitDuration;
          const x = hermite(topFrom.x, exitX, v, endV, u, exitDuration);
          const e = u * u * (3 - 2 * u);
          const fade = clamp((u - 0.5) / 0.5, 0, 1);
          return {
            x: x,
            y: lerp(topFrom.y, exitY, e),
            r: lerp(topFrom.r, exitR, 1 - (1 - u) * (1 - u)),
            s: lerp(topFrom.s, 0.97, e),
            o: topFrom.o * (1 - fade * fade * (3 - 2 * fade)),
            z: 60,
          };
        }
        // Once it has faded out, place it hidden directly behind the new front card.
        return copy(destination);
      },
    };
    // The next frame paints the new state; keep the current frame continuous.
    schedule();
  }

  function resetGestureClasses() {
    stage.classList.remove('is-dragging');
  }
  function clearGesture() {
    const g = gesture;
    gesture = null;
    resetGestureClasses();
    if (g) {
      try {
        if (stage.hasPointerCapture(g.id)) stage.releasePointerCapture(g.id);
      } catch (_err) {}
    }
    return g;
  }

  function go(dir, targetIndex) {
    if (gesture) {
      const wasHorizontal = gesture.horizontal;
      clearGesture();
      if (wasHorizontal) paintAll();
    }
    commit(dir, 0, targetIndex);
  }
  function goTo(i) {
    const k = order.indexOf(i);
    if (k <= 0) return;
    if (k <= order.length / 2) go(1, i);
    else go(-1, i);
  }

  function paintDrag(now) {
    const g = gesture;
    const top = g.top;
    const dx = g.dx;
    const from = g.from[top];
    const p = clamp(Math.abs(dx) / (width * 0.72), 0, 1);
    const dir = dx < 0 ? 1 : -1;
    const nextOrder = rotated(dir);
    const incoming = nextOrder[0];
    const recovery = g.recovering ? spring(clamp((now - g.start) / 250, 0, 1)) : 1;

    cards.forEach((_, i) => {
      if (i === top) {
        state[i] = {
          x: from.x + dx,
          y: lerp(from.y, 0, Math.max(p, g.recovering ? recovery : p)),
          r: lerp(from.r, 0, Math.max(p, g.recovering ? recovery : 0)) + tilted(dx),
          s: lerp(from.s, 1, Math.max(p, g.recovering ? recovery : p)),
          o: lerp(from.o, 1, Math.max(p, g.recovering ? recovery : p)),
          z: 60,
        };
        return;
      }
      const logical = order.indexOf(i);
      const base = mix(g.from[i], rest(logical), recovery);
      let reveal = clamp(Math.abs(dx) / (width * 0.1), 0, 1);
      reveal = reveal * reveal * (3 - 2 * reveal);
      let a;
      if (i === incoming) {
        a = mix(base, rest(0), p);
        a.o = lerp(base.o, 1, reveal);
        a.z = 40;
      } else {
        a = copy(base);
        a.o = base.o * (1 - reveal);
        a.z = 20;
      }
      state[i] = a;
    });
  }

  function releaseVelocity(g, now) {
    const samples = g.samples;
    if (samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    if (now - last.t > 90) return 0;
    let first = samples[0];
    for (let i = 0; i < samples.length; i++) {
      if (last.t - samples[i].t <= 100) {
        first = samples[i];
        break;
      }
    }
    const dt = last.t - first.t;
    return dt > 0 ? (last.x - first.x) / dt : 0;
  }

  stage.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0) || gesture) return;
    userActed();
    measure();
    const now = performance.now();
    gesture = {
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      x: e.clientX,
      y: e.clientY,
      dx: 0,
      horizontal: false,
      samples: [{ x: e.clientX, t: now }],
    };
  });

  function move(e) {
    const g = gesture;
    if (!g || e.pointerId !== g.id) return;
    const mx = e.clientX - g.sx;
    const my = e.clientY - g.sy;
    if (!g.horizontal) {
      if (Math.abs(my) > 7 && Math.abs(my) >= Math.abs(mx)) {
        clearGesture();
        return;
      }
      if (Math.abs(mx) < 6 || Math.abs(mx) <= Math.abs(my) * 1.1) return;
      g.horizontal = true;
      g.top = order[0];
      g.recovering = running();
      g.from = state.map(copy);
      g.start = performance.now();
      anims = cards.map(() => null);
      stage.classList.add('is-dragging');
      try {
        stage.setPointerCapture(g.id);
      } catch (_err) {}
    }
    if (e.cancelable) e.preventDefault();
    g.x = e.clientX;
    g.y = e.clientY;
    g.dx = mx;
    const now = performance.now();
    g.samples.push({ x: e.clientX, t: now });
    if (g.samples.length > 12) g.samples.shift();
    schedule();
  }

  function end(e, cancelled) {
    const g = gesture;
    if (!g || e.pointerId !== g.id) return;
    if (!g.horizontal) {
      clearGesture();
      return;
    }
    const now = performance.now();
    if (!cancelled) {
      g.dx = e.clientX - g.sx;
      const last = g.samples[g.samples.length - 1];
      if (last.x !== e.clientX) g.samples.push({ x: e.clientX, t: now });
    }
    paintDrag(now);
    const v = cancelled ? 0 : releaseVelocity(g, now);
    const dx = g.dx;
    clearGesture();

    const same = dx !== 0 && v !== 0 && dx < 0 === v < 0;
    const flick = same && Math.abs(v) >= 0.3 && Math.abs(dx) >= 8;
    const reversed = !same && Math.abs(v) >= 0.55;
    const far = Math.abs(dx) >= width * 0.25;
    if (!cancelled && (flick || (far && !reversed))) commit(dx < 0 ? 1 : -1, v);
    else settle(v * 1000);
    schedule();
  }

  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', (e) => {
    end(e, false);
  });
  window.addEventListener('pointercancel', (e) => {
    end(e, true);
  });
  stage.addEventListener('lostpointercapture', (e) => {
    if (e.target === stage && gesture && gesture.horizontal && e.pointerId === gesture.id)
      end(e, true);
  });
  stage.addEventListener(
    'touchmove',
    (e) => {
      if (gesture?.horizontal && e.cancelable) e.preventDefault();
    },
    { passive: false },
  );
  stage.addEventListener('dragstart', (e) => {
    e.preventDefault();
  });
  stage.addEventListener('selectstart', (e) => {
    e.preventDefault();
  });

  root.querySelector('.cs-prev').addEventListener('click', () => {
    userActed();
    go(-1);
  });
  root.querySelector('.cs-next').addEventListener('click', () => {
    userActed();
    go(1);
  });
  dots.forEach((d, i) => {
    d.addEventListener('click', () => {
      userActed();
      goTo(i);
    });
  });
  root.setAttribute('tabindex', '0');
  root.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      userActed();
      go(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      userActed();
      go(-1);
    }
  });

  window.addEventListener('resize', () => {
    measure();
    if (!gesture && !running()) finishNow();
  });

  // slow auto-advance until the user interacts
  function userActed() {
    interacted = true;
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
    }
  }
  function startAuto() {
    if (interacted || autoTimer || reduce.matches) return;
    autoTimer = setInterval(() => {
      if (inView && !document.hidden && !gesture && !running() && !interacted) go(1);
    }, 4800);
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          inView = e.isIntersecting && e.intersectionRatio >= 0.4;
          if (inView) startAuto();
        }
      },
      { threshold: [0, 0.4] },
    ).observe(stage);
  }

  select();
  finishNow();
})();
