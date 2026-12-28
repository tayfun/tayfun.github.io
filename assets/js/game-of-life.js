/*
 * Game of Life running behind the site header.
 *
 * Design goals (in order):
 *   1. As little CPU as possible.
 *   2. Subtle visual: a low-density, low-opacity cellular automaton that
 *      complements the existing drifting gradient on the header.
 *
 * Why it's cheap:
 *   - The simulation runs on a tiny grid (~150 × ~22 cells ≈ 3.3k cells)
 *     whose internal pixel resolution matches its grid size; CSS scales it
 *     up to fill the header. No anti-aliasing, no per-frame redraw.
 *   - A single `setInterval` drives both step + paint, so we don't pay the
 *     `requestAnimationFrame` cost when nothing visible needs updating.
 *   - The loop is paused when the header is off-screen (IntersectionObserver)
 *     or when the tab is hidden (visibilitychange).
 *   - If the grid stabilises (no change in 30 generations), the loop is
 *     paused until the user scrolls back to / away from the header.
 *   - When the population dies out, a sparse random pattern is seeded so
 *     the simulation can resume without user interaction.
 *   - `prefers-reduced-motion: reduce` renders exactly one static frame.
 *
 * Theme: the cell color is read from `--c-accent` on every draw, so theme
 * switches (light/dark) propagate automatically.
 */
