// The launcher's backdrop: the drifting starfield and the two slow glows from
// the Space Client trailer, behind every page. Colours come from the theme
// (--space, --star, --glow-1, --glow-2), so light and dark each get their own.

let canvas, ctx, stars = [], raf = 0, on = false, last = 0, t0 = 0;
const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");

function seedStars(w, h) {
  // Deterministic, so the sky does not reshuffle on every resize
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const count = Math.round(Math.min(520, (w * h) / 4200));
  stars = Array.from({ length: count }, () => ({ x: rnd(), y: rnd(), z: 0.2 + rnd() * 0.8, p: rnd() * 6.28 }));
}

function resize() {
  if (!canvas) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  seedStars(innerWidth, innerHeight);
  draw(performance.now());
}

function draw(now) {
  const t = (now - t0) / 1000;
  const w = innerWidth, h = innerHeight;
  const css = getComputedStyle(document.documentElement);
  const star = css.getPropertyValue("--star").trim() || "255,255,255";
  const strength = parseFloat(css.getPropertyValue("--star-alpha")) || 0.8;
  ctx.clearRect(0, 0, w, h);
  const still = reduced?.matches;
  for (const s of stars) {
    const x = ((s.x * w - (still ? 0 : t * 14 * s.z)) % w + w) % w;
    const twinkle = still ? 1 : 0.75 + 0.25 * Math.sin(t * 1.6 + s.p);
    ctx.fillStyle = `rgba(${star},${(0.2 + 0.6 * s.z * twinkle) * strength})`;
    ctx.beginPath();
    ctx.arc(x, s.y * h, s.z * 1.4, 0, 6.283);
    ctx.fill();
  }
  const g1 = document.getElementById("space-g1"), g2 = document.getElementById("space-g2");
  if (g1 && !still) {
    g1.style.transform = `translate(${w * 0.28 + Math.sin(t * 0.12) * w * 0.14}px, ${h * 0.05 + Math.cos(t * 0.09) * h * 0.16}px)`;
    g2.style.transform = `translate(${w * 0.58 + Math.cos(t * 0.1) * w * 0.15}px, ${h * 0.45 + Math.sin(t * 0.075) * h * 0.13}px)`;
  }
}

function loop(now) {
  raf = 0;
  if (!on) return;
  // 30 frames a second is plenty for something this slow
  if (now - last >= 33) { last = now; draw(now); }
  if (!document.hidden && !reduced?.matches) raf = requestAnimationFrame(loop);
}

/** Turns the backdrop on or off; off leaves the plain page colour. */
export function setSpace(enabled) {
  on = !!enabled;
  document.documentElement.classList.toggle("space", on);
  if (!canvas) {
    canvas = document.getElementById("space-stars");
    if (!canvas) return;
    ctx = canvas.getContext("2d");
    t0 = performance.now();
    addEventListener("resize", resize);
    document.addEventListener("visibilitychange", () => { if (on && !document.hidden && !raf) raf = requestAnimationFrame(loop); });
    resize();
  }
  if (on && !raf) raf = requestAnimationFrame(loop);
}

/** Redraws once, for a theme change while the animation is paused. */
export function repaintSpace() { if (canvas && on) draw(performance.now()); }
