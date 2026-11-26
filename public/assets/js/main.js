/* ==========================================================================
   KERIPIK GOYANG: page behaviour. Plain JavaScript, no dependencies.

   Content, links and layout work without this file. It adds:
     header state + scroll-spy, mobile drawer, scroll reveal, hero parallax and
     dust, the four numbered points and the clickable moments, the shake, the
     review cards, carousels, the ritual ticker and the product tilt.
   Every motion effect is skipped when the visitor has asked their system for
   reduced motion.
   ========================================================================== */
(function () {
  "use strict";

  var doc = document;
  var root = doc.documentElement;
  var SVG_NS = "http://www.w3.org/2000/svg";
  var TAU = Math.PI * 2;

  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  var desktopMouse = window.matchMedia("(min-width: 1024px) and (hover: hover) and (pointer: fine)");
  var desktopWidth = window.matchMedia("(min-width: 1024px)");

  function $(selector, scope) {
    return (scope || doc).querySelector(selector);
  }

  function $$(selector, scope) {
    return Array.prototype.slice.call((scope || doc).querySelectorAll(selector));
  }

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
  }

  /** Runs `fn` at most once per animation frame. */
  function frame(fn) {
    var queued = false;
    return function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function () {
        queued = false;
        fn();
      });
    };
  }

  /** Calls `callback(isVisible)` whenever `element` enters or leaves the screen. */
  function watchVisibility(element, callback) {
    var observer = new IntersectionObserver(
      function (entries) {
        callback(entries[entries.length - 1].isIntersecting);
      },
      { rootMargin: "80px" },
    );
    observer.observe(element);
    return observer;
  }

  /* ---------- Header: scrolled state, scroll-spy, sliding indicator ---------- */
  function initHeader() {
    var header = $("[data-header]");
    var nav = $("[data-nav]");
    if (!header) return;

    // The header is shared by every page. Scroll-spy only follows links to sections of THIS page; a link to another
    // page that is the current page gets aria-current="page" instead.
    var here = location.pathname.replace(/\/+$/, "") || "/";
    var samePage = function (link) {
      return (link.pathname.replace(/\/+$/, "") || "/") === here;
    };
    var allLinks = $$("[data-nav-link]");
    allLinks.forEach(function (link) {
      if (samePage(link) && !link.hash && here !== "/") link.setAttribute("aria-current", "page");
    });
    var links = allLinks.filter(function (link) {
      return samePage(link) && link.hash;
    });
    var scrolledOnly = frame(function () {
      header.dataset.scrolled = String(window.scrollY > 24);
    });
    window.addEventListener("scroll", scrolledOnly, { passive: true });
    scrolledOnly();
    if (here !== "/" || !links.length) return; // scroll-spy is for the home page's own sections

    var targets = links.map(function (link) {
      return doc.getElementById(link.hash.slice(1));
    });
    var current = links[0];

    function place(link) {
      if (!nav || !link || !nav.offsetWidth) return;
      nav.style.setProperty("--ix", link.offsetLeft + "px");
      nav.style.setProperty("--iw", link.offsetWidth + "px");
      nav.style.setProperty("--io", "1");
    }

    function setCurrent(link) {
      links.forEach(function (item) {
        if (item === link) item.setAttribute("aria-current", "location");
        else item.removeAttribute("aria-current");
      });
      current = link;
      place(link);
    }

    var update = frame(function () {
      header.dataset.scrolled = String(window.scrollY > 24);

      // The active link is the section whose top is closest above a line at 40% of the screen.
      var line = window.innerHeight * 0.4;
      var best = links[0];
      var bestTop = -Infinity;
      targets.forEach(function (target, index) {
        if (!target) return;
        var top = target.getBoundingClientRect().top;
        if (top <= line && top > bestTop) {
          best = links[index];
          bestTop = top;
        }
      });
      if (window.innerHeight + window.scrollY >= root.scrollHeight - 4) best = links[links.length - 1];
      if (best !== current) setCurrent(best);
    });

    links.forEach(function (link) {
      link.addEventListener("pointerenter", function () {
        place(link);
      });
      link.addEventListener("focus", function () {
        place(link);
      });
    });
    if (nav) {
      nav.addEventListener("pointerleave", function () {
        place(current);
      });
      nav.addEventListener("focusout", function () {
        place(current);
      });
      new ResizeObserver(function () {
        place(current);
      }).observe(nav);
    }
    if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(function () {
      place(current);
    });

    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    setCurrent(links[0]);
    update();
  }

  /* ---------- Mobile drawer ---------- */
  function initDrawer() {
    var drawer = $("[data-drawer-root]");
    var panel = $("[data-drawer]");
    var openButton = $("[data-drawer-open]");
    if (!drawer || !panel || !openButton) return;

    var closeButton = $("[data-drawer-close]", drawer);
    var previousOverflow = "";

    function setOpen(open) {
      if ((drawer.dataset.open === "true") === open) return;
      drawer.dataset.open = String(open);
      drawer.inert = !open;
      openButton.setAttribute("aria-expanded", String(open));
      if (open) {
        previousOverflow = root.style.overflow;
        root.style.overflow = "hidden";
        if (closeButton) closeButton.focus();
      } else {
        root.style.overflow = previousOverflow;
        openButton.focus({ preventScroll: true });
      }
    }

    openButton.addEventListener("click", function () {
      setOpen(true);
    });
    $$("[data-drawer-close], [data-drawer-backdrop], [data-drawer-link]", drawer).forEach(function (element) {
      element.addEventListener("click", function () {
        setOpen(false);
      });
    });
    window.addEventListener("keydown", function (event) {
      if (event.key === "Escape") setOpen(false);
    });
    desktopWidth.addEventListener("change", function () {
      if (desktopWidth.matches) setOpen(false);
    });

    // Keep Tab inside the open drawer.
    panel.addEventListener("keydown", function (event) {
      if (event.key !== "Tab") return;
      var focusable = $$("a[href], button", panel);
      if (!focusable.length) return;
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (event.shiftKey && doc.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && doc.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  /* ---------- Scroll reveal: hides only what is still below the fold ---------- */
  function initReveal() {
    if (reduceMotion.matches) return;

    var observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          entry.target.dataset.reveal = "shown";
          observer.unobserve(entry.target);
        });
      },
      { rootMargin: "0px 0px -60px 0px" },
    );

    $$("[data-reveal]").forEach(function (element) {
      if (element.getBoundingClientRect().top < window.innerHeight * 0.92) return;
      element.dataset.reveal = "hidden";
      observer.observe(element);
    });
  }

  /** Pauses the looping animations of anything that is off screen. */
  function initPause() {
    $$("[data-pause-offscreen]").forEach(function (element) {
      watchVisibility(element, function (visible) {
        element.classList.toggle("is-paused", !visible);
      });
    });
  }

  /* ---------- Hero: pointer parallax and scroll depth ---------- */
  function initHero() {
    var hero = $("[data-hero]");
    var stage = hero && $("[data-parallax]", hero);
    if (!hero || !stage || reduceMotion.matches) return;

    var inView = true;
    watchVisibility(hero, function (visible) {
      inView = visible;
    });

    var onScroll = frame(function () {
      if (!inView) return;
      var progress = Math.min(1, Math.max(0, window.scrollY / hero.offsetHeight));
      hero.style.setProperty("--sy", progress.toFixed(3));
    });
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    var move = frame(function () {
      stage.style.setProperty("--px", move.x);
      stage.style.setProperty("--py", move.y);
    });
    hero.addEventListener(
      "pointermove",
      function (event) {
        if (event.pointerType !== "mouse" || !desktopMouse.matches) return;
        var rect = hero.getBoundingClientRect();
        move.x = ((event.clientX - rect.left) / rect.width - 0.5).toFixed(3);
        move.y = ((event.clientY - rect.top) / rect.height - 0.5).toFixed(3);
        move();
      },
      { passive: true },
    );
    hero.addEventListener("pointerleave", function () {
      move.x = "0";
      move.y = "0";
      move();
    });
  }

  /* ---------- Seasoning dust drifting through the light ---------- */
  var DUST_PALETTES = {
    warm: ["#FFD43B", "#F2851C", "#E3262B", "#FFE9A8", "#FF9B3D"],
    ember: ["#FF8A1F", "#FFD43B", "#FF4B3A", "#FFE9A8", "#F2851C"],
    sun: ["#BF1118", "#F2851C", "#8D0907", "#FFF3D8", "#E3262B"],
  };

  function initDust() {
    if (reduceMotion.matches) return;

    $$("[data-dust]").forEach(function (box) {
      var colours = DUST_PALETTES[box.dataset.dustPalette] || DUST_PALETTES.warm;
      var base = Number(box.dataset.dust) || 20;
      var count = Math.round(window.innerWidth < 640 ? base * 0.55 : base);
      var fragment = doc.createDocumentFragment();

      for (var i = 0; i < count; i += 1) {
        var speck = doc.createElement("i");
        speck.style.cssText =
          "--x:" + rand(0, 100).toFixed(1) + "%;" +
          "--y:" + rand(25, 100).toFixed(1) + "%;" +
          "--s:" + rand(2, 7).toFixed(1) + "px;" +
          "--c:" + pick(colours) + ";" +
          "--o:" + rand(0.45, 0.95).toFixed(2) + ";" +
          "--t:" + rand(9, 18).toFixed(1) + "s;" +
          "--dl:" + (-rand(0, 18)).toFixed(1) + "s;" +
          "--dx:" + rand(-40, 60).toFixed(0) + "px;" +
          "--dy:" + (-rand(120, 280)).toFixed(0) + "px";
        fragment.appendChild(speck);
      }
      box.appendChild(fragment);

      watchVisibility(box.parentElement || box, function (visible) {
        box.classList.toggle("is-paused", !visible);
      });
    });
  }

  /* ---------- "Kenapa Keripik Goyang": four numbered points and five moments ----------
     One thing is open at a time. Numbers 1 to 3 show a product picture; number 4 (or any
     moment) shows the scene of that moment. Both controls drive the same state. */
  function initWhy() {
    var section = $("[data-why]");
    var showcase = section && $("[data-showcase]", section);
    if (!showcase) return;

    var bar = $("[data-points]", showcase);
    var tabs = $$("[data-point]", showcase);
    var panels = $$("[data-panel]", showcase);
    var stage = $("[data-stage]", showcase);
    var moments = $$("[data-moment]", showcase);
    var tag = $("[data-stage-tag]", showcase);
    var reveal = $(".reveal", showcase);
    if (!bar || !tabs.length || !stage) return;

    var scenes = {};
    $$("[data-scene]", stage).forEach(function (element) {
      scenes[element.dataset.scene] = element;
    });
    var productScenes = { 1: "seasoning", 2: "ziplock", 3: "chips" };
    var momentNames = { studying: "Belajar", gaming: "Gaming", watching: "Nonton", hangout: "Nongkrong", scrolling: "Scroll" };
    var state = { point: 1, moment: "hangout" };

    function render(announce) {
      var active = state.point === 4 ? state.moment : productScenes[state.point];

      tabs.forEach(function (tab) {
        var on = Number(tab.dataset.point) === state.point;
        tab.setAttribute("aria-selected", String(on));
        tab.tabIndex = on ? 0 : -1;
      });
      bar.style.setProperty("--fill", String((state.point - 1) / (tabs.length - 1)));

      panels.forEach(function (panel) {
        panel.hidden = Number(panel.dataset.panel) !== state.point;
      });

      Object.keys(scenes).forEach(function (name) {
        var on = name === active;
        scenes[name].classList.toggle("is-active", on);
        scenes[name].setAttribute("aria-hidden", String(!on));
      });

      moments.forEach(function (button) {
        button.setAttribute("aria-pressed", String(state.point === 4 && button.dataset.moment === state.moment));
      });

      if (tag) {
        tag.hidden = true;
        if (state.point === 4) {
          tag.textContent = momentNames[state.moment];
          void tag.offsetWidth; // let the little label pop in again
          tag.hidden = false;
        }
      }
      if (announce) tabs[0].classList.remove("is-hint");
    }

    function selectPoint(number, announce) {
      state.point = number;
      render(announce);
    }

    function selectMoment(name) {
      if (!scenes[name]) return;
      state.moment = name;
      state.point = 4;
      render(true);
    }

    tabs.forEach(function (tab) {
      tab.addEventListener("click", function () {
        selectPoint(Number(tab.dataset.point), true);
      });
    });

    // Arrow keys move between the numbers, like any tab list.
    bar.addEventListener("keydown", function (event) {
      var index = tabs.indexOf(doc.activeElement);
      if (index < 0) return;
      var next = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") next = tabs[(index + 1) % tabs.length];
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = tabs[(index + tabs.length - 1) % tabs.length];
      else if (event.key === "Home") next = tabs[0];
      else if (event.key === "End") next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      selectPoint(Number(next.dataset.point), true);
      next.focus();
    });

    moments.forEach(function (button) {
      button.addEventListener("click", function () {
        selectMoment(button.dataset.moment);
      });
    });

    if (reveal) reveal.setAttribute("aria-live", "polite");
    render(false);
    section.setAttribute("data-why-ready", "");
  }

  /* ---------- "Coba Goyang!": the shake ----------
     1 the pack starts to shake and tilts left and right, 2 seasoning swirls around it,
     3 chips and seasoning burst outwards, 4 the pack settles, 5 the bar fills and the
     message appears, 6 the button becomes "Goyang Lagi!" and can be pressed again. */
  function initShake() {
    var section = $("[data-shake]");
    var button = section && $("[data-shake-button]", section);
    var pack = section && $("[data-shake-pack]", section);
    var burst = section && $("[data-burst]", section);
    var orbit = section && $("[data-orbit]", section);
    var result = section && $("[data-shake-result]", section);
    var label = section && $("[data-shake-label]", section);
    var meter = section && $("[data-shake-meter]", section);
    var bar = meter && $(".shake__meter-bar", meter);
    var percent = meter && $("[data-shake-percent]", meter);
    var shadow = section && $("[data-shake-shadow]", section);
    var pulse = section && $("[data-pulse]", section);
    var stage = section && $(".shake__stage", section);
    if (!section || !button || !pack || !burst || !orbit || !result || !label || !bar || !stage) return;

    var TOTAL = 2300; // the whole sequence, in milliseconds
    var SHAKE = 2000; // how long the pack moves
    var BURST_AT = 1050; // when everything flies outwards
    var busy = false;
    var timers = [];
    var counter = 0;

    var colours = ["#BF1118", "#F2851C", "#8D0907", "#D4161C", "#FF8A1F", "#FFD43B"];
    var chipKinds = ["chip-1", "chip-2", "chip-1", "chip-2", "chili"];

    /** A picture from the page's own artwork: in the single-file build it is stored once in <defs>. */
    var sample = $('img[src*="chip-1.webp"]');
    var base = sample ? sample.getAttribute("src").replace(/chip-1\.webp.*$/, "") : "assets/img/";

    function chipNode(kind, size) {
      var shared = doc.getElementById("img-" + kind);
      var node;
      if (shared) {
        node = doc.createElementNS(SVG_NS, "svg");
        node.setAttribute("viewBox", "0 0 " + shared.getAttribute("width") + " " + shared.getAttribute("height"));
        var use = doc.createElementNS(SVG_NS, "use");
        use.setAttribute("href", "#img-" + kind);
        node.appendChild(use);
      } else {
        node = doc.createElement("img");
        node.src = base + kind + ".webp";
        node.alt = "";
        node.decoding = "async";
      }
      node.setAttribute("aria-hidden", "true");
      node.setAttribute("class", "burst__chip");
      node.style.setProperty("--s", size + "px");
      return node;
    }

    function dotNode(size) {
      var node = doc.createElement("span");
      node.className = "burst__dot";
      node.setAttribute("aria-hidden", "true");
      node.style.setProperty("--s", size + "px");
      node.style.setProperty("--c", pick(colours));
      return node;
    }

    function place(node, size) {
      node.style.marginLeft = -size / 2 + "px";
      node.style.marginTop = -size / 2 + "px";
    }

    /** A shake that builds up fast, holds, then settles: strong tilts, little hops. */
    function shakeFrames() {
      var frames = [];
      var steps = 90;
      for (var i = 0; i <= steps; i += 1) {
        var t = i / steps;
        var envelope = t < 0.16 ? t / 0.16 : t < 0.55 ? 1 : Math.pow(1 - (t - 0.55) / 0.45, 1.7);
        var phase = t * TAU * 12;
        frames.push({
          offset: t,
          transform:
            "translate(" + (Math.sin(phase + 0.6) * 20 * envelope).toFixed(1) + "px," +
            (-Math.abs(Math.sin(phase)) * 12 * envelope).toFixed(1) + "px) " +
            "rotate(" + (Math.sin(phase) * 13 * envelope).toFixed(2) + "deg)",
        });
      }
      return frames;
    }

    function shadowFrames() {
      var frames = [];
      var steps = 90;
      for (var i = 0; i <= steps; i += 1) {
        var t = i / steps;
        var envelope = t < 0.16 ? t / 0.16 : t < 0.55 ? 1 : Math.pow(1 - (t - 0.55) / 0.45, 1.7);
        var lift = Math.abs(Math.sin(t * TAU * 12)) * envelope;
        frames.push({ offset: t, transform: "translateX(-50%) scale(" + (1 - lift * 0.22).toFixed(3) + ")", opacity: 1 - lift * 0.3 });
      }
      return frames;
    }

    /** Seasoning that swirls around the pack while it shakes. */
    function swirl(unit) {
      var count = window.innerWidth < 640 ? 20 : 34;
      for (var i = 0; i < count; i += 1) {
        var size = rand(5, 13);
        var node = dotNode(size);
        place(node, size);
        orbit.appendChild(node);

        var radiusX = rand(120, 236) * unit;
        var radiusY = radiusX * rand(0.4, 0.75);
        var tilt = (rand(-34, 34) * Math.PI) / 180;
        var turns = rand(1.3, 2.2);
        var start = rand(0, TAU);
        var direction = Math.random() < 0.5 ? -1 : 1;
        var frames = [];
        var samples = 32;
        for (var k = 0; k <= samples; k += 1) {
          var u = k / samples;
          var angle = start + direction * u * turns * TAU;
          var x = Math.cos(angle) * radiusX;
          var y = Math.sin(angle) * radiusY;
          frames.push({
            offset: u,
            opacity: u < 0.12 ? u / 0.12 : u > 0.86 ? (1 - u) / 0.14 : 1,
            transform:
              "translate(" + (x * Math.cos(tilt) - y * Math.sin(tilt)).toFixed(1) + "px," +
              (x * Math.sin(tilt) + y * Math.cos(tilt)).toFixed(1) + "px) scale(" + (0.75 + 0.45 * Math.sin(angle)).toFixed(2) + ")",
          });
        }
        var animation = node.animate(frames, { duration: BURST_AT + rand(40, 220), delay: rand(0, 220), easing: "linear", fill: "both" });
        animation.onfinish = (function (element) {
          return function () {
            element.remove();
          };
        })(node);
      }
    }

    /** Chips and seasoning thrown outwards, then pulled down a little. */
    function throwOut(unit) {
      var pieces = window.innerWidth < 640 ? 30 : 46;
      for (var i = 0; i < pieces; i += 1) {
        var isChip = i % 3 === 0;
        var size = isChip ? rand(30, 54) * Math.max(0.7, unit) : rand(5, 14);
        var node = isChip ? chipNode(pick(chipKinds), size.toFixed(0)) : dotNode(size.toFixed(1));
        place(node, size);
        burst.appendChild(node);

        var angle = rand(-Math.PI * 0.99, -Math.PI * 0.01);
        var distance = rand(130, 290) * unit;
        var dx = Math.cos(angle) * distance;
        var dy = Math.sin(angle) * distance;
        var spin = rand(-260, 260);
        var animation = node.animate(
          [
            { transform: "translate(0,0) scale(.3) rotate(0deg)", opacity: 0 },
            { transform: "translate(" + dx * 0.6 + "px," + dy * 0.7 + "px) scale(1) rotate(" + spin * 0.5 + "deg)", opacity: 1, offset: 0.36 },
            { transform: "translate(" + dx + "px," + (dy + 110 * unit) + "px) scale(.85) rotate(" + spin + "deg)", opacity: 0 },
          ],
          { duration: rand(800, 1250), delay: rand(0, 200), easing: "cubic-bezier(.2,.7,.3,1)", fill: "both" },
        );
        animation.onfinish = (function (element) {
          return function () {
            element.remove();
          };
        })(node);
      }
    }

    function showResult() {
      result.textContent = "";
      var paragraph = doc.createElement("p");
      paragraph.className = "shake__success";
      var title = doc.createElement("span");
      title.className = "shake__success-title";
      title.textContent = result.dataset.title;
      paragraph.appendChild(title);
      paragraph.appendChild(doc.createTextNode(result.dataset.text));
      result.appendChild(paragraph);
    }

    function countUp(ms) {
      window.cancelAnimationFrame(counter);
      var started = window.performance.now();
      (function tick(now) {
        var t = Math.min(1, (now - started) / ms);
        percent.textContent = Math.round((1 - Math.pow(1 - t, 3)) * 100) + "%";
        if (t < 1) counter = window.requestAnimationFrame(tick);
      })(started);
    }

    function later(fn, ms) {
      timers.push(window.setTimeout(fn, ms));
    }

    function finish() {
      section.dataset.phase = "done";
      label.textContent = "Goyang Lagi!";
      button.removeAttribute("aria-disabled");
      meter.setAttribute("aria-valuenow", "100");
      percent.textContent = "100%";
      showResult();
      busy = false;
    }

    function run() {
      if (busy) return;
      busy = true;
      timers.forEach(window.clearTimeout);
      timers = [];
      button.setAttribute("aria-disabled", "true");
      result.textContent = "";
      section.dataset.phase = "shaking";

      // The bar starts from empty without animating, then fills smoothly.
      bar.classList.add("is-reset");
      bar.style.setProperty("--fill", "0%");
      meter.setAttribute("aria-valuenow", "0");
      percent.textContent = "0%";
      void bar.offsetWidth;
      bar.classList.remove("is-reset");
      bar.style.setProperty("--fill-time", TOTAL / 1000 + "s");
      bar.style.setProperty("--fill", "100%");

      if (reduceMotion.matches) {
        bar.classList.add("is-reset");
        later(finish, 150);
        return;
      }

      var unit = Math.max(0.55, stage.clientWidth / 544);
      pack.animate(shakeFrames(), { duration: SHAKE, easing: "linear" });
      if (shadow) shadow.animate(shadowFrames(), { duration: SHAKE, easing: "linear" });
      swirl(unit);
      countUp(TOTAL);
      later(function () {
        throwOut(unit);
        if (pulse) {
          pulse.classList.remove("is-pulsing");
          void pulse.offsetWidth;
          pulse.classList.add("is-pulsing");
        }
      }, BURST_AT);
      later(finish, TOTAL);
    }

    button.addEventListener("click", run);
  }

  /* ---------- Reviews from Shopee ----------
     Cards are drawn from the list in assets/data/reviews.js, and only from that list. Anything that
     is not a complete, honest review (a real 1 to 5 rating, a name, some text, a known source) is
     skipped. With no reviews the panel that says "waiting for data" stays. */
  function initReviews() {
    var section = $("[data-reviews]");
    var empty = section && $("[data-reviews-empty]", section);
    var live = section && $("[data-reviews-live]", section);
    var track = section && $("[data-reviews-track]", section);
    var source = section && $("[data-reviews-source]", section);
    if (!section || !empty || !live || !track) return;

    function text(value) {
      return typeof value === "string" ? value.trim() : "";
    }

    function icon(name, className) {
      var svg = doc.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", className || "icon");
      svg.setAttribute("aria-hidden", "true");
      var use = doc.createElementNS(SVG_NS, "use");
      use.setAttribute("href", "#" + name);
      svg.appendChild(use);
      return svg;
    }

    function element(tag, className, content) {
      var node = doc.createElement(tag);
      if (className) node.className = className;
      if (content) node.textContent = content;
      return node;
    }

    function formatDate(value) {
      var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      if (!match) return value;
      var date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
      return isNaN(date.getTime()) ? value : date.toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    }

    function isComplete(review) {
      return (
        review &&
        typeof review === "object" &&
        Number.isInteger(review.rating) &&
        review.rating >= 1 &&
        review.rating <= 5 &&
        text(review.name) &&
        text(review.text) &&
        (review.source === "manual" || review.source === "shopee-api")
      );
    }

    function card(review) {
      var item = element("li", "rcard");
      var name = text(review.name);

      var top = element("div", "rcard__top");
      top.appendChild(element("span", "rcard__avatar", Array.from(name)[0].toUpperCase()));
      var who = element("div");
      who.appendChild(element("p", "rcard__name", name));
      var meta = [text(review.variant), text(review.date) ? formatDate(text(review.date)) : ""].filter(Boolean).join(" · ");
      if (meta) who.appendChild(element("p", "rcard__meta", meta));
      top.appendChild(who);
      item.appendChild(top);

      var stars = element("p", "rcard__stars");
      stars.setAttribute("role", "img");
      stars.setAttribute("aria-label", "Rating " + review.rating + " dari 5");
      for (var i = 1; i <= 5; i += 1) stars.appendChild(icon("i-star", i <= review.rating ? "icon" : "icon is-empty"));
      item.appendChild(stars);

      var quote = element("blockquote", "rcard__text");
      quote.appendChild(element("p", "", text(review.text)));
      item.appendChild(quote);

      var images = Array.isArray(review.images) ? review.images : [];
      var shown = images.filter(function (image) {
        return image && typeof image.src === "string" && /^(assets\/|https:\/\/)/.test(image.src);
      });
      if (shown.length) {
        var list = element("div", "rcard__images");
        shown.slice(0, 4).forEach(function (image) {
          var link = element("a");
          link.href = image.src;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.setAttribute("aria-label", "Buka foto dari pembeli (tab baru)");
          var picture = element("img");
          picture.src = image.src;
          picture.alt = text(image.alt) || "Foto dari pembeli";
          picture.loading = "lazy";
          picture.width = 72;
          picture.height = 72;
          link.appendChild(picture);
          list.appendChild(link);
        });
        item.appendChild(list);
      }

      var badges = element("p", "rcard__badges");
      if (review.verified === true) {
        var verified = element("span", "badge badge--verified");
        verified.appendChild(icon("i-check"));
        verified.appendChild(doc.createTextNode("Pembelian terverifikasi"));
        badges.appendChild(verified);
      }
      badges.appendChild(
        review.source === "shopee-api"
          ? element("span", "badge badge--api", "Disinkronkan dari Shopee")
          : element("span", "badge badge--manual", "Disalin manual dari Shopee"),
      );
      item.appendChild(badges);
      return item;
    }

    /** Long reviews are clamped by CSS; give those (and only those) a button to read the rest. */
    function addReadMore() {
      $$(".rcard", track).forEach(function (item) {
        var quote = $(".rcard__text", item);
        var paragraph = quote && $("p", quote);
        if (!paragraph || paragraph.scrollHeight <= paragraph.clientHeight + 1) return;
        var more = element("button", "rcard__more", "Baca selengkapnya");
        more.type = "button";
        more.setAttribute("aria-expanded", "false");
        more.addEventListener("click", function () {
          var open = quote.classList.toggle("is-open");
          more.setAttribute("aria-expanded", String(open));
          more.textContent = open ? "Tutup" : "Baca selengkapnya";
        });
        quote.insertAdjacentElement("afterend", more);
      });
    }

    /** Draws the reviews and returns how many were shown. Also available as KGReviews.render(data). */
    function render(data) {
      var list = data && Array.isArray(data.reviews) ? data.reviews : [];
      var shown = list.filter(function (review, index) {
        var ok = isComplete(review);
        if (!ok && window.console) console.warn("Keripik Goyang: review " + (index + 1) + " in reviews.js is incomplete and was skipped.");
        return ok;
      });

      track.textContent = "";
      if (!shown.length) {
        empty.hidden = false;
        live.hidden = true;
        return 0;
      }
      shown.forEach(function (review) {
        track.appendChild(card(review));
      });
      empty.hidden = true;
      live.hidden = false;
      addReadMore();

      if (source) {
        var updated = text(data.updated);
        source.textContent = "Review dari pembeli di Shopee" + (updated ? ", terakhir diperbarui " + formatDate(updated) : "") + ".";
      }
      return shown.length;
    }

    window.KGReviews = { render: render };
    render(window.KG_REVIEWS);
  }

  /* ---------- Carousels: arrows appear only when the items do not all fit ---------- */
  function initCarousels() {
    $$("[data-carousel]").forEach(function (carousel) {
      var track = $("[data-carousel-track]", carousel);
      var controls = $("[data-carousel-controls]", carousel);
      var previous = $("[data-carousel-prev]", carousel);
      var next = $("[data-carousel-next]", carousel);
      if (!track || !controls || !previous || !next) return;

      function update() {
        var max = track.scrollWidth - track.clientWidth;
        controls.hidden = max <= 1;
        previous.setAttribute("aria-disabled", String(track.scrollLeft <= 1));
        next.setAttribute("aria-disabled", String(track.scrollLeft >= max - 1));
      }

      function page(direction) {
        track.scrollBy({
          left: direction * track.clientWidth * 0.8,
          behavior: reduceMotion.matches ? "auto" : "smooth",
        });
      }

      previous.addEventListener("click", function () {
        page(-1);
      });
      next.addEventListener("click", function () {
        page(1);
      });
      track.addEventListener("scroll", update, { passive: true });
      new ResizeObserver(update).observe(track);
      new MutationObserver(update).observe(track, { childList: true }); // cards added later (reviews)
      update();
    });
  }

  /* ---------- Ritual ticker: repeats the steps until the band is full ---------- */
  function initTicker() {
    if (reduceMotion.matches) return;

    $$("[data-ticker]").forEach(function (ticker) {
      var track = $("[data-ticker-track]", ticker);
      var group = $("[data-ticker-group]", ticker);
      if (!track || !group) return;

      function build() {
        $$("[data-ticker-clone]", track).forEach(function (clone) {
          clone.remove();
        });
        var width = group.getBoundingClientRect().width;
        if (!width) return;
        var copies = Math.ceil(window.innerWidth / width) + 1;
        for (var i = 0; i < copies; i += 1) {
          var clone = group.cloneNode(true);
          clone.removeAttribute("data-ticker-group");
          clone.setAttribute("data-ticker-clone", "");
          clone.setAttribute("aria-hidden", "true");
          track.appendChild(clone);
        }
        ticker.style.setProperty("--ticker-shift", width.toFixed(0) + "px");
        ticker.style.setProperty("--ticker-time", (width / 55).toFixed(1) + "s");
        ticker.classList.add("is-running");
      }

      var lastWidth = 0;
      new ResizeObserver(function () {
        if (Math.abs(window.innerWidth - lastWidth) < 2) return;
        lastWidth = window.innerWidth;
        build();
      }).observe(ticker);
      if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(build);
      build();
    });
  }

  /* ---------- Product tilt: the pack leans toward the pointer ---------- */
  function initTilt() {
    if (reduceMotion.matches) return;

    $$("[data-tilt]").forEach(function (element) {
      element.addEventListener(
        "pointermove",
        function (event) {
          if (event.pointerType !== "mouse" || !desktopMouse.matches) return;
          var rect = element.getBoundingClientRect();
          element.style.setProperty("--tx", ((event.clientX - rect.left) / rect.width - 0.5).toFixed(3));
          element.style.setProperty("--ty", ((event.clientY - rect.top) / rect.height - 0.5).toFixed(3));
        },
        { passive: true },
      );
      element.addEventListener("pointerleave", function () {
        element.style.setProperty("--tx", "0");
        element.style.setProperty("--ty", "0");
      });
    });
  }

  /* ---------- Start ---------- */
  function start() {
    [
      initHeader,
      initDrawer,
      initReveal,
      initPause,
      initHero,
      initDust,
      initWhy,
      initShake,
      initReviews, // before the carousels, so their arrows know about the cards
      initCarousels,
      initTicker,
      initTilt,
    ].forEach(function (init) {
      try {
        init();
      } catch (error) {
        console.error("Keripik Goyang:", init.name, error);
      }
    });
  }

  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", start);
  else start();
})();