(function () {
  "use strict";

  var canvas = document.getElementById("header-gol");
  if (!canvas) return;
  if (!canvas.getContext) return;

  var ctx = canvas.getContext("2d", { alpha: true });

  // --- Tunables (small grid + slow step rate = trivial CPU) ---
  var STEP_MS = 110;          // ~9 generations per second
  var STABLE_LIMIT = 30;      // generations with no change → pause
  var DEAD_THRESHOLD = 0.015; // <1.5% of cells alive → re-seed
  var INITIAL_DENSITY = 0.18; // 18% live cells in a fresh random seed
  var MIN_COLS = 40;
  var MAX_COLS = 110;
  var MIN_ROWS = 7;
  var MAX_ROWS = 18;
  var CELL_TARGET_PX = 12;    // display size of one cell after CSS scaling

  // --- State ---
  var cols = 0;
  var rows = 0;
  var bufA = null;
  var bufB = null;
  var cur = null; // points at the live grid (a Uint8Array view of bufA or bufB)
  var nxt = null;
  var lastHash = 0;
  var stableCount = 0;
  var paused = false;       // paused because stable
  var inView = true;        // tracked by IntersectionObserver
  var visible = true;       // tracked by visibilitychange
  var reducedMotion = false;
  var timer = null;
  var resizeRaf = 0;
  var hoverEl = null;       // overlay that previews the hover-targeted cell
  var hoverX = -1;          // current hover cell (grid coords), -1 = hidden
  var hoverY = -1;
  hoverEl = document.getElementById("header-gol-hover");
  var held = null;          // cells painted by the current drag, kept alive
  var dragId = null;        // pointerId of the active drag, null = none
  var dragX = 0;            // last drag position (grid coords)
  var dragY = 0;

  // --- Helpers ---
  function makeGrid() { return new Uint8Array(cols * rows); }

  function seedRandom() {
    for (var i = 0; i < cur.length; i++) {
      cur[i] = Math.random() < INITIAL_DENSITY ? 1 : 0;
    }
  }

  // Cheap content hash so we can detect "the grid stopped changing".
  function hash() {
    var h = 2166136261 >>> 0;
    for (var i = 0; i < cur.length; i++) {
      h ^= cur[i];
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  }

  // One generation of B3/S23 on a toroidal grid (edges wrap so patterns
  // don't pile up at the borders).
  function step() {
    var w = cols, h = rows;
    var a = cur, b = nxt;
    for (var y = 0; y < h; y++) {
      var ym = y === 0 ? h - 1 : y - 1;
      var yp = y === h - 1 ? 0 : y + 1;
      var rowY = y * w;
      var rowYm = ym * w;
      var rowYp = yp * w;
      for (var x = 0; x < w; x++) {
        var xl = x === 0 ? w - 1 : x - 1;
        var xr = x === w - 1 ? 0 : x + 1;
        var n =
          a[rowYm + xl] + a[rowYm + x] + a[rowYm + xr] +
          a[rowY  + xl]                   + a[rowY  + xr] +
          a[rowYp + xl] + a[rowYp + x] + a[rowYp + xr];
        var self = a[rowY + x];
        // Survive with 2 or 3 neighbours; born with exactly 3.
        b[rowY + x] = (self && (n === 2 || n === 3)) || (!self && n === 3) ? 1 : 0;
      }
    }
    var tmp = cur; cur = nxt; nxt = tmp;
  }

  // Force the cells painted by the current drag to stay alive.
  function applyHeld() {
    for (var i = 0; i < held.length; i++) if (held[i]) cur[i] = 1;
  }

  function liveCount() {
    var c = 0;
    for (var i = 0; i < cur.length; i++) c += cur[i];
    return c;
  }

  function readAccent() {
    var v = getComputedStyle(document.documentElement).getPropertyValue("--c-accent");
    return (v && v.trim()) || "#0e8ea0";
  }

  function draw() {
    // Match the internal pixel resolution to the grid: one canvas pixel
    // per cell. CSS upscales it for us.
    if (canvas.width !== cols || canvas.height !== rows) {
      canvas.width = cols;
      canvas.height = rows;
    }
    ctx.clearRect(0, 0, cols, rows);
    ctx.fillStyle = readAccent();
    // Most cells are dead; only paint live ones. ~3000 fillRects/step
    // at full density is still cheap, and density is usually much lower.
    var w = cols;
    for (var y = 0; y < rows; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        if (cur[row + x]) ctx.fillRect(x, y, 1, 1);
      }
    }
  }

  function tick() {
    step();
    if (dragId !== null) applyHeld();
    var h = hash();
    if (h === lastHash) {
      stableCount++;
      if (stableCount >= STABLE_LIMIT && dragId === null) {
        paused = true;
        pause();
        return;
      }
    } else {
      stableCount = 0;
      lastHash = h;
    }
    if (liveCount() < cols * rows * DEAD_THRESHOLD) {
      seedRandom();
      if (dragId !== null) applyHeld();
      lastHash = hash();
      stableCount = 0;
    }
    draw();
  }

  function start() {
    if (timer || reducedMotion) return;
    if (!inView || !visible) return;
    paused = false;
    timer = setInterval(tick, STEP_MS);
  }

  function pause() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function shouldRun() {
    return !reducedMotion && inView && visible && !paused;
  }

  function sync() {
    if (shouldRun()) start(); else pause();
  }

  // Build an SVG mask that fades the canvas out behind the title/tagline
  // text block and the nav buttons. White = canvas visible, black = hidden;
  // a feGaussianBlur gives the masked regions a soft feathered edge so the
  // GoL doesn't look like it's clipped to a rectangle.
  function buildMask() {
    var host = canvas.parentElement;
    if (!host) return "none";
    var rect = host.getBoundingClientRect();
    var w = Math.max(1, Math.round(rect.width));
    var h = Math.max(1, Math.round(rect.height));
    if (w === 0 || h === 0) return "none";

    var textEl = host.querySelector(".site-header__text");
    var navEl = host.querySelector(".site-nav");

    // Pad around the masked rects so the blur has room to feather.
    var padX = 18;
    var padY = 14;

    function maskRect(el) {
      if (!el) return null;
      var r = el.getBoundingClientRect();
      var x1 = Math.max(0, r.left - rect.left - padX);
      var y1 = Math.max(0, r.top - rect.top - padY);
      var x2 = Math.min(w, r.right - rect.left + padX);
      var y2 = Math.min(h, r.bottom - rect.top + padY);
      if (x2 <= x1 || y2 <= y1) return null;
      return [x1, y1, x2 - x1, y2 - y1];
    }

    var tr = maskRect(textEl);
    var nr = maskRect(navEl);
    if (!tr && !nr) return "none";

    var parts = [];
    parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">');
    parts.push('<defs><filter id="b" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="6"/></filter></defs>');
    parts.push('<mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="' + w + '" height="' + h + '">');
    parts.push('<rect width="' + w + '" height="' + h + '" fill="white"/>');
    if (tr) parts.push('<rect x="' + tr[0] + '" y="' + tr[1] + '" width="' + tr[2] + '" height="' + tr[3] + '" fill="black" filter="url(#b)"/>');
    if (nr) parts.push('<rect x="' + nr[0] + '" y="' + nr[1] + '" width="' + nr[2] + '" height="' + nr[3] + '" fill="black" filter="url(#b)"/>');
    parts.push('</mask>');
    parts.push('<rect width="' + w + '" height="' + h + '" fill="white" mask="url(#m)"/>');
    parts.push('</svg>');

    return 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(parts.join("")) + '")';
  }

  function applyMask() {
    var m = buildMask();
    canvas.style.mask = m;
    canvas.style.webkitMask = m;
  }

  function resize() {
    resizeRaf = 0;
    var host = canvas.parentElement;
    if (!host) return;
    var rect = host.getBoundingClientRect();
    var w = Math.max(1, Math.floor(rect.width));
    var h = Math.max(1, Math.floor(rect.height));
    if (w === 0 || h === 0) return;

    // Pick a single cellPx that satisfies the MIN/MAX bounds on *both*
    // dimensions so the canvas cells stay square on screen (independent
    // per-dimension math would let the MIN_COLS clamp on narrow viewports
    // produce rectangular cells). CELL_TARGET_PX is the design target;
    // we step up if either bound's MAX would be exceeded, down if either
    // bound's MIN would be missed.
    var cellPx = CELL_TARGET_PX;
    var lowerBound = Math.max(w / MAX_COLS, h / MAX_ROWS);
    var upperBound = Math.min(w / MIN_COLS, h / MIN_ROWS);
    if (CELL_TARGET_PX < lowerBound) cellPx = lowerBound;
    else if (CELL_TARGET_PX > upperBound) cellPx = upperBound;
    // Infeasible aspect ratios (lowerBound > upperBound) keep lowerBound;
    // one of the bounds will be violated — the clamp below is a safety net.
    var newCols = Math.max(MIN_COLS, Math.min(MAX_COLS, Math.round(w / cellPx)));
    var newRows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.round(h / cellPx)));

    // Always refresh the mask; the title block or nav can move / wrap even
    // if the header's outer dimensions don't change.
    applyMask();

    if (newCols === cols && newRows === rows && bufA) return;

    cols = newCols;
    rows = newRows;
    bufA = makeGrid();
    bufB = makeGrid();
    held = makeGrid();
    cur = bufA;
    nxt = bufB;
    seedRandom();
    lastHash = hash();
    stableCount = 0;
    paused = false;
    // Keep the hover preview sized to the new cell dimensions; if its
    // cell now falls outside the grid, hide it.
    if (hoverX >= cols || hoverY >= rows) hideHover();
    syncHoverSize();
    draw();
    sync();
  }

  function scheduleResize() {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(resize);
  }

  // --- Visibility / reduced-motion plumbing ---

  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(function (entries) {
      inView = entries[0].isIntersecting;
      sync();
    }, { threshold: 0 });
    io.observe(canvas.parentElement);
  }

  document.addEventListener("visibilitychange", function () {
    visible = document.visibilityState === "visible";
    sync();
  });

  if (window.matchMedia) {
    var mql = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion = mql.matches;
    var onMq = function (e) {
      reducedMotion = e.matches;
      sync();
    };
    if (mql.addEventListener) mql.addEventListener("change", onMq);
    else if (mql.addListener) mql.addListener(onMq); // very old browsers
  }

  if ("ResizeObserver" in window) {
    new ResizeObserver(scheduleResize).observe(canvas.parentElement);
  } else {
    window.addEventListener("resize", scheduleResize);
  }

  // --- Interaction: press on the header to add a living cell, or drag to
  // paint a stroke of them. Painted cells are held alive while the button
  // is down (see applyHeld), so the stroke doesn't evolve away mid-draw;
  // on release they become ordinary cells and follow the usual rules.
  function paintLine(x0, y0, x1, y1) {
    // Bresenham: pointer events can skip cells on fast drags, so fill in
    // everything between the last two positions. Off-grid cells are skipped.
    var dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    var dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    var err = dx + dy;
    while (true) {
      if (x0 >= 0 && x0 < cols && y0 >= 0 && y0 < rows) held[y0 * cols + x0] = 1;
      if (x0 === x1 && y0 === y1) break;
      var e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
    applyHeld();
    lastHash = hash();
    stableCount = 0;
    paused = false;
    draw();
    sync();
  }

  function endDrag(e) {
    if (e.pointerId !== dragId) return;
    dragId = null;
    held.fill(0);
  }

  canvas.addEventListener("pointerdown", function (e) {
    if (reducedMotion || !cur || dragId !== null || e.button !== 0) return;
    var g = clientToGrid(e);
    if (!g) return;
    dragId = e.pointerId;
    // Keep receiving moves (and the release) outside the canvas.
    canvas.setPointerCapture(e.pointerId);
    dragX = g[0];
    dragY = g[1];
    paintLine(dragX, dragY, dragX, dragY);
  });

  canvas.addEventListener("pointermove", function (e) {
    if (e.pointerId !== dragId) return;
    var g = clientToCell(e);
    if (!g || (g[0] === dragX && g[1] === dragY)) return;
    paintLine(dragX, dragY, g[0], g[1]);
    dragX = g[0];
    dragY = g[1];
  });

  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("lostpointercapture", endDrag);

  // Don't let a drag start selecting page text.
  canvas.addEventListener("mousedown", function (e) { e.preventDefault(); });

  // --- Hover preview: highlight the grid cell under the cursor so the
  // user can see which cell the next click will turn alive. The overlay
  // is a sibling <div> styled in CSS with a dashed --c-accent border; we
  // just position and size it here. Reduced motion disables the preview
  // since the simulation itself isn't running.
  // Grid coords under the pointer; may be off-grid during a drag.
  function clientToCell(e) {
    var rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return [
      Math.floor((e.clientX - rect.left) / rect.width * cols),
      Math.floor((e.clientY - rect.top) / rect.height * rows)
    ];
  }

  // Same, but null when the pointer is outside the grid.
  function clientToGrid(e) {
    var g = clientToCell(e);
    if (!g || g[0] < 0 || g[0] >= cols || g[1] < 0 || g[1] >= rows) return null;
    return g;
  }

  function syncHoverSize() {
    if (!hoverEl || !cols || !rows) return;
    var host = canvas.parentElement;
    if (!host) return;
    var rect = host.getBoundingClientRect();
    var cellW = rect.width / cols;
    var cellH = rect.height / rows;
    hoverEl.style.width = cellW + "px";
    hoverEl.style.height = cellH + "px";
    if (hoverX >= 0) {
      hoverEl.style.transform =
        "translate(" + (hoverX * cellW) + "px," + (hoverY * cellH) + "px)";
    }
  }

  function showHover(x, y) {
    hoverX = x;
    hoverY = y;
    if (!hoverEl) return;
    var host = canvas.parentElement;
    if (!host) return;
    var rect = host.getBoundingClientRect();
    var cellW = rect.width / cols;
    var cellH = rect.height / rows;
    hoverEl.style.width = cellW + "px";
    hoverEl.style.height = cellH + "px";
    hoverEl.style.transform =
      "translate(" + (x * cellW) + "px," + (y * cellH) + "px)";
    hoverEl.style.opacity = "1";
  }

  function hideHover() {
    hoverX = -1;
    hoverY = -1;
    if (hoverEl) hoverEl.style.opacity = "0";
  }

  if (hoverEl) {
    canvas.addEventListener("mousemove", function (e) {
      if (reducedMotion) { hideHover(); return; }
      if (!cur) return;
      var g = clientToGrid(e);
      if (!g) { hideHover(); return; }
      if (g[0] !== hoverX || g[1] !== hoverY) showHover(g[0], g[1]);
    });
    canvas.addEventListener("mouseleave", hideHover);
  }

  // --- Boot ---

  function init() {
    resize();
    if (reducedMotion) {
      // One static frame; no loop.
      draw();
      return;
    }
    sync();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();