const random = (min, max) => min + Math.random() * (max - min);

function fit(canvas) {
  const ratio = Math.min(devicePixelRatio || 1, 2);
  canvas.width = innerWidth * ratio;
  canvas.height = innerHeight * ratio;
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  return ctx;
}

/** Gentle snowfall. Larger flakes are drawn as six-armed snowflakes. */
export function startSnow(canvas) {
  let ctx = fit(canvas);
  const flakes = Array.from({ length: Math.min(90, Math.round(innerWidth / 13)) }, () => ({
    x: Math.random(), y: random(0, innerHeight), size: random(1.2, 3.4), fancy: Math.random() < 0.2,
    speed: random(18, 46), sway: random(8, 26), phase: random(0, 7), turn: random(-0.5, 0.5),
  }));
  let last = performance.now();

  function frame(now) {
    const seconds = Math.min((now - last) / 1000, 0.05);
    last = now;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.fillStyle = ctx.strokeStyle = 'rgba(255,255,255,.8)';
    ctx.lineWidth = 1.3;
    for (const flake of flakes) {
      flake.y += flake.speed * seconds;
      if (flake.y > innerHeight + 12) { flake.y = -12; flake.x = Math.random(); }
      const x = flake.x * innerWidth + Math.sin(now / 1600 + flake.phase) * flake.sway;
      if (flake.fancy) drawSnowflake(ctx, x, flake.y, flake.size + 5, (now / 1000) * flake.turn);
      else { ctx.beginPath(); ctx.arc(x, flake.y, flake.size, 0, 7); ctx.fill(); }
    }
    requestAnimationFrame(frame); // browsers pause this in hidden tabs
  }
  addEventListener('resize', () => { ctx = fit(canvas); });
  requestAnimationFrame(frame);
}

function drawSnowflake(ctx, x, y, radius, angle) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    ctx.rotate(Math.PI / 3);
    ctx.moveTo(0, 0); ctx.lineTo(0, -radius);
    ctx.moveTo(-radius * 0.25, -radius * 0.85); ctx.lineTo(0, -radius * 0.58); ctx.lineTo(radius * 0.25, -radius * 0.85);
  }
  ctx.stroke();
  ctx.restore();
}

/** One celebratory burst of stars, paper and snowflakes from a point. */
export function burst(canvas, x, y) {
  const ctx = fit(canvas);
  const colours = ['#e6b54a', '#f4cf7c', '#ffffff', '#c22431', '#2f9a73'];
  const pieces = Array.from({ length: 130 }, (_, i) => {
    const angle = random(-Math.PI * 0.92, -Math.PI * 0.08);
    const speed = random(260, 860);
    return {
      x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, spin: random(-6, 6), angle: random(0, 6),
      size: random(5, 11), colour: colours[i % colours.length], kind: i % 3, life: random(2.2, 3.4),
    };
  });
  let last = performance.now();
  let age = 0;

  function frame(now) {
    const seconds = Math.min((now - last) / 1000, 0.05);
    last = now;
    age += seconds;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    let alive = false;
    for (const p of pieces) {
      if (age > p.life) continue;
      alive = true;
      p.vx *= 1 - 1.5 * seconds;
      p.vy = p.vy * (1 - 1.5 * seconds) + 520 * seconds;
      p.x += p.vx * seconds;
      p.y += p.vy * seconds;
      p.angle += p.spin * seconds;
      ctx.globalAlpha = Math.min(1, (p.life - age) * 2);
      ctx.fillStyle = ctx.strokeStyle = p.colour;
      ctx.lineWidth = 2;
      if (p.kind === 0) drawSnowflake(ctx, p.x, p.y, p.size, p.angle);
      else {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        if (p.kind === 1) ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
        else {
          ctx.beginPath();
          for (let i = 0; i < 8; i++) {
            const r = i % 2 ? p.size * 0.28 : p.size;
            ctx.lineTo(Math.cos((i * Math.PI) / 4) * r, Math.sin((i * Math.PI) / 4) * r);
          }
          ctx.fill();
        }
        ctx.restore();
      }
    }
    if (alive) requestAnimationFrame(frame);
    else ctx.clearRect(0, 0, innerWidth, innerHeight);
  }
  requestAnimationFrame(frame);
}
